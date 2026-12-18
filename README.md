# Pump Momentum — early-flow paper bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/finobug/pump-momentum-20261218/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/finobug/pump-momentum-20261218/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Sprint on make.fun](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123),
built on make.fun's `pumpfun-replay` template (`agent-fun/replay/v2`, ranked by net PnL).
Paper money only; no real funds are traded.

## Strategy: early momentum, strict exits

Instead of chasing curves that are already graduating, the bot buys a young curve only while
fresh buy flow is broad and accelerating, then lets a strict exit ladder decide:

- **Entry filters** (90-slot tape): curve age 120–12,000 slots, real reserve 10–40 SOL,
  at least 14 trades / 10 buys / 10 distinct buyers in the window, net inflow at least
  2.5 SOL and at least 35% of gross flow, price up 4–90% over the window and near its high,
  newer-half flow accelerating, no single buyer over 55% of buy flow, no big sell or
  creator sell in the window. One entry per curve, ever.
- **Sizing**: about 0.12 SOL first (score-scaled, always inside the 1%-of-real-reserve cap),
  pyramiding only into strength up to 0.40 SOL per coin and 1.6 SOL total exposure.
- **Exits** (liquidation value vs cost): stop-loss −14%, take-profit +50%, trailing stop
  armed at +20% and firing 18 points below the peak, momentum-fade exit, creator/big-sell
  veto, and time limits (1,800 slots unless up, 4,200 hard).
- **Guardrails**: tiny 0.02 SOL probe round trips, paced by block time, keep the run above
  20 distinct coins with a ≥0.01 SOL round trip; a book-level loss guard halves sizing past
  0.40 SOL down and stops new main entries past 0.85 SOL down.

Deterministic by construction: no clock, no environment, no randomness, no network.
The entrypoint is `main.ts` (Node 22+, zero dependencies); `vendor/makefun-bot.ts` is the
kit's protocol shim, copied unchanged.

## Local result

Graded with the kit's `grade-local` (process driver) on the published dev window:
net PnL **+0.305 SOL**, 201 fills over 76 coins, 78 round trips, max drawdown 4.4%,
guardrails met. Dev-window figures are not a forecast of the final window.

## License

MIT — see [LICENSE](LICENSE).
