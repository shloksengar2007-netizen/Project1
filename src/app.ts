import path from "node:path";
import express, { type Express } from "express";
import { TeamAuthService } from "./auth/apiKeys.js";
import { ResponseCache } from "./cache/responseCache.js";
import { errorMiddleware, notFoundHandler } from "./errors.js";
import { BudgetTracker } from "./limits/budget.js";
import { CostAttributionLedger } from "./limits/costAttribution.js";
import { createRateLimiter } from "./limits/redisRateLimiter.js";
import type { RateLimiter } from "./limits/rateLimiter.js";
import { getModelRouter, type ModelRouter } from "./modelRouter.js";
import { metricsText, observabilityMiddleware } from "./observability.js";
import { createAdminRouter } from "./routes/admin.js";
import { createChatRouter } from "./routes/chat.js";
import { PromptSafetyFilter } from "./safety/promptFilter.js";

export interface CreateAppOptions {
  getRouter?: () => ModelRouter;
  auth?: TeamAuthService;
  rateLimiter?: RateLimiter;
  budgetTracker?: BudgetTracker;
  costLedger?: CostAttributionLedger;
  cache?: ResponseCache;
  safetyFilter?: PromptSafetyFilter;
  requireAuth?: boolean;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const getRouter = options.getRouter ?? getModelRouter;
  const auth = options.auth ?? new TeamAuthService();
  const rateLimiter = options.rateLimiter ?? createRateLimiter();
  const budgetTracker = options.budgetTracker ?? new BudgetTracker();
  const costLedger = options.costLedger ?? new CostAttributionLedger();
  const cache = options.cache ?? new ResponseCache();
  const safetyFilter = options.safetyFilter ?? new PromptSafetyFilter();

  app.use(express.json({ limit: "2mb" }));
  app.use(observabilityMiddleware);

  app.get("/metrics", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.send(metricsText());
  });

  app.use("/admin", express.static(path.resolve(process.cwd(), "public/admin")));

  app.get("/", (_req, res) => {
    const status = getRouter().getProviderStatuses();
    res.json({
      service: "LLM Gateway",
      version: "0.6.0",
      status: "ok",
      endpoints: {
        health: "GET /health",
        metrics: "GET /metrics",
        models: "GET /v1/models",
        providers: "GET /v1/providers",
        chatCompletions: "POST /v1/chat/completions",
        adminUi: "GET /admin",
        adminTeams: "GET /admin/teams",
        costReport: "GET /admin/reports/cost",
      },
      primaryProvider: status.primaryProvider,
      fallbackProviders: status.fallbackProviders,
    });
  });

  app.get("/health", (_req, res) => res.json({ status: "ok" }));

  app.use(
    createChatRouter({
      getRouter,
      auth,
      rateLimiter,
      budgetTracker,
      costLedger,
      cache,
      safetyFilter,
      requireAuth: options.requireAuth,
    }),
  );
  app.use(
    createAdminRouter({
      auth,
      rateLimiter,
      budgetTracker,
      costLedger,
      cache,
      safetyFilter,
      getRouter,
    }),
  );

  app.use(notFoundHandler);
  app.use(errorMiddleware);
  return app;
}
