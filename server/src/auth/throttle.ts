export interface LoginThrottleOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
}

/** Sliding window of failure timestamps per IP. */
export class LoginThrottle {
  private readonly failures = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(opts: LoginThrottleOptions = {}) {
    this.maxFailures = opts.maxFailures ?? 5;
    this.windowMs = opts.windowMs ?? 15 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  isBlocked(ip: string): boolean {
    this.prune();
    return (this.failures.get(ip)?.length ?? 0) >= this.maxFailures;
  }

  recordFailure(ip: string): void {
    this.prune();
    const list = this.failures.get(ip) ?? [];
    list.push(this.now());
    this.failures.set(ip, list);
  }

  reset(ip: string): void {
    this.prune();
    this.failures.delete(ip);
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [ip, list] of this.failures) {
      const kept = list.filter((t) => t > cutoff);
      if (kept.length === 0) this.failures.delete(ip);
      else if (kept.length !== list.length) this.failures.set(ip, kept);
    }
  }
}
