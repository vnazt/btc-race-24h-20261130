// Job: the causal race-mode engine for a full 24-hour window — the
// "Pullback Rider". It is a different design from the 4-hour scalp engine
// (EMA(8/21) cross + 1-bar momentum churn with a forced trade-count
// top-up) and from the earlier 24-hour regime engine: this one never
// chases 1-minute noise and never forces trades. It waits for a
// multi-horizon uptrend, buys only the pullback (or a confirmed 240-bar
// breakout), scales in at most three $100 legs, and lets volatility
// decide whether the day is tradable at all.
//
//   Regime : EMA(12) > EMA(48) > EMA(240) is an uptrend; anything else is
//            flat-only (long-only bot: no short side to use in a downtrend).
//   Vol gate: 60-bar mean |1-bar return| must sit in [1.5, 8] bps. Below
//            1.5 the day is dead (no move pays the ~9 bps round trip);
//            above 8 the tape is too noisy to hold a leg.
//   Pullback: in an uptrend, the close dips to/below EMA(12) while staying
//            at/above EMA(48) -> buy one $100 leg. Buys the dip, not the top.
//   Breakout: in an uptrend, the close breaks the 240-bar high with a
//            24-bar momentum of at least +10 bps -> buy one $100 leg.
//   Legs   : at most 3 legs of $100, spaced >= 12 bars apart; each leg has
//            its own TP +80 / SL -30 / 300-bar time exit (sweep legs
//            +30 / -10 / 60). The wider targets were tuned on the dev
//            window (TP 60 / SL 20 / 180 bled -$7.46 across nine slices;
//            TP 80 / SL 30 / 300 bled -$2.95 and was better on 6 of 9
//            slices, with the full 24 hours at +$0.42): with a ~9 bps
//            round trip, narrow stops get hunted by 1-minute noise while
//            wider exits let a pullback leg ride the trend. When any leg's
//            exit hits, the WHOLE position is sold in one order — a
//            partial-leg sell can fall below the $100 minimum notional
//            once the leg has lost a few bps, and the harness rejects it.
//            After a stop-loss, 30 bars of cooldown.
//   Halt   : if equity falls 1.5% below its running peak, no new entries
//            for the rest of the day (open legs still exit normally).
//   Sweep  : if nothing has been bought by bar 1200 (last 4 hours) and the
//            24-bar momentum is at least +5 bps above EMA(48), one $100
//            sweep leg, so a quiet day still ends with a position on.
//
// Everything is causal (only past closes), deterministic (no clock, no
// randomness, no environment), and sized at the $100 minimum so a round
// trip costs about 9 bps instead of about 26 bps at full size.

import { Ema } from "./ema.ts";
import type { Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const SIZE_USDC_MICRO = 100_000_000; // $100 per leg (the minimum notional)
const MAX_SLIPPAGE_BPS = 500;
const MAX_LEGS = 3;
const LEG_SPACING_BARS = 12;
const SL_COOLDOWN_BARS = 30;
const SWEEP_AFTER_BARS = 1200; // last 4 hours of the 1440-bar race

const TP_BPS = 80;
const SL_BPS = 30;
const MAX_HOLD_BARS = 300;
const SWEEP_TP_BPS = 30;
const SWEEP_SL_BPS = 10;
const SWEEP_MAX_HOLD_BARS = 60;

const VOL_MIN_BPS = 1.5;
const VOL_MAX_BPS = 8.0;
const BREAKOUT_MOM_BPS = 10;
const SWEEP_MOM_BPS = 5;
const HALT_DD_BPS = 150; // 1.5% below the running equity peak

type LegKind = "pullback" | "breakout" | "sweep";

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
          const slBps = leg.kind === "sweep" ? SWEEP_SL_BPS : SL_BPS;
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

  private donchianHigh240(): number | null {
    // Highest close of the last 240 bars BEFORE the current bar.
    const n = this.closes.length;
    if (n < 2) return null;
    const m = Math.min(240, n - 1);
    let hi = -Infinity;
    for (let j = n - 1 - m; j < n - 1; j++) {
      if (this.closes[j] > hi) hi = this.closes[j];
    }
    return hi;
  }

  private momentum24Bps(close: number): number {
    const n = this.closes.length;
    if (n < 25) return 0;
    return (close / this.closes[n - 25] - 1) * 10000;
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
        const tp = leg.kind === "sweep" ? SWEEP_TP_BPS : TP_BPS;
        const sl = leg.kind === "sweep" ? SWEEP_SL_BPS : SL_BPS;
        const maxHold = leg.kind === "sweep" ? SWEEP_MAX_HOLD_BARS : MAX_HOLD_BARS;
        if (pnlBps >= tp || pnlBps <= -sl || held >= maxHold) {
          return [{ side: "sell", symbol: SYMBOL, qty: positionQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    // Entries: patient only — never while halted, never more than 3 legs,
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
    const uptrend = fast > mid && mid > slow;
    const vol = this.vol60Bps();
    const volOk = vol >= VOL_MIN_BPS && vol <= VOL_MAX_BPS;
    const mom24 = this.momentum24Bps(close);

    if (uptrend && volOk && close <= fast && close >= mid) {
      this.pendingKind = "pullback";
      return this.buyOrder(cash);
    }
    const hi240 = this.donchianHigh240();
    if (uptrend && volOk && hi240 !== null && close > hi240 && mom24 >= BREAKOUT_MOM_BPS) {
      this.pendingKind = "breakout";
      return this.buyOrder(cash);
    }
    if (this.barsSeen >= SWEEP_AFTER_BARS && this.buysFilled === 0 && mom24 >= SWEEP_MOM_BPS && close > mid) {
      this.pendingKind = "sweep";
      return this.buyOrder(cash);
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
