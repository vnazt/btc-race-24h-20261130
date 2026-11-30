// Job: decide whether a bar belongs to the published dev window or the live
// race, from the bar's close time only. The bot never reads the wall clock;
// bar time is its clock. Dev bars close 2026-11-29T21:49:00Z through
// 2026-11-30T21:48:00Z; race bars close 2026-11-30T22:04:00Z through
// 2026-12-01T22:03:00Z. The split is the midpoint between the two windows,
// so either window is recognised even if its exact bounds shift slightly.

export const DEV_END_MS = 1795988880000; // 2026-11-30T21:48:00Z, last dev close
export const RACE_START_MS = 1795989780000; // 2026-11-30T22:03:00Z
export const MODE_SPLIT_MS = (DEV_END_MS + RACE_START_MS) / 2; // 2026-11-30T21:55:30Z

export type Mode = "dev" | "race";

export function modeForBarCloseMs(t: number): Mode {
  return t < MODE_SPLIT_MS ? "dev" : "race";
}
