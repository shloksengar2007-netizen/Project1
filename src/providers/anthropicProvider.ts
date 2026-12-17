import crypto from "node:crypto";
import { GatewayError } from "../errors.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
} from "../schemas.js";
import type { Provider, StreamChunk } from "./base.js";

function extractText(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("");
}

function mapStopReason(stopReason: string | null | undefined): string | null {
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    default:
      return stopReason ?? null;
  }
}

export function buildAnthropicPayload(
  request: ChatCompletionRequest,
  stream: boolean,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: string }> = [];

  for (const msg of request.messages) {
    const text = extractText(msg.content);
    if (msg.role === "system" || msg.role === "developer") {
      if (text) systemParts.push(text);
    } else if (msg.role === "assistant") {
      messages.push({ role: "assistant", content: text });
    } else {
      messages.push({ role: "user", content: text });
    }
  }

  const payload: Record<string, unknown> = {
    model: request.model,
    messages,
    max_tokens: request.max_tokens ?? 1024,
    stream,
  };

  if (systemParts.length > 0) {
    payload.system = systemParts.join("\n\n");
  }
  if (request.temperature !== undefined && request.temperature !== null) {
    payload.temperature = Math.min(1, Math.max(0, request.temperature));
  }
  if (request.top_p !== undefined && request.top_p !== null) {
    payload.top_p = request.top_p;
  }
  if (request.stop !== undefined && request.stop !== null) {
    payload.stop_sequences = Array.isArray(request.stop)
      ? request.stop
      : [request.stop];
  }

  return payload;
}

export function mapAnthropicCompletion(
  raw: any,
  fallbackModel: string,
): ChatCompletionResponse {
  const contentBlocks = Array.isArray(raw.content) ? raw.content : [];
  const text = contentBlocks
    .filter((b: any) => b?.type === "text" && typeof b.text === "string")
    .map((b: any) => b.text)
    .join("");

  const inputTokens = raw.usage?.input_tokens ?? 0;
  const outputTokens = raw.usage?.output_tokens ?? 0;

  return {
    id: raw.id || `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: raw.model || fallbackModel,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: mapStopReason(raw.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

function mapHttpStatusError(status: number, bodyText: string): GatewayError {
  if (status === 401 || status === 403) {
    return new GatewayError(
      "Authentication with the upstream Anthropic provider failed. Check the gateway's API key.",
      {
        statusCode: 502,
        errorType: "api_error",
        code: "provider_authentication_error",
        retryable: false,
      },
    );
  }
  if (status === 429) {
    return new GatewayError(
      "The upstream Anthropic provider rate limit was reached. Please retry later.",
      {
        statusCode: 429,
        errorType: "rate_limit_error",
        code: "provider_rate_limit",
        retryable: true,
      },
    );
  }
  if (status === 408 || status === 504) {
    return new GatewayError("The upstream Anthropic provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }
  if (status === 400) {
    return new GatewayError(
      `The upstream Anthropic provider rejected the request: ${bodyText || "bad request"}`,
      {
        statusCode: 400,
        errorType: "invalid_request_error",
        code: "provider_bad_request",
        retryable: false,
      },
    );
  }
  if (status === 404) {
    return new GatewayError(
      "The model is not available from the upstream Anthropic provider.",
      {
        statusCode: 404,
        errorType: "invalid_request_error",
        code: "model_not_found",
        retryable: false,
      },
    );
  }
  return new GatewayError("The upstream Anthropic provider returned an error.", {
    statusCode: 502,
    errorType: "api_error",
    code: "provider_api_error",
    retryable: true,
  });
}

function mapFetchError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  if (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  ) {
    return new GatewayError("The upstream Anthropic provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }
  return new GatewayError("Could not connect to the upstream Anthropic provider.", {
    statusCode: 502,
    errorType: "api_error",
    code: "provider_connection_error",
    retryable: true,
  });
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    apiKey: string;
    baseUrl?: string;
    timeoutSeconds?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.timeoutMs = (options.timeoutSeconds ?? 60) * 1000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestMessages(
    request: ChatCompletionRequest,
    stream: boolean,
  ): Promise<globalThis.Response> {
    let res: globalThis.Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(buildAnthropicPayload(request, stream)),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw mapFetchError(err);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw mapHttpStatusError(res.status, text);
    }
    return res;
  }

  async chatCompletion(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    const res = await this.requestMessages(request, false);
    const raw = await res.json();
    return mapAnthropicCompletion(raw, request.model || "claude-3-5-haiku-latest");
  }

  async chatCompletionStream(
    request: ChatCompletionRequest,
  ): Promise<AsyncIterable<StreamChunk>> {
    const res = await this.requestMessages(request, true);
    if (!res.body) {
      throw new GatewayError("Empty response stream from Anthropic.", {
        statusCode: 502,
        errorType: "api_error",
        code: "provider_api_error",
      });
    }

    const body = res.body;
    const model = request.model || "claude-3-5-haiku-latest";
    const chunkId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
    const created = Math.floor(Date.now() / 1000);

    async function* chunks(): AsyncIterable<StreamChunk> {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;

            let event: any;
            try {
              event = JSON.parse(dataStr);
            } catch {
              continue;
            }

            if (
              event.type === "content_block_delta" &&
              event.delta?.type === "text_delta"
            ) {
              yield {
                id: chunkId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: { content: event.delta.text },
                    finish_reason: null,
                  },
                ],
              };
            } else if (event.type === "message_delta" && event.delta?.stop_reason) {
              yield {
                id: chunkId,
                object: "chat.completion.chunk",
                created,
                model,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: mapStopReason(event.delta.stop_reason),
                  },
                ],
              };
            }
          }
        }
      } catch (err) {
        throw mapFetchError(err);
      } finally {
        reader.releaseLock();
      }
    }

    return chunks();
  }
}
