import type { TeamConfig } from "../auth/apiKeys.js";
import { GatewayError } from "../errors.js";

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSeconds: number;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  consume(team: TeamConfig): RateLimitDecision | Promise<RateLimitDecision>;
  peek(team: TeamConfig): RateLimitDecision | Promise<RateLimitDecision>;
  reset(teamId?: string): void | Promise<void>;
}

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private readonly nowFn: () => number;

  constructor(options?: { now?: () => number }) {
    this.nowFn = options?.now ?? (() => Date.now());
  }

  consume(team: TeamConfig): RateLimitDecision {
    const capacity = Math.max(1, team.rpmLimit);
    const refillPerMs = capacity / 60_000;
    const now = this.nowFn();

    let bucket = this.buckets.get(team.id);
    if (!bucket) {
      bucket = { tokens: capacity, lastRefillMs: now };
      this.buckets.set(team.id, bucket);
    }

    const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsedMs * refillPerMs);
    bucket.lastRefillMs = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      const missing = capacity - bucket.tokens;
      const resetSeconds = Math.ceil(missing / (capacity / 60));
      return {
        allowed: true,
        limit: capacity,
        remaining: Math.floor(bucket.tokens),
        resetSeconds,
        retryAfterSeconds: 0,
      };
    }

    const deficit = 1 - bucket.tokens;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil(deficit / (capacity / 60)),
    );
    throw new GatewayError(
      `Rate limit exceeded for team '${team.name}' (${capacity} requests/min). Retry after ${retryAfterSeconds}s.`,
      {
        statusCode: 429,
        errorType: "rate_limit_error",
        code: "rate_limit_exceeded",
        retryable: false,
        headers: { "Retry-After": String(retryAfterSeconds) },
      },
    );
  }

  peek(team: TeamConfig): RateLimitDecision {
    const capacity = Math.max(1, team.rpmLimit);
    const refillPerMs = capacity / 60_000;
    const now = this.nowFn();
    const bucket = this.buckets.get(team.id);

    if (!bucket) {
      return {
        allowed: true,
        limit: capacity,
        remaining: capacity,
        resetSeconds: 0,
        retryAfterSeconds: 0,
      };
    }

    const elapsedMs = Math.max(0, now - bucket.lastRefillMs);
    const tokens = Math.min(capacity, bucket.tokens + elapsedMs * refillPerMs);
    const remaining = Math.floor(tokens);
    const missing = capacity - tokens;
    return {
      allowed: tokens >= 1,
      limit: capacity,
      remaining,
      resetSeconds: Math.ceil(missing / (capacity / 60)),
      retryAfterSeconds:
        tokens >= 1 ? 0 : Math.max(1, Math.ceil((1 - tokens) / (capacity / 60))),
    };
  }

  reset(teamId?: string): void {
    if (teamId) {
      this.buckets.delete(teamId);
      return;
    }
    this.buckets.clear();
  }
}
