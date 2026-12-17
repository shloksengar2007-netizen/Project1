import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService, TeamConfig } from "../auth/apiKeys.js";
import { getSettings } from "../config.js";
import { GatewayError } from "../errors.js";
import type { BudgetTracker } from "../limits/budget.js";
import type { RateLimiter } from "../limits/rateLimiter.js";
import { type ModelRouter } from "../modelRouter.js";
import { parseChatCompletionRequest } from "../schemas.js";
import { markProvider, recordProviderSpan, recordUsage } from "../observability.js";
import { estimateCostUsd } from "../limits/budget.js";

export interface ChatRouterDeps {
  getRouter: () => ModelRouter;
  auth: TeamAuthService;
  rateLimiter: RateLimiter;
  budgetTracker: BudgetTracker;
  requireAuth?: boolean;
}

export function createChatRouter(deps: ChatRouterDeps): Router {
  const router = Router();
  router.get("/v1/providers", (_req: Request, res: Response) => res.json(deps.getRouter().getProviderStatuses()));
  router.get("/v1/models", (_req: Request, res: Response) => res.json({ object: "list", data: deps.getRouter().listSupportedModels() }));
  router.post("/v1/chat/completions", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authEnabled = deps.requireAuth ?? process.env.AUTH_ENABLED?.toLowerCase() !== "false";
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
      const normalizedRequest = { ...parsed, model: parsed.model || getSettings().defaultModel };
      const modelRouter = deps.getRouter();
      if (normalizedRequest.stream) {
        const providerStarted = Date.now();
        const { stream, meta } = await modelRouter.executeChatCompletionStream(normalizedRequest);
        markProvider(meta.provider, meta.modelUsed);
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Gateway-Provider", meta.provider);
        res.setHeader("X-Gateway-Model", meta.modelUsed);
        res.setHeader("X-Gateway-Failover", String(meta.failoverUsed));
        res.flushHeaders?.();
        let promptTokens = 0, completionTokens = 0, sawUsage = false;
        try {
          for await (const chunk of stream) {
            const usage = (chunk as any).usage;
            if (usage) { sawUsage = true; promptTokens = usage.prompt_tokens ?? promptTokens; completionTokens = usage.completion_tokens ?? completionTokens; }
            else if (!sawUsage) {
              const delta = (chunk as any).choices?.[0]?.delta?.content;
              if (typeof delta === "string" && delta.length) completionTokens += Math.max(1, Math.ceil(delta.length / 4));
            }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        } catch (err) {
          const safe = err instanceof GatewayError ? err : new GatewayError("The server had an error while processing your request.", { code: "internal_error" });
          res.write(`data: ${JSON.stringify(safe.toBody())}\n\n`);
        } finally {
          const cost = estimateCostUsd(meta.modelUsed, promptTokens, completionTokens);
          recordUsage(meta.provider, meta.modelUsed, promptTokens, completionTokens, cost);
          recordProviderSpan(meta.provider, meta.modelUsed, "completed", (Date.now() - providerStarted) / 1000);
          if (team) deps.budgetTracker.recordUsage(team.id, meta.modelUsed, promptTokens, completionTokens);
        }
        res.write("data: [DONE]\n\n"); res.end(); return;
      }
      const providerStarted = Date.now();
      const { response, meta } = await modelRouter.executeChatCompletion(normalizedRequest);
      markProvider(meta.provider, meta.modelUsed);
      const promptTokens = response.usage?.prompt_tokens ?? 0, completionTokens = response.usage?.completion_tokens ?? 0;
      const costUsd = estimateCostUsd(meta.modelUsed, promptTokens, completionTokens);
      recordUsage(meta.provider, meta.modelUsed, promptTokens, completionTokens, costUsd);
      recordProviderSpan(meta.provider, meta.modelUsed, "completed", (Date.now() - providerStarted) / 1000);
      if (team) {
        deps.budgetTracker.recordUsage(team.id, meta.modelUsed, promptTokens, completionTokens);
        res.setHeader("X-Gateway-Cost-Usd", costUsd.toFixed(6));
      }
      res.setHeader("X-Gateway-Provider", meta.provider);
      res.setHeader("X-Gateway-Model", meta.modelUsed);
      res.setHeader("X-Gateway-Failover", String(meta.failoverUsed));
      res.json(response);
    } catch (err) { next(err); }
  });
  return router;
}
