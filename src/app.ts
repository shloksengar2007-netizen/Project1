import express, { type Express } from "express";
import { errorMiddleware, notFoundHandler } from "./errors.js";
import { getModelRouter, type ModelRouter } from "./modelRouter.js";
import { createChatRouter } from "./routes/chat.js";

export interface CreateAppOptions {
  getRouter?: () => ModelRouter;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const getRouter = options.getRouter ?? getModelRouter;

  app.use(express.json({ limit: "2mb" }));

  app.get("/", (_req, res) => {
    const status = getRouter().getProviderStatuses();
    res.json({
      service: "LLM Gateway",
      version: "0.2.0",
      status: "ok",
      endpoints: {
        health: "GET /health",
        models: "GET /v1/models",
        providers: "GET /v1/providers",
        chatCompletions: "POST /v1/chat/completions",
      },
      primaryProvider: status.primaryProvider,
      fallbackProviders: status.fallbackProviders,
    });
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use(createChatRouter(getRouter));

  app.use(notFoundHandler);
  app.use(errorMiddleware);

  return app;
}
