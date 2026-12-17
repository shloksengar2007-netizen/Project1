import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GatewayError } from "../src/errors.js";
import { TokenBucketRateLimiter } from "../src/limits/rateLimiter.js";
import type { TeamConfig } from "../src/auth/apiKeys.js";

const team: TeamConfig = {
  id: "phase5-test", name: "Phase 5", apiKeyHash: "unused",
  monthlyBudgetUsd: 10, rpmLimit: 2, dailyTokenLimit: 1000, enabled: true,
};

describe("Phase 5 production contracts", () => {
  it("keeps the public error envelope stable and machine-readable", () => {
    const body = new GatewayError("Too many requests", {
      statusCode: 429, errorType: "rate_limit_error", code: "rate_limit_exceeded",
    }).toBody();
    assert.deepEqual(Object.keys(body.error).sort(), ["code", "message", "param", "type"]);
    assert.equal(body.error.code, "rate_limit_exceeded");
    assert.equal(body.error.param, null);
  });

  it("enforces a token bucket and exposes a retry delay", () => {
    let now = 1_000;
    const limiter = new TokenBucketRateLimiter({ now: () => now });
    assert.equal(limiter.consume(team).remaining, 1);
    assert.equal(limiter.consume(team).remaining, 0);
    assert.throws(() => limiter.consume(team), (error: unknown) =>
      error instanceof GatewayError && error.code === "rate_limit_exceeded" &&
      error.headers["Retry-After"] !== undefined);
    now += 30_000;
    assert.equal(limiter.consume(team).allowed, true);
  });
});
