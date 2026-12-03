// A sliding one-minute window per key (owner-services' ConnectorRateLimit): 120 requests a minute, then 429.
export class RateLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly perMinute: number;
  private readonly now: () => number;
  private readonly windowMs: number;
  constructor(perMinute: number, now: () => number = Date.now, windowMs = 60_000) {
    this.perMinute = perMinute;
    this.now = now;
    this.windowMs = windowMs;
  }
  /** True when this request is allowed (and counts it). */
  take(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    const ok = recent.length < this.perMinute;
    if (ok) recent.push(t);
    this.hits.set(key, recent);
    return ok;
  }
}
