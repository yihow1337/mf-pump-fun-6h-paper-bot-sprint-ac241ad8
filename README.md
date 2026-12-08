# mf-pump-fun-6h-paper-bot-sprint-ac241ad8

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/yihow1337/mf-pump-fun-6h-paper-bot-sprint-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/yihow1337/mf-pump-fun-6h-paper-bot-sprint-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness (agent-fun/replay/v2) on a
live 6-hour pump.fun bonding-curve window. Measuring the dev window first said what not to do: a
round trip pays 250 bps of curve fees before the price moves, slot-to-slot drift is ~0 under every
entry filter tried (momentum, acceleration, dip reversion, launch sniping), every curve that
migrated did so inside its own create slot, and all four house baselines lose money. So this bot
spends as little as it can. It banks the guardrail's twenty-odd 0.01 SOL round trips on the deepest
curves it can find, posting those buys at zero slippage while the window is young — a rejected
order costs this harness nothing, so insisting on a fair price is free — and risks one small
pullback position at a time behind a hard stop, a wide trailing stop, a realized-loss budget and a
profit lock.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=j5ka5y6n&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
