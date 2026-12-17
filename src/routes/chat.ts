import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService, TeamConfig } from "../auth/apiKeys.js";
import { getSettings } from "../config.js";
import { GatewayError } from "../errors.js";
import type { BudgetTracker } from "../limits/budget.js";
import type { TokenBucketRateLimiter } from "../limits/rateLimiter.js";
import { type ModelRouter } from "../modelRouter.js";
import { parseChatCompletionRequest } from "../schemas.js";
import { markProvider, recordProviderSpan, recordUsage } from "../observability.js";
import { estimateCostUsd } from "../limits/budget.js";

export interface ChatRouterDeps {
  getRouter: () => ModelRouter;
  auth: TeamAuthService;
  rateLimiter: TokenBucketRateLimiter;
  budgetTracker: BudgetTracker;
  requireAuth?: boolean;
}

export function createChatRouter(deps: ChatRouterDeps): Router {
  const router = Router();

  router.get("/v1/providers", (_req: Request, res: Response) => {
    const routerInstance = deps.getRouter();
    res.json(routerInstance.getProviderStatuses());
  });

  router.get("/v1/models", (_req: Request, res: Response) => {
    const routerInstance = deps.getRouter();
    res.json({
      object: "list",
      data: routerInstance.listSupportedModels(),
    });
  });

  router.post(
    "/v1/chat/completions",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const authEnabled =
          deps.requireAuth ??
          process.env.AUTH_ENABLED?.toLowerCase() !== "false";

        let team: TeamConfig | null = null;
        if (authEnabled) {
          team = deps.auth.authenticate(req.headers.authorization);
          const decision = deps.rateLimiter.consume(team);
          res.setHeader("X-RateLimit-Limit", String(decision.limit));
          res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
          res.setHeader("X-RateLimit-Reset", String(decision.resetSeconds));
          res.setHeader("X-Gateway-Team", team.id);
          deps.budgetTracker.checkBudget(team);
        }

        const parsed = parseChatCompletionRequest(req.body);
        const model = parsed.model || getSettings().defaultModel;
        const normalizedRequest = { ...parsed, model };
        const modelRouter = deps.getRouter();

        if (normalizedRequest.stream) {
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

          let streamPromptTokens = 0;
          let streamCompletionTokens = 0;
          let sawUsage = false;

          try {
            for await (const chunk of stream) {
              const usage = (chunk as any).usage;
              if (usage) {
                sawUsage = true;
                streamPromptTokens = usage.prompt_tokens ?? streamPromptTokens;
                streamCompletionTokens =
                  usage.completion_tokens ?? streamCompletionTokens;
              } else if (!sawUsage) {
                const deltaText = (chunk as any).choices?.[0]?.delta?.content;
                if (typeof deltaText === "string" && deltaText.length > 0) {
                  streamCompletionTokens += Math.max(
                    1,
                    Math.ceil(deltaText.length / 4),
                  );
                }
              }
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
          } catch (err) {
            if (err instanceof GatewayError) {
              res.write(`data: ${JSON.stringify(err.toBody())}\n\n`);
            } else {
              const internal = new GatewayError(
                "The server had an error while processing your request.",
                { code: "internal_error" },
              );
              res.write(`data: ${JSON.stringify(internal.toBody())}\n\n`);
            }
          } finally {
            const streamCost = estimateCostUsd(meta.modelUsed, streamPromptTokens, streamCompletionTokens);
            recordUsage(meta.provider, meta.modelUsed, streamPromptTokens, streamCompletionTokens, streamCost);
            recordProviderSpan(meta.provider, meta.modelUsed, "completed", (Date.now()-providerStarted)/1000);
            if (team) deps.budgetTracker.recordUsage(team.id, meta.modelUsed, streamPromptTokens, streamCompletionTokens);
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const providerStarted = Date.now();
        const { response, meta } =
          await modelRouter.executeChatCompletion(normalizedRequest);
        markProvider(meta.provider, meta.modelUsed);

        const promptTokens = response.usage?.prompt_tokens ?? 0;
        const completionTokens = response.usage?.completion_tokens ?? 0;
        const costUsd = estimateCostUsd(meta.modelUsed, promptTokens, completionTokens);
        recordUsage(meta.provider, meta.modelUsed, promptTokens, completionTokens, costUsd);
        recordProviderSpan(meta.provider, meta.modelUsed, "completed", (Date.now()-providerStarted)/1000);
        if (team) {
          deps.budgetTracker.recordUsage(team.id, meta.modelUsed, promptTokens, completionTokens);
          res.setHeader("X-Gateway-Cost-Usd", costUsd.toFixed(6));
        }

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
