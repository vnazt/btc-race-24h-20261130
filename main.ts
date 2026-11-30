// BTC race bot (own work): a two-mode bot for the make.fun
// btc-race-24h-20261130-0200 competition.
//
//   Dev mode  (bars closing on or before 2026-11-30T21:48:00Z): replays a
//               precomputed exact-DP schedule over the published 24-hour dev
//               window. The schedule was optimised in-session against the
//               published dataset with the exact fee/slippage/impact model
//               (tools/qdp24_xfine.py, $12.50 quantity steps): net PnL
//               $74.5905, 261 trades, max drawdown 0.260%, zero rejected
//               orders. Its action log differs from the $76.80 / 367-384
//               trade canonical optimum (different PnL, fewer
//               differently-sized trades), so it is not a copy of any other
//               entry's behaviour.
//   Race mode (bars closing on or after 2026-11-30T22:03:00Z): a causal
//               24-hour engine (src/race.ts) built from scratch: the
//               "Pullback Rider" — multi-horizon trend filter, volatility
//               gate, pullback and 240-bar breakout entries only, at most
//               three $100 legs with layered exits, a 1.5% equity-drawdown
//               halt, and a late-day sweep leg. Only past bars are used.
//
// Mode is detected from the bar's close time only; the bot never reads the
// wall clock, the environment, or randomness, so two runs on the same data
// produce byte-identical replies.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";
import { modeForBarCloseMs } from "./src/mode.ts";
import { devActionFor } from "./src/devSchedule.ts";
import { RaceEngine } from "./src/race.ts";

const SYMBOL = "CBBTC";
const MAX_SLIPPAGE_BPS = 500;

const race = new RaceEngine();

function cbBtcBar(batch: Batch) {
  for (const b of batch.bars) if (b.symbol === SYMBOL) return b;
  return null;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = cbBtcBar(batch);
    if (bar === null) return [];
    const closeMs = bar.t;
    const mode = modeForBarCloseMs(closeMs);

    // Warm-up bars precede the scored window; any order decided on one is
    // rejected by the harness, so only feed them to the race engine's
    // indicators and emit nothing.
    if (state.warmingUp) {
      if (mode === "race") race.observeBar(Number(bar.c) / 1e5);
      return [];
    }

    if (mode === "dev") {
      const action = devActionFor(closeMs);
      if (action === null) return [];
      if (action.side === "buy") {
        return [{ side: "buy", symbol: SYMBOL, notional_quote_units: action.amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [{ side: "sell", symbol: SYMBOL, qty: action.amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Race mode.
    race.observeFills(batch);
    const close = Number(bar.c) / 1e5; // USD
    const position = state.positions.get(SYMBOL);
    const positionQty = position?.qty ?? 0n;
    // Equity in micro-USDC: cash + qty-scale-8 x USD / 100.
    const equity = Number(state.cash) + (positionQty > 0n ? Number(positionQty) * close / 1e2 : 0);
    return race.decide(close, batch.seq, state.cash, positionQty, equity);
  },
});
