import { createHash } from 'node:crypto';

export const SIGNAL_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

export interface DiscoveryBudgetExhaustedEvent {
  scope: 'session' | 'global';
  sessionId: string;
  sessionDigest: string;
  limit: number;
  windowMs: number;
}

export interface SignalRateLimiterOptions {
  strongRateLimitPerHour: number;
  discoveryRateLimitPerHour: number;
  discoveryRateLimitPerSessionPerHour: number;
  windowMs?: number;
  maxSessionBuckets?: number;
  now?: () => number;
  onDiscoveryExhausted?: (event: DiscoveryBudgetExhaustedEvent) => void;
}

interface RateLimitBucket {
  count: number;
  windowStart: number;
  exhaustionLogged?: boolean;
}

export class SignalRateLimiter {
  private readonly strongRateLimitPerHour: number;
  private readonly discoveryRateLimitPerHour: number;
  private readonly discoveryRateLimitPerSessionPerHour: number;
  private readonly windowMs: number;
  private readonly maxSessionBuckets: number;
  private readonly now: () => number;
  private readonly onDiscoveryExhausted?: (event: DiscoveryBudgetExhaustedEvent) => void;
  private readonly strongBuckets = new Map<string, RateLimitBucket>();
  private discoveryBucket: RateLimitBucket = { count: 0, windowStart: 0 };
  private readonly discoverySessionBuckets = new Map<string, RateLimitBucket>();

  constructor(options: SignalRateLimiterOptions) {
    this.strongRateLimitPerHour = options.strongRateLimitPerHour;
    this.discoveryRateLimitPerHour = options.discoveryRateLimitPerHour;
    this.discoveryRateLimitPerSessionPerHour = options.discoveryRateLimitPerSessionPerHour;
    this.windowMs = options.windowMs ?? SIGNAL_RATE_LIMIT_WINDOW_MS;
    this.maxSessionBuckets = options.maxSessionBuckets ?? 64;
    this.now = options.now ?? Date.now;
    this.onDiscoveryExhausted = options.onDiscoveryExhausted;
  }

  tryConsumeStrongSignal(sessionId: string): boolean {
    const now = this.now();
    let bucket = this.strongBuckets.get(sessionId);
    if (!bucket || now - bucket.windowStart >= this.windowMs) {
      bucket = { count: 0, windowStart: now };
      this.strongBuckets.set(sessionId, bucket);
    }
    if (bucket.count >= this.strongRateLimitPerHour) return false;
    bucket.count += 1;
    return true;
  }

  tryConsumeDiscoveryBudget(sessionId: string): boolean {
    if (this.discoveryRateLimitPerHour <= 0) return true;
    const now = this.now();

    if (now - this.discoveryBucket.windowStart >= this.windowMs) {
      this.discoveryBucket = { count: 0, windowStart: now };
    }

    if (this.discoveryRateLimitPerSessionPerHour > 0) {
      const existing = this.discoverySessionBuckets.get(sessionId);
      const bucket: RateLimitBucket = !existing || now - existing.windowStart >= this.windowMs
        ? { count: 0, windowStart: now }
        : existing;
      if (bucket.count >= this.discoveryRateLimitPerSessionPerHour) {
        this.discoverySessionBuckets.set(sessionId, bucket);
        this.reportDiscoveryExhaustion({ scope: 'session', sessionId, limit: this.discoveryRateLimitPerSessionPerHour, bucket });
        return false;
      }
      bucket.count += 1;
      this.discoverySessionBuckets.set(sessionId, bucket);
      this.pruneDiscoverySessionBuckets(now);
    }

    if (this.discoveryBucket.count >= this.discoveryRateLimitPerHour) {
      this.reportDiscoveryExhaustion({ scope: 'global', sessionId, limit: this.discoveryRateLimitPerHour, bucket: this.discoveryBucket });
      return false;
    }
    this.discoveryBucket.count += 1;
    return true;
  }

  private reportDiscoveryExhaustion(input: {
    scope: 'session' | 'global';
    sessionId: string;
    limit: number;
    bucket: RateLimitBucket;
  }): void {
    if (input.bucket.exhaustionLogged) return;
    input.bucket.exhaustionLogged = true;
    this.onDiscoveryExhausted?.({
      scope: input.scope,
      sessionId: input.sessionId,
      sessionDigest: createHash('sha256').update(input.sessionId, 'utf8').digest('hex').slice(0, 12),
      limit: input.limit,
      windowMs: this.windowMs,
    });
  }

  private pruneDiscoverySessionBuckets(now: number): void {
    if (this.discoverySessionBuckets.size <= this.maxSessionBuckets) return;
    for (const [key, bucket] of this.discoverySessionBuckets) {
      if (now - bucket.windowStart >= this.windowMs) this.discoverySessionBuckets.delete(key);
    }
  }
}
