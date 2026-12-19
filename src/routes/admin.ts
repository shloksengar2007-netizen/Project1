import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService } from "../auth/apiKeys.js";
import type { ResponseCache } from "../cache/responseCache.js";
import type { ProviderName } from "../config.js";
import type { BudgetTracker } from "../limits/budget.js";
import type { CostAttributionLedger } from "../limits/costAttribution.js";
import type { RateLimiter } from "../limits/rateLimiter.js";
import type { ModelRouter } from "../modelRouter.js";
import type { PromptSafetyFilter } from "../safety/promptFilter.js";

const VALID_PROVIDERS = new Set<ProviderName>(["openai", "anthropic", "ollama", "groq"]);

export interface AdminRouterDeps {
  auth: TeamAuthService;
  rateLimiter: RateLimiter;
  budgetTracker: BudgetTracker;
  costLedger: CostAttributionLedger;
  cache: ResponseCache;
  safetyFilter: PromptSafetyFilter;
  getRouter: () => ModelRouter;
}

export function createAdminRouter(deps: AdminRouterDeps): Router {
  const router = Router();

  router.get(
    "/admin/teams",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const teams = await Promise.all(
          deps.auth.getTeams().map(async (team) => ({
            ...deps.budgetTracker.getSummary(team),
            rateLimit: await deps.rateLimiter.peek(team),
          })),
        );
        res.json({ teams });
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    "/admin/teams",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const team = deps.auth.upsertTeam({
          id: String(body.id ?? ""),
          name: String(body.name ?? body.id ?? ""),
          apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
          apiKeyHash:
            typeof body.apiKeyHash === "string" ? body.apiKeyHash : undefined,
          monthlyBudgetUsd:
            typeof body.monthlyBudgetUsd === "number"
              ? body.monthlyBudgetUsd
              : undefined,
          rpmLimit: typeof body.rpmLimit === "number" ? body.rpmLimit : undefined,
          dailyTokenLimit:
            typeof body.dailyTokenLimit === "number"
              ? body.dailyTokenLimit
              : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        });
        res.status(201).json({
          team: {
            ...deps.budgetTracker.getSummary(team),
            rateLimit: await deps.rateLimiter.peek(team),
          },
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    "/admin/teams/:id",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const team = deps.auth.updateTeam(req.params.id, {
          name: typeof body.name === "string" ? body.name : undefined,
          apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
          monthlyBudgetUsd:
            typeof body.monthlyBudgetUsd === "number"
              ? body.monthlyBudgetUsd
              : undefined,
          rpmLimit: typeof body.rpmLimit === "number" ? body.rpmLimit : undefined,
          dailyTokenLimit:
            typeof body.dailyTokenLimit === "number"
              ? body.dailyTokenLimit
              : undefined,
          enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        });
        res.json({
          team: {
            ...deps.budgetTracker.getSummary(team),
            rateLimit: await deps.rateLimiter.peek(team),
          },
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    "/admin/reports/cost",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const teamId =
          typeof req.query.team_id === "string" && req.query.team_id.trim()
            ? req.query.team_id.trim()
            : undefined;
        const days =
          typeof req.query.days === "string" && Number(req.query.days) > 0
            ? Number(req.query.days)
            : 30;
        const format =
          typeof req.query.format === "string"
            ? req.query.format.toLowerCase()
            : "json";

        if (format === "csv") {
          const csv = deps.costLedger.toCsv({ teamId, days });
          res.setHeader("Content-Type", "text/csv; charset=utf-8");
          res.setHeader(
            "Content-Disposition",
            'attachment; filename="cost-attribution.csv"',
          );
          res.send(csv);
          return;
        }

        res.json(deps.costLedger.getReport({ teamId, days }));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    "/admin/cache",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        res.json(deps.cache.getStats());
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    "/admin/cache/clear",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const cleared = deps.cache.clear();
        res.json({ cleared, stats: deps.cache.getStats() });
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    "/admin/config",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const providers = deps.getRouter().getProviderStatuses();
        res.json({
          providers,
          cache: deps.cache.getStats(),
          safety: deps.safetyFilter.getConfig(),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    "/admin/config",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const body = (req.body ?? {}) as Record<string, unknown>;
        const routerInstance = deps.getRouter();

        if (
          body.primaryProvider === null ||
          (typeof body.primaryProvider === "string" &&
            VALID_PROVIDERS.has(body.primaryProvider as ProviderName))
        ) {
          routerInstance.updateRoutingConfig({
            primaryProvider: body.primaryProvider as ProviderName | null,
          });
        }

        if (Array.isArray(body.fallbackProviders)) {
          const filtered = body.fallbackProviders.filter(
            (p): p is ProviderName =>
              typeof p === "string" && VALID_PROVIDERS.has(p as ProviderName),
          );
          routerInstance.updateRoutingConfig({ fallbackProviders: filtered });
        }

        if (typeof body.cacheEnabled === "boolean") {
          deps.cache.setEnabled(body.cacheEnabled);
        }

        if (body.safety && typeof body.safety === "object") {
          const s = body.safety as Record<string, unknown>;
          deps.safetyFilter.updateConfig({
            enabled: typeof s.enabled === "boolean" ? s.enabled : undefined,
            blockInjection:
              typeof s.blockInjection === "boolean" ? s.blockInjection : undefined,
            redactPii: typeof s.redactPii === "boolean" ? s.redactPii : undefined,
          });
        }

        res.json({
          providers: routerInstance.getProviderStatuses(),
          cache: deps.cache.getStats(),
          safety: deps.safetyFilter.getConfig(),
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
