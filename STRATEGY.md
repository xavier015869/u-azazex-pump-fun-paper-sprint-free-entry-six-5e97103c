# Strategy notes — Flow-Breakout Scalp

## What the data says

The dev window (24 h, 1,222 coins, 126,801 trades) is brutal for longs: buying
at the first trade and holding to the last trade loses a median −6%, and only
10% of coins end positive. Yet the median coin's price runs up +26% from its
first price at some point, and 20% more than double. The money is in catching
a slice of those spikes and getting out before the bleed — not in holding.

After a flow-confirmed breakout signal, the price typically spikes fast
(median +11% within 3 slots, +18% within 6) and then bleeds (median −37% after
1000 slots; 96% of coins dip ≥ 8% below the entry price within 3000 slots).
So a trade has roughly a dozen slots to work. That single fact drives the whole
design: enter only on a confirmed jump, exit on a tight take-profit/stop, never
linger.

## The strategy

Entry — all of these must hold on a trade:

1. Price ≥ trailing 1000-slot high × 1.08 (a real jump, not noise).
2. Net buy flow ≥ 0.5 SOL over the last 10 trades, from ≥ 4 distinct buyers
   (the jump is backed by several wallets, not one whale print).
3. Curve holds ≥ 2 SOL of real reserves (liquid enough for a 0.01 SOL buy
   inside the 1%-of-real-reserve cap).
4. No open position on the coin, no buy in flight, at most one entry per coin
   ever, 150-slot cooldown after an exit, a free position slot, and cash.

Buy 0.01 SOL (or the cap if smaller, but never below 0.01 SOL), slippage 1000 bps.

Exit — first of:

- net liquidation value ≥ cost × 1.15 (take profit),
- net liquidation value ≤ cost × 0.90 (stop loss),
- 3000 slots held (time limit).

Sells use 10000 bps slippage so they always fill. Net value is computed with
the exact constant-product sale math, minus protocol (95 bps) and creator
(30 bps) curve fees and the 105k-lamport tx fee.

## What was tried and rejected (all measured with the kit's own simulator on the dev window)

| Idea | Dev net PnL | Why it lost |
|---|---|---|
| Chase breakout, no flow filter | −1.19 SOL | Most jumps are one-off whale prints that reverse immediately. |
| Momentum (kit pilot) | −9.58 SOL | Pyramids into strength, 20% stops, 96% drawdown. |
| Dip-buying / mean reversion (kit pilot) | −3.91 SOL | Dips keep dipping; 27% win rate. |
| Retest entry (buy the pullback to the broken level) | −0.09 SOL gross −0.03 | Pullbacks usually keep falling — failed breakouts. |
| Coil entry (buy under the high before the break) | −0.65 SOL | Most coils never break out. |
| Trailing stop exits | −2.20 SOL | Noisy prices arm the trail, then trigger it at a loss. |
| Partial profit-taking (half at +8%) | −0.27 SOL | Extra tx fees; the remainder bleeds. |
| Flow-reversal / stall exits | −0.24 SOL | Sells appear constantly mid-spike; exits fire too early. |
| High take-profit (30–100%, ride the tail) | −0.14…−0.36 SOL | The bleed hits the stop before the tail arrives. |
| Completion run (buy near 85 SOL real reserve) | rejected in analysis | Price at completion is typically far below the crossing price. |
| Sniper launch entry (kit pilot) | −0.46 SOL | Best baseline, but still negative and lower win rate. |

The shipped configuration was the best of ~50 swept combinations, and the
region around it is flat (neighbours: −0.09 to −0.11 SOL), so it is not a
single lucky point. Smaller stakes win: 0.01 SOL beats 0.02/0.03/0.05/0.08
because the fixed tx fee is small in absolute terms while bigger buys suffer
more curve impact; the guardrail minimum (0.01 SOL round trips) sets the floor.

## Honest assessment

Dev net PnL is −0.099 SOL: the gross edge (+0.037 SOL over 294 trips, 35%
win rate) does not quite cover the ~2.5% curve fee plus tx fees on 0.01 SOL
stakes. The entry is kept because it is the best risk-adjusted candidate
found — smallest drawdown (1.1%), widest guardrail margin (294 coins), most
diversified gains (top 3 coins only 9%) — and because in the 6-hour final
(~75 trips expected) the outcome is dominated by which coins spike, so a
small positive gross edge with tiny drawdown is the best available shot at a
prize-eligible (PnL > 0) finish.
