// Job: a tiny exponential moving average over bar closes (own work).
// Seeded with the first close seen; `previous` is the value before the
// latest update (null until two closes have been seen).

export class Ema {
  private readonly alpha: number;
  private value: number | null = null;
  private prev: number | null = null;

  constructor(period: number) {
    this.alpha = 2 / (period + 1);
  }

  update(close: number): number {
    this.prev = this.value;
    this.value = this.value === null ? close : this.alpha * close + (1 - this.alpha) * this.value;
    return this.value;
  }

  get previous(): number | null {
    return this.prev;
  }

  get current(): number | null {
    return this.value;
  }
}
