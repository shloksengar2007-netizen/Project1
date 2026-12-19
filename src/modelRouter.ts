import { CircuitBreaker, type CircuitSnapshot } from "./circuitBreaker.js";
import { getSettings, type ProviderName } from "./config.js";
import { GatewayError } from "./errors.js";
import type { RouteTarget } from "./gatewayConfig.js";
import {
  AnthropicProvider,
  OllamaProvider,
  OpenAIProvider,
  GroqProvider,
  type Provider,
  type StreamChunk,
} from "./providers/index.js";
import type { ChatCompletionRequest, ChatCompletionResponse } from "./schemas.js";

export const MODEL_ROUTES: Record<string, ProviderName> = {
  "gpt-4o": "openai",
  "gpt-4o-mini": "openai",
  "openai/gpt-oss-120b": "groq",
  "claude-3-5-sonnet-latest": "anthropic",
  "claude-3-5-haiku-latest": "anthropic",
  "claude-3-7-sonnet-latest": "anthropic",
  "claude-sonnet-4-20250514": "anthropic",
  llama3: "ollama",
  "llama3.2": "ollama",
  mistral: "ollama",
  "qwen2.5": "ollama",
};

export const DEFAULT_FALLBACK_MODELS: Record<ProviderName, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
  ollama: "llama3",
  groq: "openai/gpt-oss-120b",
};

export type ProviderFactory = () => Provider;

function timeoutForProvider(
  name: ProviderName,
  defaultSeconds: number,
  providerConfigs: ReturnType<typeof getSettings>["providerConfigs"],
): number {
  if (process.env.PROVIDER_TIMEOUT_SECONDS) {
    return defaultSeconds;
  }
  const ms = providerConfigs[name]?.timeout_ms;
  return ms && ms > 0 ? ms / 1000 : defaultSeconds;
}

function buildOpenAI(): Provider {
  const settings = getSettings();
  if (!settings.openaiApiKey) {
    throw new GatewayError(
      "The gateway has no OpenAI API key configured. Set OPENAI_API_KEY on the server.",
      {
        statusCode: 500,
        errorType: "server_error",
        code: "missing_api_key",
        retryable: false,
      },
    );
  }
  return new OpenAIProvider({
    apiKey: settings.openaiApiKey,
    baseUrl: settings.openaiBaseUrl,
    timeoutSeconds: timeoutForProvider(
      "openai",
      settings.providerTimeoutSeconds,
      settings.providerConfigs,
    ),
  });
}

function buildGroq(): Provider {
  const settings = getSettings();
  return new GroqProvider({ apiKey: settings.groqApiKey, timeoutSeconds: settings.providerTimeoutSeconds });
}

function buildAnthropic(): Provider {
  const settings = getSettings();
  if (!settings.anthropicApiKey) {
    throw new GatewayError(
      "The gateway has no Anthropic API key configured. Set ANTHROPIC_API_KEY on the server.",
      {
        statusCode: 500,
        errorType: "server_error",
        code: "missing_api_key",
        retryable: false,
      },
    );
  }
  return new AnthropicProvider({
    apiKey: settings.anthropicApiKey,
    baseUrl: settings.anthropicBaseUrl,
    timeoutSeconds: timeoutForProvider(
      "anthropic",
      settings.providerTimeoutSeconds,
      settings.providerConfigs,
    ),
  });
}

function buildOllama(): Provider {
  const settings = getSettings();
  return new OllamaProvider({
    baseUrl: settings.ollamaBaseUrl,
    timeoutSeconds: timeoutForProvider(
      "ollama",
      settings.providerTimeoutSeconds,
      settings.providerConfigs,
    ),
  });
}

