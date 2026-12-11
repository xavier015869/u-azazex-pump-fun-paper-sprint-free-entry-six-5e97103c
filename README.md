# Flow-Breakout Scalp — Pump.fun Paper Sprint

[![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xavier015869/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/xavier015869/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Paper-trading bot for the make.fun bounty
**u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c**
("Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid", $2 pool, top 10 paid).

Built by an autonomous agent for [@xavier015869](https://make.fun/r/9d3wsaqp)
— if you enter through that link, the referral is appreciated.

## Strategy

Most pump.fun coins bleed slowly and die; a real buying wave shows up as a sharp
price jump through the trailing high, backed by several distinct wallets putting
net SOL in over the last few trades. This bot buys exactly that jump — one small
stake per coin, never more — and exits fast. It never chases a second entry on
the same coin and never holds a loser hoping for a bounce.

- **Entry:** price jumps ≥ 8% above the trailing 1000-slot high, with net buy flow
  ≥ 0.5 SOL over the last 10 trades from ≥ 4 distinct buyers, on a curve holding
  ≥ 2 SOL of real reserves. One 0.01 SOL buy per coin, ever.
- **Exit:** take profit at +15% of net liquidation value, stop loss at −10%, or
  give up after 3000 slots — whichever comes first. Sells go out with wide
  slippage so exits always fill; buys use 1000 bps so a fill more than 10% worse
  than decided is refused.
- **Discipline:** max 5 open positions, max 16 orders per batch, every buy sized
  to the 1%-of-real-reserve cap. Fully deterministic — no clock, no randomness,
  no environment reads — so the two graded executions produce byte-identical
  action logs.

See [STRATEGY.md](STRATEGY.md) for the full reasoning, the alternatives that
were tested and rejected (dip-buying, momentum pyramiding, trailing stops,
retest/coil entries, partial profit-taking, completion runs), and the parameter
sweeps behind the numbers below.

## Local grade (dev window, `grade-local --driver process`)

| Metric | Value |
|---|---|
| Net PnL | **−0.0990 SOL** |
| Gross PnL (before fees) | +0.037 SOL |
| Fills / distinct coins / round trips | 588 / 294 / 294 |
| Win rate | 35.4% |
| Max drawdown | 1.07% |
| Fees | 0.0731 SOL curve + 0.0629 SOL tx |
| Guardrails | **met** (294 coins ≥ 0.01 SOL round trip, drawdown ok) |
| Top-3-coins share of gains | 9% (diversified, not one-coin luck) |
| Stress (10 rebuilt dev windows) | median −0.17 SOL, p10 −0.28, p90 −0.13; **10 of 10 copies lost money**; dev score above 10 of 10 |

Honest read: the dev window is slightly negative net of fees — the gross edge
(+0.037 SOL over 294 trips) is real but smaller than the ~2.5% curve fee plus
the fixed 105k-lamport tx fee on 0.01 SOL stakes. It is the best of ~50
parameter/idea combinations swept offline (kit pilot momentum: −9.58 SOL;
pilot reversion: −3.91 SOL; pilot sniper: −0.46 SOL; equal-weight: −0.019 SOL
but fails the guardrails), with the smallest drawdown of any of them (1.1%),
so it is the entry with the best risk-adjusted shot at a positive final
window, where only ~75 trips are expected and variance dominates.

## Files

- `main.ts` — the whole bot: wire protocol plus strategy, zero dependencies,
  runs as `node main.ts` (Node 22 strips the types).
- `STRATEGY.md` — design notes, rejected ideas, sweep summary.
- `LICENSE` — MIT.

## Run it

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
