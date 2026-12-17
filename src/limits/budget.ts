import type { TeamConfig } from "../auth/apiKeys.js";
import { GatewayError } from "../errors.js";

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

// Estimated USD pricing per 1M tokens for cost attribution & budget tracking.
export const MODEL_PRICING: Record<string, ModelPricing> = {
  "gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
  "gpt-4o-mini": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "claude-3-5-sonnet-latest": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-3-7-sonnet-latest": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-sonnet-4-20250514": { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 },
  "claude-3-5-haiku-latest": { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 },
  llama3: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
  "llama3.2": { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
  mistral: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
  "qwen2.5": { inputPerMillionUsd: 0, outputPerMillionUsd: 0 },
};

const DEFAULT_PRICING: ModelPricing = {
  inputPerMillionUsd: 1.0,
  outputPerMillionUsd: 3.0,
};

export function estimateCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const pricing = MODEL_PRICING[model] ?? DEFAULT_PRICING;
  const cost =
    (promptTokens * pricing.inputPerMillionUsd +
      completionTokens * pricing.outputPerMillionUsd) /
    1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}

interface TeamUsageState {
  monthKey: string;
  dayKey: string;
  monthlySpendUsd: number;
  dailyTokensUsed: number;
  requestCount: number;
}

export interface TeamBudgetSummary {
  id: string;
  name: string;
  enabled: boolean;
  rpmLimit: number;
  monthlyBudgetUsd: number;
  monthlySpendUsd: number;
  remainingBudgetUsd: number;
  dailyTokenLimit: number;
  dailyTokensUsed: number;
  remainingDailyTokens: number;
  requestCount: number;
}

export class BudgetTracker {
  private readonly usage = new Map<string, TeamUsageState>();
  private readonly nowFn: () => Date;

  constructor(options?: { now?: () => Date }) {
    this.nowFn = options?.now ?? (() => new Date());
  }

  private getKeys(): { monthKey: string; dayKey: string } {
    const iso = this.nowFn().toISOString();
    return {
      monthKey: iso.slice(0, 7),
      dayKey: iso.slice(0, 10),
    };
  }

  private getOrRollState(teamId: string): TeamUsageState {
    const { monthKey, dayKey } = this.getKeys();
    let state = this.usage.get(teamId);
    if (!state) {
      state = {
        monthKey,
        dayKey,
        monthlySpendUsd: 0,
        dailyTokensUsed: 0,
        requestCount: 0,
      };
      this.usage.set(teamId, state);
      return state;
    }

    if (state.monthKey !== monthKey) {
      state.monthKey = monthKey;
      state.monthlySpendUsd = 0;
    }
    if (state.dayKey !== dayKey) {
      state.dayKey = dayKey;
      state.dailyTokensUsed = 0;
    }
    return state;
  }

  checkBudget(team: TeamConfig): void {
    const state = this.getOrRollState(team.id);

    if (state.monthlySpendUsd >= team.monthlyBudgetUsd) {
      throw new GatewayError(
        `Monthly budget exhausted for team '${team.name}' ($${state.monthlySpendUsd.toFixed(4)} / $${team.monthlyBudgetUsd.toFixed(2)}). Increase monthly_budget_usd or wait until next month.`,
        {
          statusCode: 429,
          errorType: "rate_limit_error",
          code: "budget_exhausted",
          retryable: false,
        },
      );
    }

    if (
      team.dailyTokenLimit > 0 &&
      state.dailyTokensUsed >= team.dailyTokenLimit
    ) {
      throw new GatewayError(
        `Daily token budget exhausted for team '${team.name}' (${state.dailyTokensUsed} / ${team.dailyTokenLimit} tokens). Limit resets tomorrow UTC.`,
        {
          statusCode: 429,
          errorType: "rate_limit_error",
          code: "budget_exhausted",
          retryable: false,
        },
      );
    }
  }

  recordUsage(
    teamId: string,
    model: string,
    promptTokens: number,
    completionTokens: number,
  ): number {
    const state = this.getOrRollState(teamId);
    const totalTokens = Math.max(0, promptTokens) + Math.max(0, completionTokens);
    const costUsd = estimateCostUsd(model, promptTokens, completionTokens);

    state.monthlySpendUsd =
      Math.round((state.monthlySpendUsd + costUsd) * 1_000_000) / 1_000_000;
    state.dailyTokensUsed += totalTokens;
    state.requestCount += 1;
    return costUsd;
  }

  getSummary(team: TeamConfig): TeamBudgetSummary {
    const state = this.getOrRollState(team.id);
    return {
      id: team.id,
      name: team.name,
      enabled: team.enabled,
      rpmLimit: team.rpmLimit,
      monthlyBudgetUsd: team.monthlyBudgetUsd,
      monthlySpendUsd: state.monthlySpendUsd,
      remainingBudgetUsd: Math.max(
        0,
        Math.round((team.monthlyBudgetUsd - state.monthlySpendUsd) * 1_000_000) /
          1_000_000,
      ),
      dailyTokenLimit: team.dailyTokenLimit,
      dailyTokensUsed: state.dailyTokensUsed,
      remainingDailyTokens: Math.max(
        0,
        team.dailyTokenLimit - state.dailyTokensUsed,
      ),
      requestCount: state.requestCount,
    };
  }

  reset(teamId?: string): void {
    if (teamId) {
      this.usage.delete(teamId);
      return;
    }
    this.usage.clear();
  }
}
