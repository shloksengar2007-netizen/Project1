import { z } from "zod";
import { GatewayError } from "./errors.js";

export const ChatMessageSchema = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    content: z
      .union([z.string(), z.array(z.record(z.unknown())), z.null()])
      .optional()
      .default(null),
  })
  .passthrough();

export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatCompletionRequestSchema = z
  .object({
    model: z.string().nullable().optional(),
    messages: z.array(ChatMessageSchema).min(1),
    temperature: z.number().min(0).max(2).nullable().optional(),
    max_tokens: z.number().int().min(1).nullable().optional(),
    top_p: z.number().min(0).max(1).nullable().optional(),
    stop: z.union([z.string(), z.array(z.string())]).nullable().optional(),
    stream: z.boolean().optional().default(false),
  })
  .strip();

export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

export interface ResponseMessage {
  role: string;
  content: string | null;
}

export interface Choice {
  index: number;
  message: ResponseMessage;
  finish_reason: string | null;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Choice[];
  usage?: Usage;
}

export function parseChatCompletionRequest(body: unknown): ChatCompletionRequest {
  const result = ChatCompletionRequestSchema.safeParse(body);
  if (!result.success) {
    const first = result.error.issues[0];
    const param = first?.path.length ? first.path.join(".") : null;
    const detail = first?.message ?? "Invalid request body.";
    const message =
      `Invalid request: ${detail}` + (param ? ` (at '${param}')` : "");
    throw new GatewayError(message, {
      statusCode: 400,
      errorType: "invalid_request_error",
      code: "invalid_request_body",
      param,
      retryable: false,
    });
  }
  return result.data;
}
