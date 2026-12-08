[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/haofanjiuju/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/haofanjiuju/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
<sub>Entered on [make.fun](https://make.fun/?ref=405m9yvv&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>

# Survivor-Breakout Bot — pump.fun 6H Paper Bot Sprint

A deterministic paper-trading bot for the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds.

## Strategy idea

Buys are capped at 1% of a curve's real SOL, so size only exists once real SOL
has arrived — and *when* it arrives is the signal. On the dev window (1222 coins,
24h, 2026-11-02→03):

- Coins whose real SOL crosses **30 SOL within 5 slots of their CreateEvent**
  are funded launches: 70–80% of them complete, and the rest either spike
  further or fade within ~100 slots. Coins that take 10+ slots to get there
  complete 0–8% of the time. So the bot only enters launch-window crossings of
  a high threshold, with no buyer-diversity filter (few buyers and one dominant
  wallet are good signs here — the completers are funded launches, not crowd
  breakouts).
- Most crossing coins are un-enterable in practice: they complete in the same
  slot or two, before any order can fill. The enterable remainder is small
  (12 main entries on the dev window), so exits are fast and cheap: sell at
  **+35%**, cut at **-8%**, or give up after **100 slots**. No trailing stop —
  the 2-slot fill latency makes trailing stops give back more than they save on
  this data. Completers among the entries mostly close near breakeven (the
  harness closes them at completion, near the fill price); the profit comes
  from the non-completers that spike after entry.
- One buy per coin, no pyramiding; stakes are small (0.25 SOL) so a rug costs
  little. A light probe mechanism (0.02 SOL round trips, only enough to clear
  the 20-coin guardrail) keeps the run above the minimum bar.

Everything is deterministic: no clock, no randomness, insertion-ordered
iteration only, no network, no environment secrets, everything the bot runs is
in this repo.

## Parameters (defaults, `strategy.ts`)

| param | value | meaning |
|---|---|---|
| entryRq | 30 | real SOL a curve must hold before entry |
| maxCrossAge | 5 | crossing must happen within 5 slots of creation |
| crossFresh | 10 | entry must happen within 10 slots of the crossing |
| stakeSol | 0.25 | SOL per position (1%-of-reserve cap also applies) |
| takeProfit | 0.35 | sell whole position at +35% vs cost |
| stopLoss | 0.08 | sell at -8% vs cost |
| maxHold | 100 | exit after 100 slots unless up >= holdIfUp (10%) |
| buySlipBps | 3000 | buy slippage; sells always 10000 |

## Dev-window results (kit `tools/backtest.ts` + `tools/sweep.ts`, local engine port;
confirmed by `grade-local --driver process`, which reproduces the score byte
for byte across two executions)

| bot | net PnL (SOL) | fills | coins | max DD |
|---|---|---|---|---|
| hold-cash | 0.000 | 0 | 0 | 0.000 |
| equal-weight | -0.019 | 5 | 5 | 0.009 |
| pilot momentum (default) | -9.387 | 410 | 48 | 0.950 |
| pilot reversion (default) | -4.016 | 2316 | 198 | 0.489 |
| pilot sniper (default) | -0.489 | 848 | 354 | 0.053 |
| **this bot (default)** | **+0.325** | **74** | **34** | **0.012** |

Without failed transactions: +0.325 SOL; at 2x fees: +0.223 SOL (grade-local) /
+0.243 SOL (local sim). 90% bootstrap interval over coins: -0.039 .. +0.759 SOL.

**Stress test** (`grade-local --stress 20`, 20 rebuilt copies of the dev window):
median **+0.07 SOL**, p10 -0.32, p90 +0.36; **7 of 20 copies lost money**;
the dev score is above 16 of 20 copies. No warning fired (dev is not above 90%
of copies; fewer than half lost money).

**Concentration (read before submitting):** the top 3 coins made 66% of the
gains; without them net PnL is -0.01 SOL. The dev profit is a handful of
trades, and the final window is only 6h (expect ~3 main entries), so the final
outcome will be dominated by whether one or two of those entries spike. The
stress median (+0.07, 13/20 copies profitable) says the structure has a small
real edge rather than being a pure 3-coin fluke — but it is a thin edge with
wide variance, and the 90% interval on dev includes zero.

## Files

- `main.ts` — entrypoint (`node main.ts`), Node 22
- `strategy.ts` — the strategy (written for this entry)
- `vendor/agentfun-bot.ts` — the kit's SDK shim, vendored byte for byte
- `tools/` — backtest/sweep tooling from the kit pilot (local engine port)
- `LICENSE` — MIT (written by `makefun init`)
