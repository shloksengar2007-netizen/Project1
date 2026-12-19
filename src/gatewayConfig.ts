import fs from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import type { ProviderName } from "./config.js";

export interface RouteTarget {
  provider: ProviderName;
  model: string;
}

export interface ProviderYamlConfig {
  priority?: number;
  base_url?: string;
  timeout_ms?: number;
  fallback_model?: string;
}

export interface GatewayYamlConfig {
  default_model?: string;
  retry?: {
    max_retries?: number;
    retry_delay_ms?: number;
  };
  circuit_breaker?: {
    failure_threshold?: number;
    cooldown_seconds?: number;
  };
  providers?: Partial<Record<ProviderName, ProviderYamlConfig>>;
  fallback_order?: ProviderName[];
  routes?: Record<string, RouteTarget[]>;
}

const VALID_PROVIDERS = new Set<ProviderName>(["openai", "anthropic", "ollama", "groq"]);

export function loadGatewayYaml(
  configPath = process.env.GATEWAY_CONFIG_PATH ||
    path.resolve(process.cwd(), "config/gateway.yaml"),
): GatewayYamlConfig {
  try {
    if (!fs.existsSync(configPath)) {
      return {};
    }
    const raw = fs.readFileSync(configPath, "utf-8");
    const parsed = loadYaml(raw);
    if (!parsed || typeof parsed !== "object") {
      return {};
    }
    const data = parsed as GatewayYamlConfig;
    if (data.routes) {
      for (const [alias, targets] of Object.entries(data.routes)) {
        if (!Array.isArray(targets)) {
          delete data.routes[alias];
          continue;
        }
        data.routes[alias] = targets.filter(
          (t): t is RouteTarget =>
            Boolean(t) &&
            VALID_PROVIDERS.has(t.provider) &&
            typeof t.model === "string" &&
            t.model.length > 0,
        );
      }
    }
    return data;
  } catch (err) {
    console.warn("Failed to load gateway.yaml, falling back to defaults:", err);
    return {};
  }
}
