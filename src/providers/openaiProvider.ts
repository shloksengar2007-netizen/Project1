import OpenAI from "openai";
import { GatewayError } from "../errors.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../schemas.js";
import type { Provider, StreamChunk } from "./base.js";

export interface OpenAIClientLike {
  chat: {
    completions: {
      create(params: Record<string, unknown>): Promise<any>;
    };
  };
}

export function buildOpenAIParams(
  request: ChatCompletionRequest,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    model: request.model,
    messages: request.messages.map((m) => {
      const copy: Record<string, unknown> = { ...m };
      if (copy.content === undefined || copy.content === null) {
        delete copy.content;
      }
      return copy;
    }),
  };

  for (const field of ["temperature", "max_tokens", "top_p", "stop"] as const) {
    const value = request[field];
    if (value !== undefined && value !== null) {
      params[field] = value;
    }
  }
  return params;
}

export function mapOpenAICompletion(raw: any): ChatCompletionResponse {
  const choices = (raw.choices ?? []).map((c: any) => ({
    index: c.index ?? 0,
    message: {
      role: c.message?.role ?? "assistant",
      content: c.message?.content ?? null,
    },
    finish_reason: c.finish_reason ?? null,
  }));

  const response: ChatCompletionResponse = {
    id: raw.id,
    object: "chat.completion",
    created: raw.created,
    model: raw.model,
    choices,
  };

  if (raw.usage != null) {
    response.usage = {
      prompt_tokens: raw.usage.prompt_tokens ?? 0,
      completion_tokens: raw.usage.completion_tokens ?? 0,
      total_tokens: raw.usage.total_tokens ?? 0,
    };
  }

  return response;
}

export function translateOpenAIError(err: unknown): GatewayError | null {
  if (err instanceof GatewayError) return err;

  if (err instanceof Error && err.name === "AbortError") {
    return new GatewayError("The upstream provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }

  if (!(err instanceof OpenAI.APIError)) {
    return null;
  }

  console.warn("OpenAI provider error:", err.constructor?.name ?? err.name);

  if (
    err instanceof OpenAI.AuthenticationError ||
    err instanceof OpenAI.PermissionDeniedError
  ) {
    return new GatewayError(
      "Authentication with the upstream provider failed. Check the gateway's API key.",
      {
        statusCode: 502,
        errorType: "api_error",
        code: "provider_authentication_error",
        retryable: false,
      },
    );
  }
  if (err instanceof OpenAI.RateLimitError) {
    return new GatewayError(
      "The upstream provider rate limit was reached. Please retry later.",
      {
        statusCode: 429,
        errorType: "rate_limit_error",
        code: "provider_rate_limit",
        retryable: true,
      },
    );
  }
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new GatewayError("The upstream provider timed out.", {
      statusCode: 504,
      errorType: "api_error",
      code: "provider_timeout",
      retryable: true,
    });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new GatewayError("Could not connect to the upstream provider.", {
      statusCode: 502,
      errorType: "api_error",
      code: "provider_connection_error",
      retryable: true,
    });
  }
  if (err instanceof OpenAI.BadRequestError) {
    return new GatewayError(
      `The upstream provider rejected the request: ${err.message || "bad request"}`,
      {
        statusCode: 400,
        errorType: "invalid_request_error",
        code: "provider_bad_request",
        retryable: false,
      },
    );
  }
  if (err instanceof OpenAI.NotFoundError) {
    return new GatewayError(
      "The model is not available from the upstream provider.",
      {
        statusCode: 404,
        errorType: "invalid_request_error",
        code: "model_not_found",
        retryable: false,
      },
    );
  }
  return new GatewayError("The upstream provider returned an error.", {
    statusCode: 502,
    errorType: "api_error",
    code: "provider_api_error",
    retryable: true,
  });
}

export class OpenAIProvider implements Provider {
  readonly name = "openai";
  private readonly client: OpenAIClientLike;

  constructor(options?: {
    apiKey?: string | null;
    baseUrl?: string | null;
    timeoutSeconds?: number;
    client?: OpenAIClientLike;
  }) {
    this.client =
      options?.client ??
      (new OpenAI({
        apiKey: options?.apiKey ?? undefined,
        baseURL: options?.baseUrl ?? undefined,
        timeout: (options?.timeoutSeconds ?? 60) * 1000,
        maxRetries: 0,
      }) as unknown as OpenAIClientLike);
  }

  async chatCompletion(
    request: ChatCompletionRequest,
  ): Promise<ChatCompletionResponse> {
    try {
      const raw = await this.client.chat.completions.create(
        buildOpenAIParams(request),
      );
      return mapOpenAICompletion(raw);
    } catch (err) {
      const translated = translateOpenAIError(err);
      if (translated === null) throw err;
      throw translated;
    }
  }

  async chatCompletionStream(
    request: ChatCompletionRequest,
  ): Promise<AsyncIterable<StreamChunk>> {
    let stream: AsyncIterable<any>;
    try {
      stream = await this.client.chat.completions.create({
        ...buildOpenAIParams(request),
        stream: true,
      });
    } catch (err) {
      const translated = translateOpenAIError(err);
      if (translated === null) throw err;
      throw translated;
    }

    async function* chunks(): AsyncIterable<StreamChunk> {
      try {
        for await (const chunk of stream) {
          yield chunk as StreamChunk;
        }
      } catch (err) {
        const translated = translateOpenAIError(err);
        if (translated === null) throw err;
        throw translated;
      }
    }

    return chunks();
  }
}
