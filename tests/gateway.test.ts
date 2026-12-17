import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, it } from "node:test";
import OpenAI from "openai";
import { hashApiKey, TeamAuthService, type TeamConfig } from "../src/auth/apiKeys.js";
import { createApp, type CreateAppOptions } from "../src/app.js";
import { CircuitBreaker } from "../src/circuitBreaker.js";
import { GatewayError } from "../src/errors.js";
import { BudgetTracker } from "../src/limits/budget.js";
import { TokenBucketRateLimiter } from "../src/limits/rateLimiter.js";
import { ModelRouter, resetModelRouterCache } from "../src/modelRouter.js";
import {
  AnthropicProvider,
  OllamaProvider,
  OpenAIProvider,
  buildOpenAIParams,
  mapOpenAICompletion,
  type Provider,
} from "../src/providers/index.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../src/schemas.js";

const FAKE_KEY = "sk-test-SECRET-1234567890";
const BODY = {
  model: "gpt-4o-mini",
  messages: [{ role: "user", content: "Hello, gateway!" }],
};

function makeOpenAIRawCompletion(
  content = "Hello from the mock!",
  model = "gpt-4o-mini-2024-07-18",
) {
  return {
    id: "chatcmpl-mock123",
    object: "chat.completion",
    created: 1700000000,
    model,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { role: "assistant", content },
      },
    ],
    usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 },
  };
}

function makeOpenAIChunk(text: string | null, finish: string | null = null) {
  return {
    id: "chatcmpl-mock123",
    object: "chat.completion.chunk",
    created: 1700000000,
    model: "gpt-4o-mini",
    choices: [
      {
        index: 0,
        delta: text === null ? {} : { content: text },
        finish_reason: finish,
      },
    ],
  };
}

function fakeOpenAIClient(options: {
  response?: any;
  error?: unknown;
  streamChunks?: any[];
} = {}) {
  const calls: Record<string, unknown>[] = [];
  const client = {
    calls,
    chat: {
      completions: {
        async create(params: Record<string, unknown>) {
          calls.push(params);
          if (options.error !== undefined) {
            throw options.error;
          }
          if (options.streamChunks !== undefined) {
            const chunks = options.streamChunks;
            return (async function* () {
              for (const chunk of chunks) {
                yield chunk;
              }
            })();
          }
          return options.response ?? makeOpenAIRawCompletion();
        },
      },
    },
  };
  return client;
}

