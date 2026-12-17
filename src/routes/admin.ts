import { Router, type NextFunction, type Request, type Response } from "express";
import type { TeamAuthService } from "../auth/apiKeys.js";
import type { BudgetTracker } from "../limits/budget.js";
import type { TokenBucketRateLimiter } from "../limits/rateLimiter.js";

export function createAdminRouter(deps: {
  auth: TeamAuthService;
  rateLimiter: TokenBucketRateLimiter;
  budgetTracker: BudgetTracker;
}): Router {
  const router = Router();

  router.get(
    "/admin/teams",
    (req: Request, res: Response, next: NextFunction) => {
      try {
        deps.auth.authenticateAdmin(req.headers.authorization);
        const teams = deps.auth.getTeams().map((team) => ({
          ...deps.budgetTracker.getSummary(team),
          rateLimit: deps.rateLimiter.peek(team),
        }));
        res.json({ teams });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
