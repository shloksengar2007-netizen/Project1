import dotenv from "dotenv";
import {
  loadGatewayYaml,
  type GatewayYamlConfig,
  type ProviderYamlConfig,
  type RouteTarget,
} from "./gatewayConfig.js";

// Real environment variables always win over values in .env.
dotenv.config({ override: false });

const PLACEHOLDER_KEYS = new Set([
  "your_openai_api_key",
  "your_anthropic_api_key",
  "changeme",
  "",
]);

export type ProviderName = "openai" | "anthropic" | "ollama" | "groq";

export interface Settings {
  port: number;
  openaiApiKey: string | null;\n  groqApiKey: string | null;
  openaiBaseUrl: string | null;
  anthropicApiKey: string | null;
  anthropicBaseUrl: string;
  ollamaBaseUrl: string;
  defaultModel: string;
  primaryProvider: ProviderName | null;
  fallbackProviders: ProviderName[];
  providerTimeoutSeconds: number;
  providerMaxRetries: number;
  providerRetryDelayMs: number;
  circuitBreakerFailureThreshold: number;
  circuitBreakerCooldownSeconds: number;
  yamlRoutes: Record<string, RouteTarget[]>;
  providerConfigs: Partial<Record<ProviderName, ProviderYamlConfig>>;
}

function cleanKey(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  return PLACEHOLDER_KEYS.has(trimmed) ? null : trimmed;
}

function parseProviderList(raw: string | undefined): ProviderName[] {
  if (!raw) return [];
  const valid = new Set<ProviderName>(["openai", "anthropic", "ollama", "groq"]);
  const result: ProviderName[] = [];
  for (const part of raw.split(",")) {
    const item = part.trim().toLowerCase() as ProviderName;
    if (valid.has(item) && !result.includes(item)) {
      result.push(item);
    }
  }
  return result;
}

function parseProvider(raw: string | undefined): ProviderName | null {
  const item = (raw ?? "").trim().toLowerCase() as ProviderName;
  return item === "openai" || item === "anthropic" || item === "ollama" || item === "groq" ? item : null;
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function getSettings(): Settings {
  const yamlCfg: GatewayYamlConfig = loadGatewayYaml();
  const envFallbackList = parseProviderList(process.env.FALLBACK_PROVIDERS);
  const yamlFallbackList = Array.isArray(yamlCfg.fallback_order)
    ? yamlCfg.fallback_order
    : [];

  const defaultTimeoutSec =
    yamlCfg.providers?.openai?.timeout_ms && yamlCfg.providers.openai.timeout_ms > 0
      ? yamlCfg.providers.openai.timeout_ms / 1000
      : 60;

  return {
    port: parsePositiveNumber(process.env.PORT, 3000),
    openaiApiKey: cleanKey(process.env.OPENAI_API_KEY),\n    groqApiKey: cleanKey(process.env.GROQ_API_KEY),
    openaiBaseUrl:
      (process.env.OPENAI_BASE_URL ?? "").trim() ||
      yamlCfg.providers?.openai?.base_url ||
      null,
    anthropicApiKey: cleanKey(process.env.ANTHROPIC_API_KEY),
    anthropicBaseUrl:
      (process.env.ANTHROPIC_BASE_URL ?? "").trim() ||
      yamlCfg.providers?.anthropic?.base_url ||
      "https://api.anthropic.com",
    ollamaBaseUrl:
      (process.env.OLLAMA_BASE_URL ?? "").trim() ||
      yamlCfg.providers?.ollama?.base_url ||
      "http://localhost:11434",
    defaultModel:
      (process.env.DEFAULT_MODEL ?? "").trim() ||
      yamlCfg.default_model ||
      "gpt-4o-mini",
    primaryProvider: parseProvider(process.env.PRIMARY_PROVIDER),
    fallbackProviders:
      envFallbackList.length > 0
        ? envFallbackList
        : yamlFallbackList.length > 0
          ? yamlFallbackList
          : ["anthropic", "ollama"],
    providerTimeoutSeconds: parsePositiveNumber(
      process.env.PROVIDER_TIMEOUT_SECONDS,
      defaultTimeoutSec,
    ),
    providerMaxRetries: parseNonNegativeInt(
      process.env.PROVIDER_MAX_RETRIES,
      yamlCfg.retry?.max_retries ?? 1,
    ),
    providerRetryDelayMs: parseNonNegativeInt(
      process.env.PROVIDER_RETRY_DELAY_MS,
      yamlCfg.retry?.retry_delay_ms ?? 200,
    ),
    circuitBreakerFailureThreshold: parsePositiveNumber(
      process.env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      yamlCfg.circuit_breaker?.failure_threshold ?? 3,
    ),
    circuitBreakerCooldownSeconds: parsePositiveNumber(
      process.env.CIRCUIT_BREAKER_COOLDOWN_SECONDS,
      yamlCfg.circuit_breaker?.cooldown_seconds ?? 30,
    ),
    yamlRoutes: yamlCfg.routes ?? {},
    providerConfigs: yamlCfg.providers ?? {},
  };
}