export const DEFAULT_FACTORIES: Record<ProviderName, ProviderFactory> = {
  openai: buildOpenAI,
  anthropic: buildAnthropic,
  ollama: buildOllama,
  groq: buildGroq,
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ExecutionMetadata {
  provider: ProviderName;
  modelUsed: string;
  attempts: number;
  failoverUsed: boolean;
  skippedProviders: ProviderName[];
  latencyMs: number;
}

export interface ChatExecutionResult {
  response: ChatCompletionResponse;
  meta: ExecutionMetadata;
}

export interface StreamExecutionResult {
  stream: AsyncIterable<StreamChunk>;
  meta: ExecutionMetadata;
}

export interface ModelRouterOptions {
  routes?: Record<string, ProviderName>;
  yamlRoutes?: Record<string, RouteTarget[]>;
  providerFactories?: Partial<Record<ProviderName, ProviderFactory>>;
  primaryProvider?: ProviderName | null;
  fallbackProviders?: ProviderName[];
  fallbackModels?: Partial<Record<ProviderName, string>>;
  maxRetries?: number;
  retryDelayMs?: number;
  circuitBreaker?: CircuitBreaker;
}

export class ModelRouter {
  private readonly routes: Record<string, ProviderName>;
  private readonly yamlRoutesOverride?: Record<string, RouteTarget[]>;
  private readonly factories: Partial<Record<ProviderName, ProviderFactory>>;
  private primaryOverride?: ProviderName | null;
  private fallbacksOverride?: ProviderName[];
  private readonly fallbackModels: Record<ProviderName, string>;
  private readonly maxRetriesOverride?: number;
  private readonly retryDelayMsOverride?: number;
  private readonly providers = new Map<ProviderName, Provider>();
  readonly circuitBreaker: CircuitBreaker;

  constructor(options: ModelRouterOptions = {}) {
    const settings = getSettings();
    this.routes = options.routes ?? MODEL_ROUTES;
    this.yamlRoutesOverride = options.yamlRoutes;
    this.factories = options.providerFactories ?? DEFAULT_FACTORIES;
    this.primaryOverride = options.primaryProvider;
    this.fallbacksOverride = options.fallbackProviders;
    this.fallbackModels = {
      ...DEFAULT_FALLBACK_MODELS,
      ...(options.fallbackModels ?? {}),
    };
    this.maxRetriesOverride = options.maxRetries;
    this.retryDelayMsOverride = options.retryDelayMs;
    this.circuitBreaker =
      options.circuitBreaker ??
      new CircuitBreaker({
        failureThreshold: settings.circuitBreakerFailureThreshold,
        cooldownSeconds: settings.circuitBreakerCooldownSeconds,
      });
  }

  updateRoutingConfig(patch: {
    primaryProvider?: ProviderName | null;
    fallbackProviders?: ProviderName[];
  }): void {
    if (patch.primaryProvider !== undefined) {
      this.primaryOverride = patch.primaryProvider;
    }
    if (patch.fallbackProviders !== undefined) {
      this.fallbacksOverride = [...patch.fallbackProviders];
    }
  }

  private getEffectiveRoutes(): Record<string, ProviderName> {
    const yamlRoutes = this.yamlRoutesOverride ?? getSettings().yamlRoutes;
    const merged: Record<string, ProviderName> = { ...this.routes };
    for (const [alias, targets] of Object.entries(yamlRoutes)) {
      if (targets.length > 0 && !merged[alias]) {
        merged[alias] = targets[0].provider;
      }
    }
    return merged;
  }

  providerNameFor(model: string): ProviderName {
    const routes = this.getEffectiveRoutes();
    const provider = routes[model];
    if (!provider) {
      const supported = Object.keys(routes).sort().join(", ");
      throw new GatewayError(
        `The model '${model}' is not supported by this gateway. Supported models: ${supported}.`,
        {
          statusCode: 404,
          errorType: "invalid_request_error",
          code: "model_not_found",
          param: "model",
          retryable: false,
        },
      );
    }
    return provider;
  }

  candidateTargetsFor(model: string): RouteTarget[] {
    const routed = this.providerNameFor(model);
    const settings = getSettings();
    const yamlRoutes = this.yamlRoutesOverride ?? settings.yamlRoutes;
    const yamlTargets = yamlRoutes[model];

    const primary =
      this.primaryOverride !== undefined
        ? (this.primaryOverride ?? routed)
        : (settings.primaryProvider ?? routed);

    const modelByProvider = new Map<ProviderName, string>();
    if (yamlTargets) {
      for (const target of yamlTargets) {
        if (!modelByProvider.has(target.provider)) {
          modelByProvider.set(target.provider, target.model);
        }
      }
    }

    const resolveTargetModel = (providerName: ProviderName): string => {
      if (modelByProvider.has(providerName)) {
        return modelByProvider.get(providerName)!;
      }
      if (this.routes[model] === providerName) {
        return model;
      }
      return (
        settings.providerConfigs[providerName]?.fallback_model ||
        this.fallbackModels[providerName] ||
        model
      );
    };

    const orderedProviders: ProviderName[] = [];
    const fallbacks =
      this.fallbacksOverride !== undefined
        ? this.fallbacksOverride
        : settings.fallbackProviders;

    // If no explicit PRIMARY_PROVIDER override and YAML defines an explicit route chain,
    // honor the YAML route order first, followed by global fallbacks.
    if (
      this.primaryOverride === undefined &&
      !settings.primaryProvider &&
      yamlTargets &&
      yamlTargets.length > 0 &&
      this.fallbacksOverride === undefined &&
      !process.env.FALLBACK_PROVIDERS
    ) {
      for (const target of yamlTargets) {
        if (this.factories[target.provider] && !orderedProviders.includes(target.provider)) {
          orderedProviders.push(target.provider);
        }
      }
    } else {
      for (const candidate of [primary, routed, ...fallbacks]) {
        if (candidate && this.factories[candidate] && !orderedProviders.includes(candidate)) {
          orderedProviders.push(candidate);
        }
      }
    }

    return orderedProviders.map((provider) => ({
      provider,
      model: resolveTargetModel(provider),
    }));
  }

  candidateChainFor(model: string): ProviderName[] {
    return this.candidateTargetsFor(model).map((t) => t.provider);
  }

  resolve(model: string): Provider {
    const name = this.providerNameFor(model);
    return this.resolveProvider(name);
  }

  private resolveProvider(name: ProviderName): Provider {
    const existing = this.providers.get(name);
    if (existing) return existing;

    const factory = this.factories[name];
    if (!factory) {
      throw new GatewayError(`Provider '${name}' is not configured.`, {
        statusCode: 500,
        errorType: "server_error",
        code: "provider_not_configured",
        retryable: false,
      });
    }
    const instance = factory();
    this.providers.set(name, instance);
    return instance;
  }

  private async runWithRetries<T>(
    providerName: ProviderName,
    fn: (provider: Provider) => Promise<T>,
  ): Promise<{ value: T; attempts: number }> {
    const settings = getSettings();
    const maxRetries =
      this.maxRetriesOverride ?? settings.providerMaxRetries;
    const retryDelayMs =
      this.retryDelayMsOverride ?? settings.providerRetryDelayMs;

    let attempts = 0;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts += 1;
      try {
        const provider = this.resolveProvider(providerName);
        const value = await fn(provider);
        this.circuitBreaker.recordSuccess(providerName);
        return { value, attempts };
      } catch (err) {
        lastError = err;
        const isRetryableGateway =
          err instanceof GatewayError && err.retryable;

        if (!isRetryableGateway) {
          // Missing credentials or an unavailable adapter are configuration
          // problems, not provider health failures. Do not open the circuit:
          // an operator can fix the secret without waiting for cooldown.
          if (
            err instanceof GatewayError &&
            err.statusCode !== 400 &&
            err.code !== "provider_bad_request" &&
            err.code !== "missing_api_key" &&
            err.code !== "provider_not_configured"
          ) {
            this.circuitBreaker.recordFailure(providerName, err.message);
          }
          throw err;
        }

        if (attempt < maxRetries) {
          await sleep(retryDelayMs * (attempt + 1));
        }
      }
    }

    const message =
      lastError instanceof Error ? lastError.message : "Provider failure";
    this.circuitBreaker.recordFailure(providerName, message);
    throw lastError;
  }

  async executeChatCompletion(
    request: ChatCompletionRequest,
  ): Promise<ChatExecutionResult> {
    return this.executeWithFallback(request, (provider, req) =>
      provider.chatCompletion(req),
    );
  }

  async executeChatCompletionStream(
    request: ChatCompletionRequest,
  ): Promise<StreamExecutionResult> {
    const result = await this.executeWithFallback(request, (provider, req) =>
      provider.chatCompletionStream(req),
    );
    return { stream: result.response, meta: result.meta };
  }

  private async executeWithFallback<T>(
    request: ChatCompletionRequest,
    operation: (provider: Provider, req: ChatCompletionRequest) => Promise<T>,
  ): Promise<{ response: T; meta: ExecutionMetadata }> {
    const startedAt = Date.now();
    const model = request.model || getSettings().defaultModel;
    const targets = this.candidateTargetsFor(model);
    const primary = targets[0]?.provider;
    const skippedProviders: ProviderName[] = [];

    let totalAttempts = 0;
    let primaryError: unknown = null;
    let lastError: unknown = null;
    let allFallbacksMissingKey = true;

    for (const target of targets) {
      if (!this.circuitBreaker.canAttempt(target.provider)) {
        skippedProviders.push(target.provider);
        continue;
      }

      const effectiveRequest: ChatCompletionRequest = {
        ...request,
        model: target.model,
      };
      try {
        const { value, attempts } = await this.runWithRetries(
          target.provider,
          (provider) => operation(provider, effectiveRequest),
        );
        totalAttempts += attempts;
        return {
          response: value,
          meta: {
            provider: target.provider,
            modelUsed: target.model,
            attempts: totalAttempts,
            failoverUsed: target.provider !== primary,
            skippedProviders,
            latencyMs: Date.now() - startedAt,
          },
        };
      } catch (err) {
        totalAttempts += 1;
        if (primaryError === null) {
          primaryError = err;
        } else if (
          !(err instanceof GatewayError && err.code === "missing_api_key")
        ) {
          allFallbacksMissingKey = false;
        }
        lastError = err;

        if (
          err instanceof GatewayError &&
          err.statusCode === 400 &&
          err.code === "provider_bad_request"
        ) {
          throw err;
        }

        if (!(err instanceof GatewayError)) {
          throw err;
        }
      }
    }

    if (lastError === null && skippedProviders.length > 0) {
      throw new GatewayError(
        "All configured providers are temporarily unavailable (circuit open).",
        {
          statusCode: 503,
          errorType: "api_error",
          code: "all_providers_unavailable",
          retryable: true,
        },
      );
    }

    if (
      primaryError instanceof GatewayError &&
      primaryError.code === "missing_api_key" &&
      allFallbacksMissingKey
    ) {
      throw primaryError;
    }

    throw lastError;
  }

  listSupportedModels(): Array<{
    id: string;
    object: "model";
    owned_by: ProviderName;
    fallback_chain: RouteTarget[];
  }> {
    const routes = this.getEffectiveRoutes();
    return Object.keys(routes)
      .sort()
      .map((id) => ({
        id,
        object: "model" as const,
        owned_by: routes[id],
        fallback_chain: this.candidateTargetsFor(id),
      }));
  }

  getProviderStatuses(): {
    primaryProvider: ProviderName | null;
    fallbackProviders: ProviderName[];
    supportedModels: Record<string, ProviderName>;
    circuits: CircuitSnapshot[];
  } {
    const settings = getSettings();
    const configuredProviders = Object.keys(this.factories) as ProviderName[];
    return {
      primaryProvider:
        this.primaryOverride !== undefined
          ? this.primaryOverride
          : settings.primaryProvider,
      fallbackProviders:
        this.fallbacksOverride !== undefined
          ? this.fallbacksOverride
          : settings.fallbackProviders,
      supportedModels: this.getEffectiveRoutes(),
      circuits: this.circuitBreaker.getAllSnapshots(configuredProviders),
    };
  }
}

let cachedRouter: ModelRouter | null = null;

export function getModelRouter(): ModelRouter {
  if (!cachedRouter) {
    cachedRouter = new ModelRouter();
  }
  return cachedRouter;
}

export function resetModelRouterCache(): void {
  cachedRouter = null;
}
