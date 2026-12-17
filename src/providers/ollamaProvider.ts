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

export function buildOllamaPayload(
  request: ChatCompletionRequest,
  stream: boolean,
): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (request.temperature !== undefined && request.temperature !== null) {
    options.temperature = request.temperature;
  }
  if (request.max_tokens !== undefined && request.max_tokens !== null) {
    options.num_predict = request.max_tokens;
  }
  if (request.top_p !== undefined && request.top_p !== null) {
    options.top_p = request.top_p;
  }
  if (request.stop !== undefined && request.stop !== null) {
    options.stop = Array.isArray(request.stop) ? request.stop : [request.stop];
  }

  const payload: Record<string, unknown> = {
    model: request.model,
    messages: request.messages.map((m) => ({
      role: m.role === "developer" ? "system" : m.role,
      content: extractText(m.content),
    })),
    stream,
  };

  if (Object.keys(options).length > 0) {
    payload.options = options;
  }

  return payload;
}

export function mapOllamaCompletion(
  raw: any,
  fallbackModel: string,
): ChatCompletionResponse {
  const promptTokens = raw.prompt_eval_count ?? 0;
  const completionTokens = raw.eval_count ?? 0;
  const response: ChatCompletionResponse = {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: raw.model || fallbackModel,
    choices: [
      {
        index: 0,
        message: {
          role: raw.message?.role || "assistant",
          content: raw.message?.content ?? null,
        },
        finish_reason: raw.done_reason || "stop",
      },
    ],
  };

  if (raw.prompt_eval_count !== undefined || raw.eval_count !== undefined) {
    response.usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };
  }

  return response;
}

function mapHttpStatusError(status: number, bodyText: string): GatewayError {
  if (status === 404) {
    return new GatewayError(
      "The model is not available from the upstream Ollama provider.",
      {
        statusCode: 404,
        errorType: "invalid_request_error",
        code: "model_not_found",
        retryable: false,
      },
    );
  }
  if (status === 400) {
    return new GatewayError(
      `The upstream Ollama provider rejected the request: ${bodyText || "bad request"}`,
      {
        statusCode: 400,
        errorType: "invalid_request_error",
        code: "provider_bad_request",
        retryable: false,
      },
    );
  }
  if (status === 408 || status === 504) {
    return new GatewayError("The upstream Ollama provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }
  return new GatewayError("The upstream Ollama provider returned an error.", {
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
    return new GatewayError("The upstream Ollama provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }
  return new GatewayError("Could not connect to the upstream Ollama provider.", {
    statusCode: 502,
    errorType: "api_error",
    code: "provider_connection_error",
    retryable: true,
  });
}

export class OllamaProvider implements Provider {
  readonly name = "ollama";
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options?: {
    baseUrl?: string;
    timeoutSeconds?: number;
    fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = (options?.baseUrl ?? "http://localhost:11434").replace(
      /\/+$/,
      "",
    );
    this.timeoutMs = (options?.timeoutSeconds ?? 60) * 1000;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  private async requestChat(
    request: ChatCompletionRequest,
    stream: boolean,
  ): Promise<globalThis.Response> {
    let res: globalThis.Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildOllamaPayload(request, stream)),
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
    const res = await this.requestChat(request, false);
    const raw = await res.json();
    return mapOllamaCompletion(raw, request.model || "llama3");
  }

  async chatCompletionStream(
    request: ChatCompletionRequest,
  ): Promise<AsyncIterable<StreamChunk>> {
    const res = await this.requestChat(request, true);
    if (!res.body) {
      throw new GatewayError("Empty response stream from Ollama.", {
        statusCode: 502,
        errorType: "api_error",
        code: "provider_api_error",
      });
    }

    const body = res.body;
    const model = request.model || "llama3";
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
            if (!trimmed) continue;

            let event: any;
            try {
              event = JSON.parse(trimmed);
            } catch {
              continue;
            }

            if (event.message?.content) {
              yield {
                id: chunkId,
                object: "chat.completion.chunk",
                created,
                model: event.model || model,
                choices: [
                  {
                    index: 0,
                    delta: { content: event.message.content },
                    finish_reason: null,
                  },
                ],
              };
            }
            if (event.done) {
              yield {
                id: chunkId,
                object: "chat.completion.chunk",
                created,
                model: event.model || model,
                choices: [
                  {
                    index: 0,
                    delta: {},
                    finish_reason: event.done_reason || "stop",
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
