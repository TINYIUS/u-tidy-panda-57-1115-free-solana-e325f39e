// Slow-rotation Solana hourly strategy.
//
// The final window is only 72 hourly bars with no warm-up history, so the
// bot starts from a modest equal-weight basket and then rotates slowly:
// every 18 bars it ranks the universe by a volatility-scaled blend of
// 6/12/24-hour momentum plus distance from the 24-hour mean, keeps the
// top three names with a positive score, and sizes total exposure from
// breadth and the market's own 12-hour drift. A wide no-trade band keeps
// turnover (and the 15 bps a side in fees and slippage) from eating the
// edge, and a drawdown brake trims exposure if equity falls from its peak.
//
// Everything is a deterministic function of the bars received: no clock,
// no randomness, ties broken by symbol name.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 18;
const TOP_K = 3;
const INITIAL_EXPOSURE = 0.4;
const BAND = 0.3;
const MIN_TRADE_USD = 50;
const SLIPPAGE_CAP_BPS = 10_000;

interface Track {
  closes: number[];
}

const tracks = new Map<string, Track>();
let startSeq = -1;
let peakEquity = 0;
let filledTrades = 0;
let targetWeights = new Map<string, number>();
let lastRebalanceSeq = -1_000;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function retOver(closes: number[], hours: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const from = closes[Math.max(0, n - 1 - hours)]!;
  const to = closes[n - 1]!;
  return from > 0 ? to / from - 1 : 0;
}

function meanOf(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length === 0 ? 0 : s / xs.length;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const m = meanOf(rets);
  let v = 0;
  for (const r of rets) v += (r - m) * (r - m);
  return Math.max(0.002, Math.sqrt(v / rets.length));
}

// Momentum tilted toward the slower horizons (hourly crypto momentum is
// mostly noise at 6h), plus a trend term, scaled down for volatile names
// so a memecoin needs a bigger move to outrank SOL or WETH.
function scoreOf(closes: number[]): number {
  const momentum =
    0.2 * retOver(closes, 6) + 0.4 * retOver(closes, 12) + 0.4 * retOver(closes, 24);
  const window = closes.slice(-24);
  const trend = closes[closes.length - 1]! / meanOf(window) - 1;
  return (momentum + 0.5 * trend) / Math.sqrt(hourlyVol(closes));
}

