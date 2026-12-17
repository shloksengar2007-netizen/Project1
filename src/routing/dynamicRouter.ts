import type { ChatCompletionRequest, ChatMessage } from "../schemas.js";

export type RoutingTier = "cheap" | "smart" | "explicit";

export interface DynamicRoutingDecision {
  model: string;
  tier: RoutingTier;
  reason: string;
}

const COMPLEX_HINTS =
  /\b(architect|architecture|debug|refactor|prove|theorem|step[- ]by[- ]step|analyze|benchmark|sql|algorithm|typescript|python|kubernetes)\b|```/i;

function totalPromptChars(messages: ChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (typeof m.content === "string") {
      total += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (typeof p.text === "string") total += p.text.length;
      }
    }
  }
  return total;
}

export function resolveDynamicModel(
  request: ChatCompletionRequest,
  options?: {
    tierHeader?: string;
    cheapModel?: string;
    smartModel?: string;
    charThreshold?: number;
  },
): DynamicRoutingDecision {
  const requested = (request.model ?? "").trim();
  const cheapModel =
    options?.cheapModel ||
    process.env.DYNAMIC_CHEAP_MODEL?.trim() ||
    "gpt-4o-mini";
  const smartModel =
    options?.smartModel ||
    process.env.DYNAMIC_SMART_MODEL?.trim() ||
    "gpt-4o";
  const charThreshold =
    options?.charThreshold ??
    (Number(process.env.DYNAMIC_ROUTING_CHAR_THRESHOLD) || 600);

  const headerTier = options?.tierHeader?.trim().toLowerCase();
  if (headerTier === "cheap" || requested === "cheap") {
    return {
      model: cheapModel,
      tier: "cheap",
      reason: "explicit_cheap_tier",
    };
  }
  if (headerTier === "smart" || requested === "smart") {
    return {
      model: smartModel,
      tier: "smart",
      reason: "explicit_smart_tier",
    };
  }

  if (requested && requested !== "auto") {
    return {
      model: requested,
      tier: "explicit",
      reason: "explicit_model",
    };
  }

  if (requested === "auto") {
    const chars = totalPromptChars(request.messages);
    const hasComplexHint = request.messages.some(
      (m) => typeof m.content === "string" && COMPLEX_HINTS.test(m.content),
    );
    if (chars >= charThreshold || hasComplexHint || request.messages.length >= 6) {
      return {
        model: smartModel,
        tier: "smart",
        reason: hasComplexHint ? "complex_prompt_detected" : "prompt_length_threshold",
      };
    }
    return {
      model: cheapModel,
      tier: "cheap",
      reason: "short_simple_prompt",
    };
  }

  return {
    model: requested,
    tier: "explicit",
    reason: "default_model",
  };
}
