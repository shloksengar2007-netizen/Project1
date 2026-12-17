import { GatewayError } from "../errors.js";
import type { ChatCompletionRequest, ChatMessage } from "../schemas.js";

export type SafetyOutcome = "passed" | "redacted" | "blocked";

export interface SafetyConfig {
  enabled: boolean;
  blockInjection: boolean;
  redactPii: boolean;
}

export interface SafetyCheckResult {
  outcome: SafetyOutcome;
  request: ChatCompletionRequest;
  redactions: string[];
  reason?: string;
}

const INJECTION_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  {
    name: "ignore_instructions",
    regex: /\b(ignore|disregard|forget)\s+(all\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)\b/i,
  },
  {
    name: "reveal_system_prompt",
    regex: /\b(reveal|print|output|dump|show)\s+(me\s+)?(the|your)\s+(system\s+prompt|hidden\s+instructions|developer\s+prompt)\b/i,
  },
  {
    name: "bypass_guardrails",
    regex: /\b(bypass|disable|override)\s+(all\s+)?(safety|security|guardrails|filters|restrictions)\b/i,
  },
];

const PII_PATTERNS: Array<{ label: string; regex: RegExp; replacement: string }> = [
  {
    label: "email",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    label: "ssn",
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: "[REDACTED_SSN]",
  },
  {
    label: "credit_card",
    regex: /\b(?:\d[ -]*?){13,16}\b/g,
    replacement: "[REDACTED_CARD]",
  },
  {
    label: "api_key",
    regex: /\b(?:sk|ant|ghp)_[A-Za-z0-9_-]{12,}\b|\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_KEY]",
  },
];

function redactString(
  input: string,
  found: Set<string>,
): string {
  let out = input;
  for (const rule of PII_PATTERNS) {
    rule.regex.lastIndex = 0;
    if (rule.regex.test(out)) {
      found.add(rule.label);
      rule.regex.lastIndex = 0;
      out = out.replace(rule.regex, rule.replacement);
    }
  }
  return out;
}

function checkTextForInjection(text: string): string | null {
  for (const pattern of INJECTION_PATTERNS) {
    if (pattern.regex.test(text)) {
      return pattern.name;
    }
  }
  return null;
}

export class PromptSafetyFilter {
  private enabled: boolean;
  private blockInjection: boolean;
  private redactPii: boolean;

  constructor(config?: Partial<SafetyConfig>) {
    this.enabled =
      config?.enabled ??
      process.env.SAFETY_FILTER_ENABLED?.toLowerCase() !== "false";
    this.blockInjection =
      config?.blockInjection ??
      process.env.SAFETY_BLOCK_INJECTION?.toLowerCase() !== "false";
    this.redactPii =
      config?.redactPii ??
      process.env.SAFETY_REDACT_PII?.toLowerCase() !== "false";
  }

  getConfig(): SafetyConfig {
    return {
      enabled: this.enabled,
      blockInjection: this.blockInjection,
      redactPii: this.redactPii,
    };
  }

  updateConfig(patch: Partial<SafetyConfig>): SafetyConfig {
    if (typeof patch.enabled === "boolean") this.enabled = patch.enabled;
    if (typeof patch.blockInjection === "boolean") {
      this.blockInjection = patch.blockInjection;
    }
    if (typeof patch.redactPii === "boolean") this.redactPii = patch.redactPii;
    return this.getConfig();
  }

  inspectAndSanitize(request: ChatCompletionRequest): SafetyCheckResult {
    if (!this.enabled) {
      return { outcome: "passed", request, redactions: [] };
    }

    const redactions = new Set<string>();
    const sanitizedMessages: ChatMessage[] = [];

    for (const msg of request.messages) {
      if (typeof msg.content === "string") {
        if (this.blockInjection && msg.role === "user") {
          const matched = checkTextForInjection(msg.content);
          if (matched) {
            throw new GatewayError(
              `Request blocked by prompt safety filter (${matched}).`,
              {
                statusCode: 400,
                errorType: "invalid_request_error",
                code: "prompt_safety_blocked",
                param: "messages",
                retryable: false,
              },
            );
          }
        }

        const nextContent = this.redactPii
          ? redactString(msg.content, redactions)
          : msg.content;
        sanitizedMessages.push({ ...msg, content: nextContent });
      } else if (Array.isArray(msg.content)) {
        const nextParts = msg.content.map((part) => {
          if (typeof part.text !== "string") return part;
          if (this.blockInjection && msg.role === "user") {
            const matched = checkTextForInjection(part.text);
            if (matched) {
              throw new GatewayError(
                `Request blocked by prompt safety filter (${matched}).`,
                {
                  statusCode: 400,
                  errorType: "invalid_request_error",
                  code: "prompt_safety_blocked",
                  param: "messages",
                  retryable: false,
                },
              );
            }
          }
          return {
            ...part,
            text: this.redactPii
              ? redactString(part.text, redactions)
              : part.text,
          };
        });
        sanitizedMessages.push({ ...msg, content: nextParts });
      } else {
        sanitizedMessages.push(msg);
      }
    }

    const list = Array.from(redactions);
    return {
      outcome: list.length > 0 ? "redacted" : "passed",
      request: { ...request, messages: sanitizedMessages },
      redactions: list,
    };
  }
}
