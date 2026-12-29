import { AppError } from '../errors.js';

interface Bucket {
  tokens: number;
  lastRefillMs: number;
}

/**
 * Simple in-process token-bucket rate limiter keyed by (principalId, toolName).
 * Prevents runaway model loops from exhausting database connections.
 * In multi-replica production deployments, enforce an equivalent limit at the API gateway / Redis layer.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(maxPerMinute: number) {
    this.capacity = Math.max(1, maxPerMinute);
    this.refillPerMs = this.capacity / 60_000;
  }

  consume(principalId: string, toolName: string): void {
    const key = `${principalId}:${toolName}`;
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing) {
      this.buckets.set(key, { tokens: this.capacity - 1, lastRefillMs: now });
      return;
    }
    const elapsed = Math.max(0, now - existing.lastRefillMs);
    existing.tokens = Math.min(this.capacity, existing.tokens + elapsed * this.refillPerMs);
    existing.lastRefillMs = now;
    if (existing.tokens < 1) {
      throw new AppError('RATE_LIMITED', `Rate limit exceeded for tool '${toolName}'. Retry shortly.`, {
        retryable: true,
      });
    }
    existing.tokens -= 1;

    // Bound memory growth for high principal churn
    if (this.buckets.size > 10_000) {
      const cutoff = now - 300_000;
      for (const [k, b] of this.buckets) {
        if (b.lastRefillMs < cutoff) this.buckets.delete(k);
      }
    }
  }
}