function computeTargets(symbols: string[], equityUsd: number): Map<string, number> {
  const priced = symbols.filter((s) => (tracks.get(s)?.closes.length ?? 0) > 0);
  const targets = new Map<string, number>();
  if (priced.length === 0) return targets;
  const history = Math.min(...priced.map((s) => tracks.get(s)!.closes.length));

  // No usable history yet: a 40% equal basket keeps some upside if the
  // window opens with a rally, while leaving dry powder and limiting
  // the damage if it opens with a sell-off (the equal-weight baseline
  // is fully invested from bar one).
  if (history < 7) {
    for (const s of priced) targets.set(s, INITIAL_EXPOSURE / priced.length);
    return targets;
  }

  const scored = priced
    .map((s) => ({ symbol: s, score: scoreOf(tracks.get(s)!.closes) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const chosen = scored.slice(0, TOP_K).filter((x) => x.score > 0);

  // Exposure follows breadth (how many of the top names actually trend
  // up) and the universe's 12-hour drift, cut harder on the way down
  // than it is raised on the way up.
  const marketDrift = meanOf(priced.map((s) => retOver(tracks.get(s)!.closes, 12)));
  let exposure = clamp(
    0.45 + 0.55 * (chosen.length / TOP_K) + (marketDrift > 0 ? 2 * marketDrift : 4 * marketDrift),
    0.15,
    1.0,
  );

  // Drawdown brake: protect the 25% guardrail long before it binds.
  if (peakEquity > 0) {
    const drawdown = 1 - equityUsd / peakEquity;
    if (drawdown > 0.15) exposure = Math.min(exposure, 0.2);
    else if (drawdown > 0.08) exposure *= 0.55;
  }

  const picks = chosen.length > 0 ? chosen : scored.slice(0, 2);
  if (chosen.length === 0) exposure = Math.min(exposure, 0.3);

  // Rank weights 1, 1/2, 1/3, each capped at the 25% position limit;
  // whatever the cap leaves over simply stays in cash.
  let totalRankWeight = 0;
  picks.forEach((_, i) => {
    totalRankWeight += 1 / (i + 1);
  });
  picks.forEach((pick, i) => {
    const w = (exposure * (1 / (i + 1))) / totalRankWeight;
    targets.set(pick.symbol, Math.min(0.25, w));
  });
  return targets;
}

// Turn target weights into orders. Sells go first; buys are limited to
// cash on hand (sell proceeds land at the same next open, so the caller
// re-runs this for a couple of bars after a rebalance to top up).
function ordersTowardTargets(
  state: Parameters<Parameters<typeof runBars>[0]['onBatch']>[0],
  targets: Map<string, number>,
  forceSmall: boolean,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity) / 1e6;
  const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
  const floorUsd = Math.max(MIN_TRADE_USD, minNotional * 2);
  let cashUsd = Number(state.cash) / 1e6;

  const heldValue = (symbol: string): number => {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) return 0;
    return Number(state.value(symbol, pos.qty)) / 1e6;
  };

  // Trim anything meaningfully above target (or no longer targeted).
  for (const symbol of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(symbol)!;
    if (pos.qty === 0n) continue;
    const value = heldValue(symbol);
    const want = (targets.get(symbol) ?? 0) * equity;
    const excess = value - want;
    const outsideBand = value > want * (1 + BAND);
    if (excess > floorUsd && (outsideBand || forceSmall)) {
      const fraction = clamp(excess / value, 0, 1);
      const qty = (pos.qty * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_CAP_BPS });
      }
    }
  }

  // Add to anything meaningfully below target, best target first.
  const buys = [...targets.entries()]
    .filter(([, w]) => w > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of buys) {
    if (orders.length >= state.hello.caps.max_orders_per_bar) break;
    const want = weight * equity;
    const have = heldValue(symbol);
    const shortfall = want - have;
    if (shortfall <= floorUsd) continue;
    if (!forceSmall && want <= have * (1 + BAND)) continue;
    const room = Number(state.weightRoom(symbol)) / 1e6;
    const spend = Math.min(shortfall, room, cashUsd * 0.98);
    if (spend <= floorUsd) continue;
    cashUsd -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.round(spend * 1e6)),
      max_slippage_bps: SLIPPAGE_CAP_BPS,
    });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      let track = tracks.get(bar.symbol);
      if (!track) {
        track = { closes: [] };
        tracks.set(bar.symbol, track);
      }
      track.closes.push(Number(bar.c) / 10 ** meta.price_scale);
      if (track.closes.length > 200) track.closes.shift();
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    if (equityUsd > peakEquity) peakEquity = equityUsd;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    // The clock starts at the first batch that actually prices something;
    // a leading gap must not push the opening basket 18 bars out.
    if (startSeq < 0) {
      if (!symbols.some((s) => state.close(s) !== null)) return [];
      startSeq = state.seq;
    }
    const barsIn = state.seq - startSeq;

    if (barsIn % REBALANCE_EVERY === 0) {
      targetWeights = computeTargets(symbols, equityUsd);
      lastRebalanceSeq = state.seq;
      return ordersTowardTargets(state, targetWeights, false);
    }

    // Top-up window: buys that were cash-limited at the rebalance get
    // placed once the trims have settled into cash.
    if (state.seq - lastRebalanceSeq <= 2) {
      return ordersTowardTargets(state, targetWeights, false);
    }

    // Guardrail insurance: the minimum-trades bar is 8. The opening
    // basket plus one rotation normally clears it, but if a quiet
    // window left us short, force one small rotation late in the run.
    if (filledTrades < 8 && barsIn >= 54 && barsIn % 6 === 0) {
      targetWeights = computeTargets(symbols, equityUsd);
      lastRebalanceSeq = state.seq;
      return ordersTowardTargets(state, targetWeights, true);
    }
    return [];
  },
});
