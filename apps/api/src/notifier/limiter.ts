// In-process token bucket: `capacity` tokens, refilled evenly over `perMs`.
export class TokenBucket {
  private tokens: number;
  private last: number;

  constructor(
    private readonly capacity: number,
    private readonly perMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  take(): { ok: true } | { ok: false; waitMs: number } {
    const t = this.now();
    const rate = this.capacity / this.perMs;
    this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * rate);
    this.last = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, waitMs: Math.max(1, Math.ceil((1 - this.tokens) / rate)) };
  }
}
