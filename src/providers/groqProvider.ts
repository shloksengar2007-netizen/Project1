import OpenAI from "openai";
import { GatewayError } from "../errors.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "../schemas.js";
import type { Provider, StreamChunk } from "./base.js";
import { buildOpenAIParams, mapOpenAICompletion, translateOpenAIError } from "./openaiProvider.js";

export class GroqProvider implements Provider {
  readonly name = "groq";
  private readonly client: OpenAI;

  constructor(options?: { apiKey?: string | null; baseUrl?: string | null; timeoutSeconds?: number }) {
    if (!options?.apiKey) {
      throw new GatewayError("The gateway has no Groq API key configured. Set GROQ_API_KEY on the server.", {
        statusCode: 500, errorType: "server_error", code: "missing_api_key", retryable: false,
      });
    }
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseUrl ?? "https://api.groq.com/openai/v1",
      timeout: (options.timeoutSeconds ?? 60) * 1000,
      maxRetries: 0,
    });
  }

  async chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    try {
      const raw = await this.client.chat.completions.create(buildOpenAIParams(request) as any);
      return mapOpenAICompletion(raw);
    } catch (err) {
      const translated = translateOpenAIError(err);
      if (translated) throw translated;
      throw err;
    }
  }

  async chatCompletionStream(request: ChatCompletionRequest): Promise<AsyncIterable<StreamChunk>> {
    let stream: any;
    try {
      stream = await this.client.chat.completions.create({
        ...buildOpenAIParams(request), stream: true,
      } as any);
    } catch (err) {
      const translated = translateOpenAIError(err);
      if (translated) throw translated;
      throw err;
    }
    async function* chunks(): AsyncIterable<StreamChunk> {
      try {
        for await (const chunk of stream) yield chunk as StreamChunk;
      } catch (err) {
        const translated = translateOpenAIError(err);
        if (translated) throw translated;
        throw err;
      }
    }
    return chunks();
  }
}
