// Job: the causal race-mode engine for a full 24-hour window — the
// "Range Rider". It is a different design from v1's "Pullback Rider"
// (one trend-only engine: pullback + breakout entries whenever the EMAs
// aligned up) and from the 4-hour scalp engine and the earlier 24-hour
// regime engine. v1's diagnosis (tools/diagnose_v1.py) showed, on the
// published dev window (drift only +15.4 bps over 24h, range 442 bps —
// a RANGE day, not a trend day):
//   - Pullback entries WORK: 13 trips, +$2.11.
//   - Breakout entries BLEED: 5 trips, -$1.70 (avg -$0.34, worst -$0.65).
//     Breakouts buy the top of a range and reverse. v2 KILLS breakouts.
//   - SL -30 bps is the main leak: 7 SL trips, -$3.55, because
//     whole-position sells bundle legs (one leg's stop exits every leg).
//     v2 widens the trend stop to -50 bps.
//   - Down-drift slices bleed: last 6h (drift -106 bps) -$1.84 with 12
//     trades. v2 trades NOTHING in a down regime.
//   - Buy-and-hold $100 for the day = +$0.02. The money is in the
//     swings (range 442 bps), not the drift. v2 adds a MEAN-REVERSION
//     engine for range regimes: buy the dip below EMA48, sell the bounce.
//
//   Regime (causal, trailing 240 bars): drift240 = close/close[-240] - 1.
//     TREND-UP: drift240 >= +100 bps AND EMA12 > EMA48 > EMA240 aligned.
//     DOWN:     drift240 <= -25 bps -> NO entries at all.
//     RANGE:    everything else (drift between -25 and +100 bps).
//   TREND-UP engine: pullback entries ONLY (close <= EMA12, >= EMA48),
//     at most 2 legs of $100, spacing >= 12 bars, exits TP +100 /
//     SL -50 / hold 300 bars, whole-position sell on any leg's exit.
//   RANGE engine: buy the dip (close >= 25 bps below EMA48) only while
//     drift240 >= 0 (no falling knives), EMA48 itself rising (now >= its
//     value 24 bars ago — no dip-buys into a rollover), and the close at
//     least 20 bps above the 240-bar low; exits TP +50 / SL -25 /
//     hold 120 bars. Same sizing/spacing/cooldown/halt/sweep as v1.
//   The drift classifier needs >= 120 bars of history (half its window)
//   before it fires: a 240-bar drift over 60 bars of history is noise.
//   Race warm-up bars provide that history from bar 0, so it costs
//   nothing live; in cold-start backtests it only delays the first
//   entry, which is the honest behaviour.
//
// Everything is causal (only past closes), deterministic (no clock, no
// randomness, no environment), and sized at the $100 minimum so a round
// trip costs about 9 bps instead of about 26 bps at full size.

