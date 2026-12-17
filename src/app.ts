import express, { type Express } from "express";
import { TeamAuthService } from "./auth/apiKeys.js";
import { errorMiddleware, notFoundHandler } from "./errors.js";
import { BudgetTracker } from "./limits/budget.js";
import { TokenBucketRateLimiter } from "./limits/rateLimiter.js";
import { getModelRouter, type ModelRouter } from "./modelRouter.js";
import { createAdminRouter } from "./routes/admin.js";
import { createChatRouter } from "./routes/chat.js";
import { metricsText, observabilityMiddleware } from "./observability.js";

export interface CreateAppOptions {
  getRouter?: () => ModelRouter;
  auth?: TeamAuthService;
  rateLimiter?: TokenBucketRateLimiter;
  budgetTracker?: BudgetTracker;
  requireAuth?: boolean;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const getRouter = options.getRouter ?? getModelRouter;
  const auth = options.auth ?? new TeamAuthService();
  const rateLimiter = options.rateLimiter ?? new TokenBucketRateLimiter();
  const budgetTracker = options.budgetTracker ?? new BudgetTracker();

  app.use(express.json({ limit: "2mb" }));
  app.use(observabilityMiddleware);
  app.get("/metrics", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.send(metricsText());
  });

  app.get("/", (_req, res) => {
    const status = getRouter().getProviderStatuses();
    res.json({
      service: "LLM Gateway",
      version: "0.4.0",
      status: "ok",
      endpoints: {
        health: "GET /health",
        metrics: "GET /metrics",
        models: "GET /v1/models",
        providers: "GET /v1/providers",
        chatCompletions: "POST /v1/chat/completions",
        adminTeams: "GET /admin/teams",
      },
      primaryProvider: status.primaryProvider,
      fallbackProviders: status.fallbackProviders,
    });
  });

  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  app.use(createChatRouter({ getRouter, auth, rateLimiter, budgetTracker, requireAuth: options.requireAuth }));
  app.use(createAdminRouter({ auth, rateLimiter, budgetTracker }));
  app.use(notFoundHandler);
  app.use(errorMiddleware);
  return app;
}