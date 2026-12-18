import crypto from "node:crypto";
import type { ChatCompletionRequest, ChatCompletionResponse, ChatMessage } from "../schemas.js";

export type CacheHitType = "HIT" | "SEMANTIC_HIT" | "MISS" | "BYPASS";

export interface CacheLookupResult {
  hitType: CacheHitType;
  response?: ChatCompletionResponse;
  similarity?: number;
  estimatedSavedUsd?: number;
}

export interface CacheStats {
  enabled: boolean;
  entries: number;
  exactHits: number;
  semanticHits: number;
  misses: number;
  bypasses: number;
  hitRate: number;
  ttlSeconds: number;
  semanticThreshold: number;
}

interface CacheEntry {
  exactKey: string;
  tenantId: string;
  normalizedText: string;
  tokens: Set<string>;
  model: string;
  temperature: number;
  response: ChatCompletionResponse;
  costUsd: number;
  createdAtMs: number;
  expiresAtMs: number;
}

function messageText(msg: ChatMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join(" ");
}

function normalizePromptText(messages: ChatMessage[]): string {
  return messages
    .map((m) => `${m.role}:${messageText(m)}`)
    .join(" ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text: string): Set<string> {
  const words = text.split(" ").filter((w) => w.length > 0);
  const set = new Set<string>(words);
  for (let i = 0; i < words.length - 1; i++) {
    set.add(`${words[i]}_${words[i + 1]}`);
  }
  return set;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export class ResponseCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly nowFn: () => number;
  private enabled: boolean;
  private ttlMs: number;
  private maxEntries: number;
  private semanticThreshold: number;
  private exactHits = 0;
  private semanticHits = 0;
  private misses = 0;
  private bypasses = 0;

  constructor(options?: {
    enabled?: boolean;
    ttlSeconds?: number;
    maxEntries?: number;
    semanticThreshold?: number;
    now?: () => number;
  }) {
    this.enabled =
      options?.enabled ??
      process.env.CACHE_ENABLED?.toLowerCase() !== "false";
    const ttlSec =
      options?.ttlSeconds ??
      (Number(process.env.CACHE_TTL_SECONDS) || 300);
    this.ttlMs = Math.max(1, ttlSec) * 1000;
    this.maxEntries =
      options?.maxEntries ??
      (Number(process.env.CACHE_MAX_ENTRIES) || 500);
    const threshold =
      options?.semanticThreshold ??
      (Number(process.env.CACHE_SEMANTIC_THRESHOLD) || 0.85);
    this.semanticThreshold = Math.min(1, Math.max(0.5, threshold));
    this.nowFn = options?.now ?? (() => Date.now());
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  private buildExactKey(req: ChatCompletionRequest, tenantId: string): string {
    const payload = JSON.stringify({
      tenantId,
      model: req.model ?? "",
      messages: req.messages,
      temperature: req.temperature ?? null,
      top_p: req.top_p ?? null,
      max_tokens: req.max_tokens ?? null,
      stop: req.stop ?? null,
    });
    return crypto.createHash("sha256").update(payload).digest("hex");
  }

  private evictExpired(): void {
    const now = this.nowFn();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAtMs <= now) {
        this.entries.delete(key);
      }
    }
  }

  lookup(req: ChatCompletionRequest, bypass = false, tenantId = "anonymous"): CacheLookupResult {
    if (!this.enabled || req.stream || bypass) {
      this.bypasses += 1;
      return { hitType: "BYPASS" };
    }

    this.evictExpired();
    const exactKey = this.buildExactKey(req, tenantId);
    const exact = this.entries.get(exactKey);
    if (exact) {
      // Refresh LRU insertion order
      this.entries.delete(exactKey);
      this.entries.set(exactKey, exact);
      this.exactHits += 1;
      return {
        hitType: "HIT",
        response: structuredClone(exact.response),
        similarity: 1,
        estimatedSavedUsd: exact.costUsd,
      };
    }

    const temp = req.temperature ?? 0;
    if (temp <= 0.3) {
      const normalized = normalizePromptText(req.messages);
      const queryTokens = tokenize(normalized);
      let bestMatch: CacheEntry | null = null;
      let bestScore = 0;

      for (const entry of this.entries.values()) {
        if (entry.tenantId !== tenantId) continue;
        if (entry.model !== (req.model ?? "")) continue;
        if (entry.temperature > 0.3) continue;
        const score = jaccardSimilarity(queryTokens, entry.tokens);
        if (score >= this.semanticThreshold && score > bestScore) {
          bestScore = score;
          bestMatch = entry;
        }
      }

      if (bestMatch) {
        this.semanticHits += 1;
        return {
          hitType: "SEMANTIC_HIT",
          response: structuredClone(bestMatch.response),
          similarity: Number(bestScore.toFixed(4)),
          estimatedSavedUsd: bestMatch.costUsd,
        };
      }
    }

    this.misses += 1;
    return { hitType: "MISS" };
  }

  store(
    req: ChatCompletionRequest,
    response: ChatCompletionResponse,
    costUsd: number,
    tenantId = "anonymous",
  ): void {
    if (!this.enabled || req.stream) return;
    this.evictExpired();

    if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey) this.entries.delete(oldestKey);
    }

    const now = this.nowFn();
    const exactKey = this.buildExactKey(req, tenantId);
    const normalizedText = normalizePromptText(req.messages);
    this.entries.set(exactKey, {
      exactKey,
      tenantId,
      normalizedText,
      tokens: tokenize(normalizedText),
      model: req.model ?? "",
      temperature: req.temperature ?? 0,
      response: structuredClone(response),
      costUsd,
      createdAtMs: now,
      expiresAtMs: now + this.ttlMs,
    });
  }

  clear(): number {
    const count = this.entries.size;
    this.entries.clear();
    return count;
  }

  getStats(): CacheStats {
    this.evictExpired();
    const totalHits = this.exactHits + this.semanticHits;
    const totalLookups = totalHits + this.misses;
    return {
      enabled: this.enabled,
      entries: this.entries.size,
      exactHits: this.exactHits,
      semanticHits: this.semanticHits,
      misses: this.misses,
      bypasses: this.bypasses,
      hitRate:
        totalLookups === 0
          ? 0
          : Number((totalHits / totalLookups).toFixed(4)),
      ttlSeconds: Math.round(this.ttlMs / 1000),
      semanticThreshold: this.semanticThreshold,
    };
  }
}
