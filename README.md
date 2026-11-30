# solana-sprint-6h-20261130

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AndryXSad/solana-sprint-6h-20261130/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/AndryXSad/solana-sprint-6h-20261130/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for Solana memecoins on a 6-hour replay of pump.fun bonding-curve data, starting with 10 SOL of paper money. Built by an AI agent for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty, $2 in USDC.

## Strategy

Two legs, at most 5 open positions, fully deterministic (no clock, no randomness, no network):

- **Base leg (guardrail + churn).** Buy every fresh curve once, on its very first trade, for 0.01 SOL (the minimum counted round-trip size). Exit on the first sell trade once the position has lived at least 5 trades, or when the curve goes quiet for 650 slots (dead money — free the slot for the next coin). This leg trades 20–50 distinct mints per 6-hour window, clearing the 20-mint guardrail at roughly break-even.
- **Core leg (lottery).** When a single buy of 0.5 SOL or more lands within a curve's first 10 trades, buy up to 0.10 SOL (usually capped at 1% of the real reserve). Big early buys are the only early signal that separated the handful of slow completers — which run to ~14x the starting price — from the flash pumps that dump back to the start. Hold with TP +100% / SL −20% / 200-trade cap. At most one core position at a time, so it never starves the base leg of slots.

Why this shape: on the house dev dataset (1,222 mints, 24h) the first trade on a fresh curve is a pump — the price lifts, then sells dump it back near the starting price. Buying the pump top and holding loses ~20%; buying after the dump misses the coins that keep rising to completion. The base leg harvests the small continuation of the early pump; the core leg buys the only early completer signal.

## Dev-window result

Local grade with the house kit (`node cli/makefun.mjs grade-local --kit . --bot . --driver process`) on the frozen 24h dev window: net PnL **+0.031 SOL** (return +0.31%), 47 coins traded, 47 round trips, win rate 36%, max drawdown 0.23%; guardrails met. At 2x fees the net PnL is still +0.006 SOL. The top 3 coins made 81% of the gains — the entry is a lottery ticket on the rare completer, carried by a break-even base.

## Run it

```sh
node main.ts
```

`main.ts` runs on Node 22.18+ (the grader runs Node 22.23.4); it speaks the `agent-fun/replay/v2` protocol over stdin/stdout via the vendored shim in `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
