import { createClient, type RedisClientType } from "redis";
import type { TeamConfig } from "../auth/apiKeys.js";
import { GatewayError } from "../errors.js";
import type { RateLimitDecision, RateLimiter } from "./rateLimiter.js";
import { TokenBucketRateLimiter } from "./rateLimiter.js";

const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local now = tonumber(ARGV[2])
local refill = capacity / 60000
local consume = tonumber(ARGV[3])
local state = redis.call("HMGET", KEYS[1], "tokens", "updated")
local tokens = tonumber(state[1]) or capacity
local updated = tonumber(state[2]) or now
tokens = math.min(capacity, tokens + math.max(0, now - updated) * refill)
local allowed = 1
if consume == 1 then
  if tokens >= 1 then tokens = tokens - 1 else allowed = 0 end
end
redis.call("HSET", KEYS[1], "tokens", tokens, "updated", now)
redis.call("EXPIRE", KEYS[1], 120)
local remaining = math.floor(tokens)
local reset = math.ceil((capacity - tokens) / (capacity / 60))
local retry = 0
if tokens < 1 then retry = math.max(1, math.ceil((1 - tokens) / refill / 1000)) end
return {allowed, remaining, reset, retry}
`;

export class RedisTokenBucketRateLimiter implements RateLimiter {
  private readonly client: RedisClientType;
  private connecting: Promise<void> | null = null;
  constructor(url: string) {
    this.client = createClient({ url });
    this.client.on("error", (error) => console.error("Redis rate limiter error:", error.message));
  }
  private async ready(): Promise<void> {
    if (this.client.isReady) return;
    if (!this.connecting) this.connecting = this.client.connect().then(() => undefined).finally(() => { this.connecting = null; });
    await this.connecting;
  }
  private async check(team: TeamConfig, consume: boolean): Promise<RateLimitDecision> {
    await this.ready();
    const limit = Math.max(1, team.rpmLimit);
    const raw = await this.client.eval(TOKEN_BUCKET_LUA, {
      keys: [`gateway:rate-limit:${team.id}`],
      arguments: [String(limit), String(Date.now()), consume ? "1" : "0"],
    }) as number[];
    const [allowed, remaining, resetSeconds, retryAfterSeconds] = raw;
    if (consume && allowed !== 1) {
      throw new GatewayError(`Rate limit exceeded for team '${team.name}' (${limit} requests/min). Retry after ${retryAfterSeconds}s.`, {
        statusCode: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded", retryable: false,
        headers: { "Retry-After": String(retryAfterSeconds) },
      });
    }
    return { allowed: allowed === 1, limit, remaining, resetSeconds, retryAfterSeconds };
  }
  consume(team: TeamConfig): Promise<RateLimitDecision> { return this.check(team, true); }
  peek(team: TeamConfig): Promise<RateLimitDecision> { return this.check(team, false); }
  async reset(teamId?: string): Promise<void> {
    await this.ready();
    if (teamId) { await this.client.del(`gateway:rate-limit:${teamId}`); return; }
    let cursor = 0;
    do {
      const page = await this.client.scan(cursor, { MATCH: "gateway:rate-limit:*", COUNT: 100 });
      cursor = page.cursor;
      if (page.keys.length) await this.client.del(page.keys);
    } while (cursor !== 0);
  }
  async close(): Promise<void> { if (this.client.isOpen) await this.client.quit(); }
}

export function createRateLimiter(): RateLimiter {
  const redisUrl = process.env.REDIS_URL?.trim();
  return redisUrl ? new RedisTokenBucketRateLimiter(redisUrl) : new TokenBucketRateLimiter();
}
