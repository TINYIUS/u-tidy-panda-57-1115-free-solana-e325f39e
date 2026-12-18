# Slow Rotation — Solana Hourly Bars

[![bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/TINYIUS/u-tidy-panda-57-1115-free-solana-e325f39e/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/TINYIUS/u-tidy-panda-57-1115-free-solana-e325f39e/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the [Free Solana Hourly Bars Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
on make.fun: a deterministic hourly trading bot over FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF, scored on net PnL over the 72-hour
forward window against an equal-weight buy-and-hold baseline.

## Strategy

The final window has no warm-up history, so the bot opens with a 40%
equal-weight basket, then rotates every 18 bars into the top three names
ranked by volatility-scaled 6/12/24-hour momentum plus distance from the
24-hour mean. Total exposure follows trend breadth and the universe's
12-hour drift (cut harder in sell-offs than it is raised in rallies),
positions are capped at 25% each, and a 30% no-trade band keeps turnover
low against the 15 bps a side in fees and slippage. A drawdown brake
trims exposure if equity falls 8% or more from its peak, and a late
small rotation guarantees the 8-trade minimum in a quiet window.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol through the
vendored SDK in `vendor/makefun-bars.ts`. No clock, no randomness:
the same bars always produce the same orders.
