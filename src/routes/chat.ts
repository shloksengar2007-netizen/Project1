import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService, TeamConfig } from "../auth/apiKeys.js";
import type { ResponseCache } from "../cache/responseCache.js";
import { getSettings } from "../config.js";
import { GatewayError } from "../errors.js";
import { estimateCostUsd, type BudgetTracker } from "../limits/budget.js";
import type { CostAttributionLedger } from "../limits/costAttribution.js";
import type { RateLimiter } from "../limits/rateLimiter.js";
import { type ModelRouter } from "../modelRouter.js";
import {
  markProvider,
  recordCacheEvent,
  recordProviderSpan,
  recordSafetyEvent,
  recordUsage,
} from "../observability.js";
import { resolveDynamicModel } from "../routing/dynamicRouter.js";
import type { PromptSafetyFilter } from "../safety/promptFilter.js";
import { parseChatCompletionRequest } from "../schemas.js";

export interface ChatRouterDeps {
  getRouter: () => ModelRouter;
  auth: TeamAuthService;
  rateLimiter: RateLimiter;
  budgetTracker: BudgetTracker;
  costLedger: CostAttributionLedger;
  cache: ResponseCache;
  safetyFilter: PromptSafetyFilter;
  requireAuth?: boolean;
}

export function createChatRouter(deps: ChatRouterDeps): Router {
  const router = Router();

  router.get("/v1/providers", (_req: Request, res: Response) =>
    res.json(deps.getRouter().getProviderStatuses()),
  );

  router.get("/v1/models", (_req: Request, res: Response) => {
    const models = deps.getRouter().listSupportedModels();
    const virtualAliases = [
      { id: "auto", object: "model", owned_by: "gateway-dynamic", fallback_chain: [] },
      { id: "cheap", object: "model", owned_by: "gateway-dynamic", fallback_chain: [] },
      { id: "smart", object: "model", owned_by: "gateway-dynamic", fallback_chain: [] },
    ];
    res.json({
      object: "list",
      data: [...models, ...virtualAliases],
    });
  });

  router.post(
    "/v1/chat/completions",
    async (req: Request, res: Response, next: NextFunction) => {
      const requestStarted = Date.now();
      try {
        const authEnabled =
          deps.requireAuth ??
          process.env.AUTH_ENABLED?.toLowerCase() !== "false";

        let team: TeamConfig | null = null;
        if (authEnabled) {
          team = deps.auth.authenticate(req.headers.authorization);
          const decision = await deps.rateLimiter.consume(team);
          res.setHeader("X-RateLimit-Limit", String(decision.limit));
          res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
          res.setHeader("X-RateLimit-Reset", String(decision.resetSeconds));
          res.setHeader("X-Gateway-Team", team.id);
          deps.budgetTracker.checkBudget(team);
        }

        const parsed = parseChatCompletionRequest(req.body);

        // Prompt safety filter (PII/key redaction & injection guard)
        let safetyOutcome = "passed";
        let safeRequest = parsed;
        try {
          const safetyResult = deps.safetyFilter.inspectAndSanitize(parsed);
          safetyOutcome = safetyResult.outcome;
          safeRequest = safetyResult.request;
          recordSafetyEvent(safetyOutcome);
        } catch (err) {
          recordSafetyEvent("blocked");
          throw err;
        }
        res.setHeader("X-Gateway-Safety", safetyOutcome);

        // Dynamic model routing ("auto", "cheap", "smart", or X-Gateway-Routing-Tier)
        const routingDecision = resolveDynamicModel(safeRequest, {
          tierHeader: req.header("x-gateway-routing-tier"),
        });
        const resolvedModel = routingDecision.model || getSettings().defaultModel;
        const normalizedRequest = { ...safeRequest, model: resolvedModel };
        res.setHeader("X-Gateway-Routing-Tier", routingDecision.tier);

        const modelRouter = deps.getRouter();

        if (normalizedRequest.stream) {
          recordCacheEvent("BYPASS");
          res.setHeader("X-Gateway-Cache", "BYPASS");
          const providerStarted = Date.now();
          const { stream, meta } =
            await modelRouter.executeChatCompletionStream(normalizedRequest);
          markProvider(meta.provider, meta.modelUsed);
          res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-transform");
          res.setHeader("Connection", "keep-alive");
          res.setHeader("X-Gateway-Provider", meta.provider);
          res.setHeader("X-Gateway-Model", meta.modelUsed);
          res.setHeader("X-Gateway-Failover", String(meta.failoverUsed));
          res.flushHeaders?.();

          let promptTokens = 0;
          let completionTokens = 0;
          let sawUsage = false;

          try {
            for await (const chunk of stream) {
              const usage = (chunk as any).usage;
              if (usage) {
                sawUsage = true;
                promptTokens = usage.prompt_tokens ?? promptTokens;
                completionTokens =
                  usage.completion_tokens ?? completionTokens;
              } else if (!sawUsage) {
                const delta = (chunk as any).choices?.[0]?.delta?.content;
                if (typeof delta === "string" && delta.length) {
                  completionTokens += Math.max(1, Math.ceil(delta.length / 4));
                }
              }
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
          } catch (err) {
            const safe =
              err instanceof GatewayError
                ? err
                : new GatewayError(
                    "The server had an error while processing your request.",
                    { code: "internal_error" },
                  );
            res.write(`data: ${JSON.stringify(safe.toBody())}\n\n`);
          } finally {
            const cost = estimateCostUsd(
              meta.modelUsed,
              promptTokens,
              completionTokens,
            );
            recordUsage(
              meta.provider,
              meta.modelUsed,
              promptTokens,
              completionTokens,
              cost,
            );
            recordProviderSpan(
              meta.provider,
              meta.modelUsed,
              "completed",
              (Date.now() - providerStarted) / 1000,
            );
            if (team) {
              deps.budgetTracker.recordUsage(
                team.id,
                meta.modelUsed,
                promptTokens,
                completionTokens,
              );
            }
            deps.costLedger.record({
              teamId: team?.id ?? "anonymous",
              model: meta.modelUsed,
              providerUsed: meta.provider,
              tokensIn: promptTokens,
              tokensOut: completionTokens,
              latencyMs: Date.now() - requestStarted,
              status: 200,
              costUsd: cost,
              estimatedSavedUsd: 0,
              cacheHit: false,
              routingTier: routingDecision.tier,
            });
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        // Exact & semantic prompt cache lookup
        const bypassCache =
          req.header("x-gateway-cache")?.toLowerCase() === "bypass" ||
          req.header("cache-control")?.toLowerCase().includes("no-cache") ===
            true;
        const cacheResult = deps.cache.lookup(normalizedRequest, bypassCache, team?.id ?? "anonymous");
        recordCacheEvent(cacheResult.hitType);
        res.setHeader("X-Gateway-Cache", cacheResult.hitType);

        if (
          (cacheResult.hitType === "HIT" ||
            cacheResult.hitType === "SEMANTIC_HIT") &&
          cacheResult.response
        ) {
          markProvider("cache", normalizedRequest.model);
          res.setHeader("X-Gateway-Provider", "cache");
          res.setHeader("X-Gateway-Model", cacheResult.response.model);
          res.setHeader("X-Gateway-Failover", "false");
          if (team) {
            res.setHeader("X-Gateway-Cost-Usd", "0.000000");
          }
          deps.costLedger.record({
            teamId: team?.id ?? "anonymous",
            model: cacheResult.response.model,
            providerUsed: "cache",
            tokensIn: 0,
            tokensOut: 0,
            latencyMs: Date.now() - requestStarted,
            status: 200,
            costUsd: 0,
            estimatedSavedUsd: cacheResult.estimatedSavedUsd ?? 0,
            cacheHit: true,
            routingTier: routingDecision.tier,
          });
          res.json(cacheResult.response);
          return;
        }

        const providerStarted = Date.now();
        const { response, meta } =
          await modelRouter.executeChatCompletion(normalizedRequest);
        markProvider(meta.provider, meta.modelUsed);

        const promptTokens = response.usage?.prompt_tokens ?? 0;
        const completionTokens = response.usage?.completion_tokens ?? 0;
        const costUsd = estimateCostUsd(
          meta.modelUsed,
          promptTokens,
          completionTokens,
        );
        recordUsage(
          meta.provider,
          meta.modelUsed,
          promptTokens,
          completionTokens,
          costUsd,
        );
        recordProviderSpan(
          meta.provider,
          meta.modelUsed,
          "completed",
          (Date.now() - providerStarted) / 1000,
        );

        deps.cache.store(normalizedRequest, response, costUsd, team?.id ?? "anonymous");

        if (team) {
          deps.budgetTracker.recordUsage(
            team.id,
            meta.modelUsed,
            promptTokens,
            completionTokens,
          );
          res.setHeader("X-Gateway-Cost-Usd", costUsd.toFixed(6));
        }
        deps.costLedger.record({
          teamId: team?.id ?? "anonymous",
          model: meta.modelUsed,
          providerUsed: meta.provider,
          tokensIn: promptTokens,
          tokensOut: completionTokens,
          latencyMs: Date.now() - requestStarted,
          status: 200,
          costUsd,
          estimatedSavedUsd: 0,
          cacheHit: false,
          routingTier: routingDecision.tier,
        });

        res.setHeader("X-Gateway-Provider", meta.provider);
        res.setHeader("X-Gateway-Model", meta.modelUsed);
        res.setHeader("X-Gateway-Failover", String(meta.failoverUsed));
        res.json(response);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
