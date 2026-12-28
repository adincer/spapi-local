import type { Clock } from './clock.ts';
import type { Operation } from './spec.ts';

/**
 * Token buckets, one per caller and operation. Each starts full at the burst size
 * and refills at the published rate, which is how Amazon describes its usage plans.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly clock: Clock;
  /** Multiplies every refill rate. Burst sizes stay as published. */
  readonly speed: number;

  constructor(clock: Clock, speed = 1) {
    this.clock = clock;
    this.speed = speed;
  }

  take(caller: string, operation: Operation): boolean {
    if (!operation.limit) return true;
    const { rate, burst } = operation.limit;
    const key = `${caller} ${operation.key}`;
    const now = this.clock.now();
    const bucket = this.buckets.get(key) ?? { tokens: burst, at: now };
    const elapsed = Math.max(0, now - bucket.at) / 1000;
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed * rate * this.speed);
    bucket.at = now;
    // The small allowance stops rounding from denying a token that is exactly due.
    const allowed = bucket.tokens >= 1 - 1e-9;
    if (allowed) bucket.tokens = Math.max(0, bucket.tokens - 1);
    this.buckets.set(key, bucket);
    return allowed;
  }

  reset(): void {
    this.buckets.clear();
  }
}
