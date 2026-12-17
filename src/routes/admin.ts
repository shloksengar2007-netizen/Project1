import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService } from "../auth/apiKeys.js";
import type { BudgetTracker } from "../limits/budget.js";
import type { RateLimiter } from "../limits/rateLimiter.js";

export function createAdminRouter(deps: { auth: TeamAuthService; rateLimiter: RateLimiter; budgetTracker: BudgetTracker }): Router {
  const router = Router();
  router.get("/admin/teams", async (req: Request, res: Response, next: NextFunction) => {
    try {
      deps.auth.authenticateAdmin(req.headers.authorization);
      const teams = await Promise.all(deps.auth.getTeams().map(async (team) => ({
        ...deps.budgetTracker.getSummary(team), rateLimit: await deps.rateLimiter.peek(team),
      })));
      res.json({ teams });
    } catch (err) { next(err); }
  });
  return router;
}
