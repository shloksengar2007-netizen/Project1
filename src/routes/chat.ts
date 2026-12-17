import { Router, type NextFunction, type Request, type Response } from "express";
import { getSettings } from "../config.js";
import { GatewayError } from "../errors.js";
import { type ModelRouter } from "../modelRouter.js";
import { parseChatCompletionRequest } from "../schemas.js";

export function createChatRouter(getRouter: () => ModelRouter): Router {
  const router = Router();

  router.get("/v1/providers", (_req: Request, res: Response) => {
    const routerInstance = getRouter();
    res.json(routerInstance.getProviderStatuses());
  });

  router.get("/v1/models", (_req: Request, res: Response) => {
    const routerInstance = getRouter();
    res.json({
      object: "list",
      data: routerInstance.listSupportedModels(),
    });
  });

  router.post(
    "/v1/chat/completions",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = parseChatCompletionRequest(req.body);
        const model = parsed.model || getSettings().defaultModel;
        const normalizedRequest = { ...parsed, model };
        const modelRouter = getRouter();

        if (normalizedRequest.stream) {
          const { stream, meta } =
            await modelRouter.executeChatCompletionStream(normalizedRequest);

          res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-transform");
          res.setHeader("Connection", "keep-alive");
          res.setHeader("X-Gateway-Provider", meta.provider);
          res.setHeader("X-Gateway-Model", meta.modelUsed);
          res.setHeader("X-Gateway-Failover", String(meta.failoverUsed));
          res.flushHeaders?.();

          try {
            for await (const chunk of stream) {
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
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const { response, meta } =
          await modelRouter.executeChatCompletion(normalizedRequest);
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
