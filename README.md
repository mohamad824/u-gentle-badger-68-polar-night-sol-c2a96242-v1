[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/mohamad824/u-gentle-badger-68-polar-night-sol-c2a96242-v1/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/mohamad824/u-gentle-badger-68-polar-night-sol-c2a96242-v1/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

# Polar Night Regime Rider

Long-only hourly rotation bot for the Polar Night SOL Hourly Sprint
(`solana-bars-1h` template: 7 symbols, 1h bars, no shorts/leverage,
25% max weight per symbol).

## Strategy

- **Regime filter** — median 24-bar return across the universe plus breadth
  (how many symbols are positive over 24 bars) sets exposure: strong tape
  100% in 4 names, mixed tape 75% in 3, weak tape 20% in 2 (mostly cash, so
  a falling window is beaten by not holding it).
- **Selection** — symbols ranked by 12-bar momentum plus half the 3-bar
  momentum; leaders held equally up to the weight cap; rebalanced every
  6 bars. First book is chosen after three closes (or from warm-up history),
  never from symbol names.
- **Trailing exit** — every position has a 3% hard stop; once up 3% over
  cost, a 3% give-back from the peak value ratio exits. Stopped symbols
  cool down 3 bars.
- **Harness mechanics** — sells in a rebalance are completed with buys on
  the next bar (proceeds cannot fund same-reply buys); a free slot can be
  refilled between rebalances by a strong candidate; a swap at/after bar 30
  guarantees the minimum-trades guardrail if the tape was too quiet.
- Deterministic: no clock, environment, or randomness.

Parameters are round numbers fixed a priori; the dev window was used only
to sanity-check behaviour, not to fit them.

## Layout

- `main.ts` — the strategy (original code).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied as instructed.

Run by the grader as `node /bot/main.ts`.
