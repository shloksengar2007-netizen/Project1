import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ResponseCache } from "../src/cache/responseCache.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../src/schemas.js";

const request: ChatCompletionRequest = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "What is the capital of France?" }],
  temperature: 0,
  stream: false,
};

const response: ChatCompletionResponse = {
  id: "cache-test",
  object: "chat.completion",
  created: 1,
  model: "gpt-4o-mini",
  choices: [{ index: 0, message: { role: "assistant", content: "Paris" }, finish_reason: "stop" }],
};

describe("tenant-isolated response cache", () => {
  it("does not return one team's cached response to another team", () => {
    const cache = new ResponseCache({ enabled: true, semanticThreshold: 0.85 });
    cache.store(request, response, 0.01, "team-a");
    assert.equal(cache.lookup(request, false, "team-a").hitType, "HIT");
    assert.equal(cache.lookup(request, false, "team-b").hitType, "MISS");
  });

  it("keeps anonymous requests in a separate namespace", () => {
    const cache = new ResponseCache({ enabled: true });
    cache.store(request, response, 0.01, "team-a");
    assert.equal(cache.lookup(request).hitType, "MISS");
  });
});