async function withServer(
  router: ModelRouter,
  fn: (baseUrl: string) => Promise<void>,
  appOptions: Omit<CreateAppOptions, "getRouter"> = { requireAuth: false },
): Promise<void> {
  const app = createApp({ getRouter: () => router, ...appOptions });
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function makeSingleOpenAIRouter(clientMock: ReturnType<typeof fakeOpenAIClient>) {
  const provider = new OpenAIProvider({ client: clientMock });
  return new ModelRouter({
    providerFactories: { openai: () => provider },
    fallbackProviders: [],
    maxRetries: 0,
  });
}

describe("LLM Gateway", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetModelRouterCache();
    process.env.DEFAULT_MODEL = "gpt-4o-mini";
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.PRIMARY_PROVIDER;
    delete process.env.FALLBACK_PROVIDERS;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    resetModelRouterCache();
  });

  it("returns health check ok", async () => {
    const router = makeSingleOpenAIRouter(fakeOpenAIClient());
    await withServer(router, async (url) => {
      const res = await fetch(`${url}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: "ok" });
    });
  });

  it("handles valid chat completion and forwards optional params", async () => {
    const sdk = fakeOpenAIClient();
    await withServer(makeSingleOpenAIRouter(sdk), async (url) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...BODY, temperature: 0.2, max_tokens: 50 }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as ChatCompletionResponse;
      assert.equal(data.object, "chat.completion");
      assert.deepEqual(data.choices[0].message, {
        role: "assistant",
        content: "Hello from the mock!",
      });
      assert.equal(data.choices[0].finish_reason, "stop");
      assert.deepEqual(data.usage, {
        prompt_tokens: 9,
        completion_tokens: 5,
        total_tokens: 14,
      });

      assert.equal(sdk.calls.length, 1);
      assert.equal(sdk.calls[0].model, "gpt-4o-mini");
      assert.equal(sdk.calls[0].temperature, 0.2);
      assert.equal(sdk.calls[0].max_tokens, 50);
      assert.equal("stream" in sdk.calls[0], false);
    });
  });

  it("uses DEFAULT_MODEL when model is omitted", async () => {
    process.env.DEFAULT_MODEL = "gpt-4o";
    const sdk = fakeOpenAIClient();
    await withServer(makeSingleOpenAIRouter(sdk), async (url) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: BODY.messages }),
      });
      assert.equal(res.status, 200);
      assert.equal(sdk.calls[0].model, "gpt-4o");
    });
  });

  it("streams SSE chunks ending with [DONE]", async () => {
    const sdk = fakeOpenAIClient({
      streamChunks: [
        makeOpenAIChunk("Hel"),
        makeOpenAIChunk("lo"),
        makeOpenAIChunk(null, "stop"),
      ],
    });
    await withServer(makeSingleOpenAIRouter(sdk), async (url) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...BODY, stream: true }),
      });
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("content-type")?.startsWith("text/event-stream"));
      const text = await res.text();
      const lines = text.split("\n\n").filter(Boolean);
      assert.equal(lines.at(-1), "data: [DONE]");
      const payloads = lines
        .slice(0, -1)
        .map((l) => JSON.parse(l.slice("data: ".length)));
      const combined = payloads
        .map((p) => p.choices?.[0]?.delta?.content ?? "")
        .join("");
      assert.equal(combined, "Hello");
      assert.equal(sdk.calls[0].stream, true);
    });
  });

  it("validates request body and returns OpenAI-style 400 errors", async () => {
    const invalidBodies = [
      { model: "gpt-4o-mini" },
      { model: "gpt-4o-mini", messages: [] },
      { model: "gpt-4o-mini", messages: [{ role: "robot", content: "x" }] },
      { model: "gpt-4o-mini", messages: BODY.messages, temperature: 5 },
      { model: "gpt-4o-mini", messages: BODY.messages, max_tokens: 0 },
      { model: "gpt-4o-mini", messages: "hello" },
    ];

    const sdk = fakeOpenAIClient();
    await withServer(makeSingleOpenAIRouter(sdk), async (url) => {
      for (const body of invalidBodies) {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 400);
        const err = (await res.json()).error;
        assert.equal(err.type, "invalid_request_error");
        assert.equal(err.code, "invalid_request_body");
        assert.ok(err.message);
      }
      assert.equal(sdk.calls.length, 0);
    });
  });

  it("returns 400 for malformed JSON and 404 for unknown routes", async () => {
    await withServer(makeSingleOpenAIRouter(fakeOpenAIClient()), async (url) => {
      const badJson = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      });
      assert.equal(badJson.status, 400);
      assert.equal((await badJson.json()).error.type, "invalid_request_error");

      const unknown = await fetch(`${url}/nope`);
      assert.equal(unknown.status, 404);
      assert.equal((await unknown.json()).error.code, "not_found");
    });
  });

  it("returns 500 missing_api_key when OPENAI_API_KEY is missing or placeholder", async () => {
    const router = new ModelRouter({ fallbackProviders: [] });
    await withServer(router, async (url) => {
      const r1 = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(BODY),
      });
      assert.equal(r1.status, 500);
      assert.equal((await r1.json()).error.code, "missing_api_key");

      process.env.OPENAI_API_KEY = "your_openai_api_key";
      const r2 = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(BODY),
      });
      assert.equal(r2.status, 500);
      assert.equal((await r2.json()).error.code, "missing_api_key");
    });
  });

  it("reports 404 model_not_found for unsupported models even without API key", async () => {
    await withServer(new ModelRouter(), async (url) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "does-not-exist", messages: BODY.messages }),
      });
      assert.equal(res.status, 404);
      const err = (await res.json()).error;
      assert.equal(err.code, "model_not_found");
      assert.equal(err.param, "model");
    });
  });

  it("maps OpenAI SDK errors safely without leaking API keys or tracebacks", async () => {
    const dummyReq = new Request("https://api.openai.com/v1/chat/completions");
    const cases: Array<[unknown, number, string]> = [
      [
        new OpenAI.AuthenticationError(
          401,
          { message: `Incorrect key: ${FAKE_KEY}` },
          `Incorrect key: ${FAKE_KEY}`,
          new Headers(),
        ),
        502,
        "provider_authentication_error",
      ],
      [
        new OpenAI.PermissionDeniedError(403, {}, "denied", new Headers()),
        502,
        "provider_authentication_error",
      ],
      [
        new OpenAI.RateLimitError(429, {}, "slow down", new Headers()),
        429,
        "provider_rate_limit",
      ],
      [
        new OpenAI.InternalServerError(500, {}, "boom", new Headers()),
        502,
        "provider_api_error",
      ],
      [
        new OpenAI.APIConnectionTimeoutError({ message: "timeout" }),
        504,
        "provider_timeout",
      ],
      [
        new OpenAI.APIConnectionError({ message: "conn err", cause: dummyReq }),
        502,
        "provider_connection_error",
      ],
      [
        new OpenAI.BadRequestError(400, {}, "bad param", new Headers()),
        400,
        "provider_bad_request",
      ],
      [
        new OpenAI.NotFoundError(404, {}, "no model", new Headers()),
        404,
        "model_not_found",
      ],
    ];

    for (const [error, expectedStatus, expectedCode] of cases) {
      const router = makeSingleOpenAIRouter(fakeOpenAIClient({ error }));
      await withServer(router, async (url) => {
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(BODY),
        });
        assert.equal(res.status, expectedStatus);
        const rawText = await res.text();
        assert.ok(!rawText.includes(FAKE_KEY));
        const err = JSON.parse(rawText).error;
        assert.equal(err.code, expectedCode);
        assert.deepEqual(Object.keys(err).sort(), [
          "code",
          "message",
          "param",
          "type",
        ]);
      });
    }
  });

  it("maps completions and buildOpenAIParams accurately", () => {
    const out = mapOpenAICompletion(
      makeOpenAIRawCompletion("Hi there", "gpt-4o-2024-08-06"),
    );
    assert.equal(out.model, "gpt-4o-2024-08-06");
    assert.deepEqual(out.choices[0].message, {
      role: "assistant",
      content: "Hi there",
    });

    const rawNoUsage = makeOpenAIRawCompletion();
    (rawNoUsage as any).usage = undefined;
    assert.equal(mapOpenAICompletion(rawNoUsage).usage, undefined);

    const req: ChatCompletionRequest = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "x" }],
      temperature: 0.5,
      stream: false,
    };
    assert.deepEqual(buildOpenAIParams(req), {
      model: "gpt-4o",
      messages: [{ role: "user", content: "x" }],
      temperature: 0.5,
    });
  });

  it("supports Anthropic and Ollama adapters directly", async () => {
    const anthropicFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.system, "Be concise.");
      assert.deepEqual(body.messages, [{ role: "user", content: "Ping" }]);
      return new Response(
        JSON.stringify({
          id: "msg_123",
          model: "claude-3-5-haiku-latest",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Pong from Claude" }],
          usage: { input_tokens: 10, output_tokens: 4 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const anthropic = new AnthropicProvider({
      apiKey: "ant-test",
      fetchImpl: anthropicFetch,
    });
    const antRes = await anthropic.chatCompletion({
      model: "claude-3-5-haiku-latest",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Ping" },
      ],
      stream: false,
    });
    assert.equal(antRes.choices[0].message.content, "Pong from Claude");
    assert.equal(antRes.choices[0].finish_reason, "stop");
    assert.equal(antRes.usage?.total_tokens, 14);

    const ollamaFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          model: "llama3",
          message: { role: "assistant", content: "Pong from Ollama" },
          done_reason: "stop",
          prompt_eval_count: 6,
          eval_count: 3,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const ollama = new OllamaProvider({ fetchImpl: ollamaFetch });
    const olRes = await ollama.chatCompletion({
      model: "llama3",
      messages: [{ role: "user", content: "Ping" }],
      stream: false,
    });
    assert.equal(olRes.choices[0].message.content, "Pong from Ollama");
    assert.equal(olRes.usage?.total_tokens, 9);
  });

  it("retries transient failure and fails over when primary provider is killed", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const deadPrimary: Provider = {
      name: "openai",
      async chatCompletion() {
        primaryCalls += 1;
        throw new GatewayError("The upstream provider timed out.", {
          statusCode: 504,
          errorType: "api_error",
          code: "provider_timeout",
          retryable: true,
        });
      },
      async chatCompletionStream() {
        primaryCalls += 1;
        throw new GatewayError("Could not connect.", {
          statusCode: 502,
          errorType: "api_error",
          code: "provider_connection_error",
          retryable: true,
        });
      },
    };

    const healthyFallback: Provider = {
      name: "anthropic",
      async chatCompletion(req) {
        fallbackCalls += 1;
        return {
          id: "chatcmpl-fallback-1",
          object: "chat.completion",
          created: 1700000000,
          model: req.model || "claude-3-5-haiku-latest",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Handled by Anthropic fallback!" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
        };
      },
      async chatCompletionStream() {
        fallbackCalls += 1;
        return (async function* () {
          yield makeOpenAIChunk("Fallback stream!");
          yield makeOpenAIChunk(null, "stop");
        })();
      },
    };

    const router = new ModelRouter({
      providerFactories: {
        openai: () => deadPrimary,
        anthropic: () => healthyFallback,
      },
      primaryProvider: "openai",
      fallbackProviders: ["anthropic"],
      maxRetries: 1,
      retryDelayMs: 1,
    });

    await withServer(router, async (url) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(BODY),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-gateway-provider"), "anthropic");
      assert.equal(res.headers.get("x-gateway-failover"), "true");
      const data = (await res.json()) as ChatCompletionResponse;
      assert.equal(data.choices[0].message.content, "Handled by Anthropic fallback!");
      // 1 initial attempt + 1 retry on dead primary = 2 primary calls before failing over
      assert.equal(primaryCalls, 2);
      assert.equal(fallbackCalls, 1);

      // Streaming failover when primary connection is killed
      const streamRes = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...BODY, stream: true }),
      });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get("x-gateway-provider"), "anthropic");
      const streamText = await streamRes.text();
      assert.ok(streamText.includes("Fallback stream!"));
    });
  });

  it("opens circuit breaker after repeated failures and skips unhealthy provider until cooldown", async () => {
    let nowMs = 1_000_000;
    let primaryHealthy = false;
    let primaryAttempts = 0;

    const flakyPrimary: Provider = {
      name: "openai",
      async chatCompletion() {
        primaryAttempts += 1;
        if (!primaryHealthy) {
          throw new GatewayError("Connection refused", {
            statusCode: 502,
            errorType: "api_error",
            code: "provider_connection_error",
            retryable: true,
          });
        }
        return {
          id: "chatcmpl-recovered",
          object: "chat.completion",
          created: 1700000000,
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Primary recovered!" },
              finish_reason: "stop",
            },
          ],
        };
      },
      async chatCompletionStream() {
        throw new Error("unused");
      },
    };

    const ollamaFallback: Provider = {
      name: "ollama",
      async chatCompletion(req) {
        return {
          id: "chatcmpl-ollama",
          object: "chat.completion",
          created: 1700000000,
          model: req.model || "llama3",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Handled by Ollama!" },
              finish_reason: "stop",
            },
          ],
        };
      },
      async chatCompletionStream() {
        throw new Error("unused");
      },
    };

    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownSeconds: 30,
      now: () => nowMs,
    });

    const router = new ModelRouter({
      providerFactories: {
        openai: () => flakyPrimary,
        ollama: () => ollamaFallback,
      },
      primaryProvider: "openai",
      fallbackProviders: ["ollama"],
      maxRetries: 0,
      circuitBreaker: breaker,
    });

    // Request 1 & 2 fail on primary (reaching threshold=2) and succeed on fallback
    const r1 = await router.executeChatCompletion({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "1" }],
      stream: false,
    });
    assert.equal(r1.meta.provider, "ollama");
    assert.equal(primaryAttempts, 1);

    const r2 = await router.executeChatCompletion({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "2" }],
      stream: false,
    });
    assert.equal(r2.meta.provider, "ollama");
    assert.equal(primaryAttempts, 2);
    assert.equal(breaker.getSnapshot("openai").state, "open");

    // Request 3 must skip unhealthy primary completely!
    const r3 = await router.executeChatCompletion({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "3" }],
      stream: false,
    });
    assert.equal(r3.meta.provider, "ollama");
    assert.deepEqual(r3.meta.skippedProviders, ["openai"]);
    assert.equal(primaryAttempts, 2); // primary was NOT called

    // Advance clock past 30s cooldown and mark primary healthy -> half-open probe succeeds and closes circuit
    nowMs += 31_000;
    primaryHealthy = true;
    const r4 = await router.executeChatCompletion({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "4" }],
      stream: false,
    });
    assert.equal(r4.meta.provider, "openai");
    assert.equal(r4.response.choices[0].message.content, "Primary recovered!");
    assert.equal(breaker.getSnapshot("openai").state, "closed");
  });

  it("supports config/gateway.yaml model alias fallback chains and GET /v1/models", async () => {
    const router = new ModelRouter({
      yamlRoutes: {
        "fast-alias": [
          { provider: "openai", model: "gpt-4o-mini" },
          { provider: "ollama", model: "llama3.2" },
        ],
      },
      providerFactories: {
        openai: () => ({
          name: "openai",
          async chatCompletion() {
            throw new GatewayError("Simulated outage", {
              statusCode: 502,
              errorType: "api_error",
              code: "provider_connection_error",
              retryable: true,
            });
          },
          async chatCompletionStream() {
            throw new Error("unused");
          },
        }),
        ollama: () => ({
          name: "ollama",
          async chatCompletion(req) {
            return {
              id: "chatcmpl-alias-fallback",
              object: "chat.completion",
              created: 1700000000,
              model: req.model || "llama3.2",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: `Served by ${req.model}` },
                  finish_reason: "stop",
                },
              ],
            };
          },
          async chatCompletionStream() {
            throw new Error("unused");
          },
        }),
      },
      maxRetries: 0,
    });

    await withServer(router, async (url) => {
      const modelsRes = await fetch(`${url}/v1/models`);
      assert.equal(modelsRes.status, 200);
      const modelsJson = await modelsRes.json();
      assert.equal(modelsJson.object, "list");
      assert.ok(modelsJson.data.some((m: any) => m.id === "fast-alias"));

      const chatRes = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "fast-alias",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(chatRes.status, 200);
      assert.equal(chatRes.headers.get("x-gateway-provider"), "ollama");
      assert.equal(chatRes.headers.get("x-gateway-model"), "llama3.2");
      const data = (await chatRes.json()) as ChatCompletionResponse;
      assert.equal(data.choices[0].message.content, "Served by llama3.2");
    });
  });

  it("enforces per-team Bearer auth (401), token-bucket RPM rate limits (429), and budgets (429)", async () => {
    let nowMs = 1_700_000_000_000;
    const alphaKey = "gw-team-alpha-secret";
    const betaKey = "gw-team-beta-secret";
    process.env.ADMIN_API_KEY = "gw-admin-secret";

    const teams: TeamConfig[] = [
      {
        id: "team-alpha",
        name: "Alpha",
        apiKeyHash: hashApiKey(alphaKey),
        monthlyBudgetUsd: 1.0,
        rpmLimit: 2,
        dailyTokenLimit: 100_000,
        enabled: true,
      },
      {
        id: "team-beta",
        name: "Beta",
        apiKeyHash: hashApiKey(betaKey),
        monthlyBudgetUsd: 0.000001, // tiny budget to verify exhaustion
        rpmLimit: 10,
        dailyTokenLimit: 20,
        enabled: true,
      },
    ];

    const auth = new TeamAuthService(teams);
    const rateLimiter = new TokenBucketRateLimiter({ now: () => nowMs });
    const budgetTracker = new BudgetTracker({ now: () => new Date(nowMs) });
    const router = makeSingleOpenAIRouter(fakeOpenAIClient());

    await withServer(
      router,
      async (url) => {
        // 1. Missing or invalid key -> 401
        const missingRes = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(BODY),
        });
        assert.equal(missingRes.status, 401);
        assert.equal((await missingRes.json()).error.code, "invalid_api_key");

        const invalidRes = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer wrong-key",
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(invalidRes.status, 401);
        assert.equal((await invalidRes.json()).error.code, "invalid_api_key");

        // 2. Valid key -> 200 with rate-limit + cost headers (RPM = 2)
        const ok1 = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${alphaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(ok1.status, 200);
        assert.equal(ok1.headers.get("x-gateway-team"), "team-alpha");
        assert.equal(ok1.headers.get("x-ratelimit-limit"), "2");
        assert.equal(ok1.headers.get("x-ratelimit-remaining"), "1");

        const ok2 = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${alphaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(ok2.status, 200);
        assert.equal(ok2.headers.get("x-ratelimit-remaining"), "0");

        // 3. 3rd immediate request exceeds RPM=2 -> 429 rate_limit_exceeded + Retry-After
        const rateLimited = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${alphaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(rateLimited.status, 429);
        assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);
        const rlBody = await rateLimited.json();
        assert.equal(rlBody.error.code, "rate_limit_exceeded");
        assert.equal(rlBody.error.type, "rate_limit_error");

        // Advance time by 35s -> 1+ token refilled -> succeeds again
        nowMs += 35_000;
        const okAfterRefill = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${alphaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(okAfterRefill.status, 200);

        // 4. Budget exhaustion for team-beta (1st call uses 14 tokens & >$0.000001)
        const beta1 = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${betaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(beta1.status, 200);

        const betaExhausted = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${betaKey}`,
          },
          body: JSON.stringify(BODY),
        });
        assert.equal(betaExhausted.status, 429);
        const budgetErr = (await betaExhausted.json()).error;
        assert.equal(budgetErr.code, "budget_exhausted");
        assert.match(budgetErr.message, /budget exhausted/i);

        // 5. Protected /admin/teams endpoint
        const adminUnauth = await fetch(`${url}/admin/teams`);
        assert.equal(adminUnauth.status, 401);

        const adminOk = await fetch(`${url}/admin/teams`, {
          headers: { Authorization: "Bearer gw-admin-secret" },
        });
        assert.equal(adminOk.status, 200);
        const adminData = await adminOk.json();
        assert.equal(adminData.teams.length, 2);
        const betaSummary = adminData.teams.find((t: any) => t.id === "team-beta");
        assert.equal(betaSummary.remainingBudgetUsd, 0);
        assert.equal(betaSummary.dailyTokensUsed, 14);
      },
      {
        auth,
        rateLimiter,
        budgetTracker,
        cache: new (await import("../src/cache/responseCache.js")).ResponseCache({
          enabled: false,
        }),
        requireAuth: true,
      },
    );
  });
});
