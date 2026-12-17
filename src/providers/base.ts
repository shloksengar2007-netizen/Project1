import type { ChatCompletionRequest, ChatCompletionResponse } from "../schemas.js";

export type StreamChunk = Record<string, unknown>;

export interface Provider {
  readonly name: string;
  chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse>;
  chatCompletionStream(
    request: ChatCompletionRequest,
  ): Promise<AsyncIterable<StreamChunk>>;
}
