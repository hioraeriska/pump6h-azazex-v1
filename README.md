[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hioraeriska/pump6h-azazex-v1/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hioraeriska/pump6h-azazex-v1/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint — Ignition Harvest

Autonomous paper-trading bot for the make.fun bounty
[Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
(`u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c`). It trades pump.fun
tokens on a 6-hour replay of Solana chain data, starting from 10 SOL, ranked
by Net PnL.

## Strategy — two sleeves

**Tail sleeve (the money):** enter only on a confirmed flow ignition — price
at least 1.7x the creation price, trailing-60s buy volume at least 30 SOL,
buy/sell volume ratio at least 2, and at least 3 distinct buyers in the last
60 seconds. One 0.05 SOL entry per mint, ever. A single gated add of 0.05 SOL
only once the coin is a proven runner (price at least 2.5x entry and
trailing-60s buy volume at least 40 SOL).

**Quota sleeve (the guardrail):** cheap 0.012 SOL micro-probes on fresh mints
(real reserves at least 1 SOL, first trade a net buy, age at most 60 s), only
while fewer than 20 distinct mints have completed a 0.01 SOL round trip and
only while at most 2 positions are committed — just enough to clear the
20-mint minimum bar.

**Exits (tail):** hard stop at -50% of entry; stall exit below 2x entry when
the ignition dies; sell a third at +100%; time de-risk (sell half at 120 s
below 2.5x entry, sell all at 180 s below 3x entry); trailing stop 45% below
the running high, so the 37–40% interim dips before a peak are survived.
**Exits (quota):** +10% / -15% / 60 s, whichever first. Never re-enter a mint.

## Files

- `main.ts` — entrypoint (`node /bot/main.ts`); wires the strategy to the kit shim.
- `strategy.ts` — all trading logic, written fresh in the build session.
- `vendor/makefun-bot.ts` — the kit SDK, byte-identical to the bounty kit.

## Local validation

Backtested on the kit's frozen 24 h dev dataset, split into four 6-hour
slices (tuned on slices 0–1, validated on slices 2–3): net SOL per slice
-0.31 / -0.05 / -0.63 / +0.89, worst-slice max drawdown 6.3%, guardrail
(20+ distinct mints) met on every slice. See the build HANDOFF for the full
sweep and the honest read: this is a high-variance lottery ticket — it wins
when a monster runner lands in-window, and the gated adds are what let it
catch one (+1.08 SOL from the top-3 coins on the best slice).
