import assert from "node:assert/strict";
import test from "node:test";
import { CircuitBreaker } from "../src/circuitBreaker.js";
import { GatewayError } from "../src/errors.js";
import { ModelRouter } from "../src/modelRouter.js";

test("missing provider credentials do not trip the circuit breaker", async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 1 });
  const router = new ModelRouter({
    routes: { "test-model": "openai" },
    fallbackProviders: [],
    circuitBreaker: breaker,
    providerFactories: {
      openai: () => ({
        name: "openai",
        chatCompletion: async () => {
          throw new GatewayError("Missing API key", {
            statusCode: 500,
            code: "missing_api_key",
            retryable: false,
          });
        },
        chatCompletionStream: async () => {
          throw new Error("not used");
        },
      }),
    },
  });

  await assert.rejects(
    router.executeChatCompletion({
      model: "test-model",
      messages: [{ role: "user", content: "hello" }],
    } as any),
    (error: unknown) =>
      error instanceof GatewayError && error.code === "missing_api_key",
  );

  assert.equal(breaker.getSnapshot("openai").failureCount, 0);
  assert.equal(breaker.getSnapshot("openai").state, "closed");
});
