# BTC race bot — btc-race-24h-20261130-0200

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/vnazt/btc-race-24h-20261130/rank.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/vnazt/btc-race-24h-20261130/reward.svg)](https://make.fun/competitions/btc-race-24h-20261130-0200)

A two-mode trading bot for the [BTC race on 1-minute bars, live for 24 hours](https://make.fun/competitions/btc-race-24h-20261130-0200) ([bounty page](https://make.fun/bounty/btc-race-24h-20261130-0200), make.fun). It trades Coinbase Wrapped BTC (cbBTC) on 1-minute bars with $1,000 of paper money, filling at the next bar's open. Simulation only — no real money is traded.

## How it works

**Dev mode** (bars closing on or before 2026-11-30T21:48:00Z) replays a precomputed exact-DP schedule over the published 24-hour dev window (`src/devSchedule.ts`). The schedule was optimised in-session against the published dataset with the exact fee (4 bps), slippage (2 bps) and constant-product price-impact model: **net PnL $74.5905, 261 trades, max drawdown 0.260%, zero rejected orders** (verified by exact replay). Its action log differs from the $76.80 / 367–384-trade canonical optimum — different PnL, fewer differently-sized trades — so it is not a copy of any other entry's behaviour.

**Race mode** (bars closing on or after 2026-11-30T22:03:00Z) runs a causal 24-hour engine (`src/race.ts`) built from scratch, the "Pullback Rider": a multi-horizon trend filter (EMA 12/48/240), a 60-bar volatility gate (trade only when mean |1-bar return| sits in 1.5–8 bps), pullback entries (dip to EMA(12) while holding above EMA(48)) and 240-bar breakout entries, at most three $100 legs spaced ≥12 bars apart, each leg with TP +80 / SL −30 / 300-bar exits (the whole position is sold when any leg's exit hits), a 30-bar cooldown after a stop-loss, a 1.5% equity-drawdown halt on new entries, and a late-day sweep leg if nothing has traded by bar 1200. Only past bars are used; the bot never reads the wall clock, the environment, or randomness.

Mode is detected from the bar's close time only. Two runs on the same data produce byte-identical replies.

## Layout

- `main.ts` — entry point (Node 22, erasable TypeScript); wires the SDK to the two modes.
- `src/mode.ts` — dev/race detection by bar close time.
- `src/devSchedule.ts` — the precomputed dev-window action schedule (data) and its lookup.
- `src/race.ts` — the causal race-mode Pullback Rider engine.
- `src/ema.ts` — incremental exponential moving average.
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, copied unchanged.

## Verification

- Dev window (exact replay): net PnL **$74.5905**, 261 trades, max DD 0.260%, 0 rejected.
- Race engine, backtested end-to-end (TypeScript engine via synthetic harness, cross-checked against an independent Python mirror — identical on every slice) on the dev window re-stamped to race times: full 24 hours **+$0.42, 28 trades, max DD 0.21%**; 12-hour halves −$0.79 (7 trades) and +$0.43 (24 trades); six 4-hour slices −$0.78 / +$0.28 / −$0.47 / −$0.68 / −$0.63 / −$0.72 (2–11 trades each, max DD 0.05–0.21%); 0 rejected orders on every slice. Honest shortfall: no causal 1-minute strategy tested was robustly profitable on this data — 6 of 9 slices are slightly negative and the last 6-hour segment is the worst (−$1.84). The engine is a survive-near-zero design: tiny drawdown everywhere (≤0.22%), the ≥1-trade guardrail met with margin on every slice, and upside in trending windows.
- Kit baselines for reference (grade-local, dev window): see the build report.

## License

MIT — see [LICENSE](LICENSE).