import { Ema } from "./ema.ts";
import type { Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const SIZE_USDC_MICRO = 100_000_000; // $100 per leg (the minimum notional)
const MAX_SLIPPAGE_BPS = 500;
const MAX_LEGS = 2;
const LEG_SPACING_BARS = 12;
const SL_COOLDOWN_BARS = 30;
const SWEEP_AFTER_BARS = 1200; // last 4 hours of the 1440-bar race

const UP_TREND_DRIFT_BPS = 100;
const DOWN_DRIFT_BPS = -25;
const RANGE_DRIFT_MIN_BPS = 0;
const DRIFT_MIN_BARS = 120;

const TREND_TP_BPS = 100;
const TREND_SL_BPS = 50;
const TREND_MAX_HOLD_BARS = 300;
const RANGE_DIP_BPS = 25;
const RANGE_TP_BPS = 50;
const RANGE_SL_BPS = 25;
const RANGE_MAX_HOLD_BARS = 120;
const LOW_GUARD_BPS = 20;
const SWEEP_TP_BPS = 30;
const SWEEP_SL_BPS = 10;
const SWEEP_MAX_HOLD_BARS = 60;

const VOL_MIN_BPS = 1.5;
const VOL_MAX_BPS = 8.0;
const SWEEP_MOM_BPS = 5;
const HALT_DD_BPS = 150; // 1.5% below the running equity peak

type LegKind = "pullback" | "range" | "sweep";

interface Leg {
  qty: bigint;
  entryPrice: number; // USD, from the buy fill
  entrySeq: number; // batch seq of the fill
  kind: LegKind;
}

export class RaceEngine {
  private readonly emaFast = new Ema(12);
  private readonly emaMid = new Ema(48);
  private readonly emaSlow = new Ema(240);
  private closes: number[] = []; // past closes, oldest first, current last
  private midHist: number[] = []; // EMA48 value after each observed bar
  private legs: Leg[] = [];
  private pendingKind: LegKind = "pullback";
  private barsSeen = 0;
  private buysFilled = 0;
  private lastBuySeq = -1;
  private lastSlSeq = -1;
  private peakEquity = 1_000_000_000; // micro-USDC, the $1,000 start

  /** Observe a race batch's fills (from the previous batch's orders). */
  observeFills(batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== "filled") continue;
      if (f.side === "buy") {
        this.buysFilled += 1;
        this.lastBuySeq = batch.seq;
        this.legs.push({
          qty: BigInt(f.qty),
          entryPrice: Number(f.price) / 1e5,
          entrySeq: batch.seq,
          kind: this.pendingKind,
        });
      } else {
        // Sells always empty the whole position (one order for the full
        // qty): a partial-leg sell can fall below the $100 minimum
        // notional once the leg has lost a few bps, and the harness
        // rejects it. Remove legs greedily, oldest first, until the
        // filled qty is covered.
        let remaining = BigInt(f.qty);
        let stoppedOut = false;
        while (remaining > 0n && this.legs.length > 0) {
          const leg = this.legs[0];
          const slBps = leg.kind === "sweep" ? SWEEP_SL_BPS
            : leg.kind === "range" ? RANGE_SL_BPS : TREND_SL_BPS;
          const pnlBps = (Number(f.price) / 1e5 / leg.entryPrice - 1) * 10000;
          if (pnlBps <= -slBps) stoppedOut = true;
          if (leg.qty <= remaining) {
            remaining -= leg.qty;
            this.legs.shift();
          } else {
            // Should not happen (sells are always whole-position), but
            // keep the books consistent if it ever does.
            this.legs[0] = { ...leg, qty: leg.qty - remaining };
            remaining = 0n;
          }
        }
        // A stop-loss exit starts the cooldown; a take-profit or a time
        // exit at a profit does not.
        if (stoppedOut) this.lastSlSeq = batch.seq;
      }
    }
  }

  /**
   * Fold a race bar's close into the history. Called for warm-up bars too,
   * so the scored window starts with history.
   */
  observeBar(close: number): void {
    this.emaFast.update(close);
    this.emaMid.update(close);
    this.emaSlow.update(close);
    this.closes.push(close);
    if (this.closes.length > 241) this.closes.shift();
    this.midHist.push(this.emaMid.current as number);
    if (this.midHist.length > 300) this.midHist.shift();
  }

  private vol60Bps(): number {
    const n = this.closes.length;
    if (n < 2) return 0;
    const m = Math.min(60, n - 1);
    let sum = 0;
    for (let j = n - m; j < n; j++) {
      sum += Math.abs(this.closes[j] / this.closes[j - 1] - 1) * 10000;
    }
    return sum / m;
  }

  private donchianLow240(): number | null {
    // Lowest close of the last 240 bars BEFORE the current bar.
    const n = this.closes.length;
    if (n < 2) return null;
    const m = Math.min(240, n - 1);
    let lo = Infinity;
    for (let j = n - 1 - m; j < n - 1; j++) {
      if (this.closes[j] < lo) lo = this.closes[j];
    }
    return lo;
  }

  private momentum24Bps(close: number): number {
    const n = this.closes.length;
    if (n < 25) return 0;
    return (close / this.closes[n - 25] - 1) * 10000;
  }

  private drift240Bps(): number | null {
    // Drift over the trailing 240 bars (or fewer at cold start). Needs at
    // least DRIFT_MIN_BARS of history before it classifies anything.
    const n = this.closes.length;
    if (n < DRIFT_MIN_BARS) return null;
    const m = Math.min(240, n - 1);
    return (this.closes[n - 1] / this.closes[n - 1 - m] - 1) * 10000;
  }

  private emaMid24BarsAgo(): number | null {
    // EMA48 value 24 bars ago, from the recorded EMA history.
    if (this.midHist.length < 25) return null;
    return this.midHist[this.midHist.length - 25];
  }

  private tpFor(leg: Leg): number {
    if (leg.kind === "sweep") return SWEEP_TP_BPS;
    return leg.kind === "range" ? RANGE_TP_BPS : TREND_TP_BPS;
  }

  private slFor(leg: Leg): number {
    if (leg.kind === "sweep") return SWEEP_SL_BPS;
    return leg.kind === "range" ? RANGE_SL_BPS : TREND_SL_BPS;
  }

  private holdFor(leg: Leg): number {
    if (leg.kind === "sweep") return SWEEP_MAX_HOLD_BARS;
    return leg.kind === "range" ? RANGE_MAX_HOLD_BARS : TREND_MAX_HOLD_BARS;
  }

  /**
   * Decide the orders for one scored race bar. `close` is the bar's close
   * in USD, `seq` the batch seq, `cash` the account cash in micro-USDC,
   * `positionQty` the held qty in qty-scale-8 units, `equity` the account
   * equity in micro-USDC.
   */
  decide(close: number, seq: number, cash: bigint, positionQty: bigint, equity: number): OrderInput[] {
    this.barsSeen += 1;
    if (equity > this.peakEquity) this.peakEquity = equity;
    const halted = equity < this.peakEquity * (1 - HALT_DD_BPS / 10000);
    this.observeBar(close);

    // Exits: when any leg's TP / SL / time exit hits, the WHOLE position is
    // sold in one order. A partial-leg sell can fall below the $100
    // minimum notional once the leg has lost a few bps, and the harness
    // rejects it; a whole-position sell never has that problem.
    if (this.legs.length > 0 && positionQty > 0n) {
      for (const leg of this.legs) {
        const pnlBps = (close / leg.entryPrice - 1) * 10000;
        const held = seq - leg.entrySeq;
        if (pnlBps >= this.tpFor(leg) || pnlBps <= -this.slFor(leg) || held >= this.holdFor(leg)) {
          return [{ side: "sell", symbol: SYMBOL, qty: positionQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Entries: patient only — never while halted, never more than 2 legs,
    // never sooner than 12 bars after the last leg, never within 30 bars
    // of a stop-loss.
    if (halted || this.legs.length >= MAX_LEGS) return [];
    if (this.lastBuySeq >= 0 && seq - this.lastBuySeq < LEG_SPACING_BARS) return [];
    if (this.lastSlSeq >= 0 && seq - this.lastSlSeq < SL_COOLDOWN_BARS) return [];
    if (positionQty > 0n && this.legs.length === 0) return []; // untracked position: stand down

    const fast = this.emaFast.current;
    const mid = this.emaMid.current;
    const slow = this.emaSlow.current;
    if (fast === null || mid === null || slow === null) return [];

    // Sweep FIRST (guardrail insurance, v1 condition): no buy yet, late
    // day, momentum up and close above EMA48 -> one $100 leg. It must
    // stay reachable even in a DOWN regime or out-of-range vol, or a
    // dead/down race day could end with zero trades and fail the bar.
    if (this.barsSeen >= SWEEP_AFTER_BARS && this.buysFilled === 0
      && this.momentum24Bps(close) >= SWEEP_MOM_BPS && close > mid) {
      this.pendingKind = "sweep";
      return this.buyOrder(cash);
    }

    const vol = this.vol60Bps();
    const volOk = vol >= VOL_MIN_BPS && vol <= VOL_MAX_BPS;
    const drift = this.drift240Bps();
    if (drift === null) return []; // warm-up: need history before classifying
    const alignedUp = fast > mid && mid > slow;
    if (drift <= DOWN_DRIFT_BPS) return []; // DOWN regime: stand down

    if (drift >= UP_TREND_DRIFT_BPS && alignedUp) {
      // TREND-UP: pullback entries only (breakouts killed — they bled
      // -$1.70 in v1). Buy the dip to EMA12, never below EMA48.
      if (volOk && close <= fast && close >= mid) {
        this.pendingKind = "pullback";
        return this.buyOrder(cash);
      }
      return [];
    }

    // RANGE regime: mean-reversion — buy the dip below EMA48, but never
    // in a down drift (falling knife): drift must clear RANGE_DRIFT_MIN_BPS.
    // The mid-line itself must be rising too (no dip-buys into a rollover),
    // and the close must sit above the 240-bar low + LOW_GUARD_BPS.
    if (drift >= RANGE_DRIFT_MIN_BPS && volOk) {
      const dipBps = (mid - close) / mid * 10000;
      if (dipBps >= RANGE_DIP_BPS) {
        const lo = this.donchianLow240();
        if (lo !== null && close < lo * (1 + LOW_GUARD_BPS / 10000)) return [];
        const midAgo = this.emaMid24BarsAgo();
        if (midAgo !== null && mid < midAgo) return [];
        this.pendingKind = "range";
        return this.buyOrder(cash);
      }
    }
    return [];
  }

  private buyOrder(cash: bigint): OrderInput[] {
    const size = BigInt(SIZE_USDC_MICRO);
    const amount = size <= cash ? size : cash;
    if (amount < BigInt(SIZE_USDC_MICRO)) return [];
    return [{ side: "buy", symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
}
