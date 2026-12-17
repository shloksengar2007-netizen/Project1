import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { GatewayError } from "../errors.js";

export interface TeamConfig {
  id: string;
  name: string;
  apiKeyHash: string;
  monthlyBudgetUsd: number;
  rpmLimit: number;
  dailyTokenLimit: number;
  enabled: boolean;
}

interface RawYamlTeam {
  id?: string;
  name?: string;
  api_key_hash?: string;
  api_key?: string;
  monthly_budget_usd?: number;
  rpm_limit?: number;
  daily_token_limit?: number;
  enabled?: boolean;
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

function normalizeTeam(raw: RawYamlTeam): TeamConfig | null {
  if (!raw.id || typeof raw.id !== "string") return null;
  const apiKeyHash = raw.api_key_hash
    ? raw.api_key_hash.trim().toLowerCase()
    : raw.api_key
      ? hashApiKey(raw.api_key.trim())
      : "";
  if (!apiKeyHash) return null;

  return {
    id: raw.id.trim(),
    name: (raw.name ?? raw.id).trim(),
    apiKeyHash,
    monthlyBudgetUsd:
      typeof raw.monthly_budget_usd === "number" && raw.monthly_budget_usd >= 0
        ? raw.monthly_budget_usd
        : 50,
    rpmLimit:
      typeof raw.rpm_limit === "number" && raw.rpm_limit > 0
        ? raw.rpm_limit
        : 60,
    dailyTokenLimit:
      typeof raw.daily_token_limit === "number" && raw.daily_token_limit >= 0
        ? raw.daily_token_limit
        : 500_000,
    enabled: raw.enabled !== false,
  };
}

export function loadTeamsConfig(
  teamsPath = process.env.GATEWAY_TEAMS_PATH ||
    path.resolve(process.cwd(), "config/teams.yaml"),
): TeamConfig[] {
  const teams: TeamConfig[] = [];

  if (fs.existsSync(teamsPath)) {
    try {
      const raw = fs.readFileSync(teamsPath, "utf-8");
      const parsed = loadYaml(raw) as { teams?: RawYamlTeam[] } | null;
      if (parsed && Array.isArray(parsed.teams)) {
        for (const item of parsed.teams) {
          const normalized = normalizeTeam(item);
          if (normalized) teams.push(normalized);
        }
      }
    } catch (err) {
      console.warn("Failed to load teams.yaml:", err);
    }
  }

  const envTeamsJson = (process.env.GATEWAY_TEAMS_JSON ?? "").trim();
  if (envTeamsJson) {
    try {
      const parsed = JSON.parse(envTeamsJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed as RawYamlTeam[]) {
          const normalized = normalizeTeam(item);
          if (!normalized) continue;
          const idx = teams.findIndex((t) => t.id === normalized.id);
          if (idx >= 0) {
            teams[idx] = normalized;
          } else {
            teams.push(normalized);
          }
        }
      }
    } catch (err) {
      console.warn("Failed to parse GATEWAY_TEAMS_JSON:", err);
    }
  }

  return teams;
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== "bearer") {
    return null;
  }
  return parts[1] || null;
}

export class TeamAuthService {
  private readonly teamsProvider: () => TeamConfig[];
  private runtimeTeams: TeamConfig[] | null = null;

  constructor(teams?: TeamConfig[] | (() => TeamConfig[])) {
    if (Array.isArray(teams)) {
      this.runtimeTeams = teams.map((t) => ({ ...t }));
      this.teamsProvider = () => this.runtimeTeams!;
    } else if (typeof teams === "function") {
      this.teamsProvider = teams;
    } else {
      this.teamsProvider = () => {
        if (!this.runtimeTeams) {
          this.runtimeTeams = loadTeamsConfig();
        }
        return this.runtimeTeams;
      };
    }
  }

  getTeams(): TeamConfig[] {
    return this.teamsProvider();
  }

  upsertTeam(input: {
    id: string;
    name: string;
    apiKey?: string;
    apiKeyHash?: string;
    monthlyBudgetUsd?: number;
    rpmLimit?: number;
    dailyTokenLimit?: number;
    enabled?: boolean;
  }): TeamConfig {
    const id = input.id.trim();
    if (!id) {
      throw new GatewayError("Team 'id' is required.", {
        statusCode: 400,
        errorType: "invalid_request_error",
        code: "invalid_request_body",
        param: "id",
        retryable: false,
      });
    }
    const list = this.getTeams();
    const existingIdx = list.findIndex((t) => t.id === id);
    const apiKeyHash = input.apiKey
      ? hashApiKey(input.apiKey.trim())
      : input.apiKeyHash
        ? input.apiKeyHash.trim().toLowerCase()
        : existingIdx >= 0
          ? list[existingIdx].apiKeyHash
          : "";
    if (!apiKeyHash) {
      throw new GatewayError("An 'apiKey' or 'apiKeyHash' is required when creating a team.", {
        statusCode: 400,
        errorType: "invalid_request_error",
        code: "invalid_request_body",
        param: "apiKey",
        retryable: false,
      });
    }

    const updated: TeamConfig = {
      id,
      name: input.name.trim() || id,
      apiKeyHash,
      monthlyBudgetUsd: input.monthlyBudgetUsd ?? (existingIdx >= 0 ? list[existingIdx].monthlyBudgetUsd : 50),
      rpmLimit: input.rpmLimit ?? (existingIdx >= 0 ? list[existingIdx].rpmLimit : 60),
      dailyTokenLimit: input.dailyTokenLimit ?? (existingIdx >= 0 ? list[existingIdx].dailyTokenLimit : 500_000),
      enabled: input.enabled ?? (existingIdx >= 0 ? list[existingIdx].enabled : true),
    };

    if (existingIdx >= 0) {
      list[existingIdx] = updated;
    } else {
      list.push(updated);
    }
    return updated;
  }

  updateTeam(
    id: string,
    patch: {
      name?: string;
      apiKey?: string;
      monthlyBudgetUsd?: number;
      rpmLimit?: number;
      dailyTokenLimit?: number;
      enabled?: boolean;
    },
  ): TeamConfig {
    const list = this.getTeams();
    const existing = list.find((t) => t.id === id);
    if (!existing) {
      throw new GatewayError(`Team '${id}' not found.`, {
        statusCode: 404,
        errorType: "invalid_request_error",
        code: "not_found",
        retryable: false,
      });
    }
    if (typeof patch.name === "string" && patch.name.trim()) existing.name = patch.name.trim();
    if (typeof patch.apiKey === "string" && patch.apiKey.trim()) {
      existing.apiKeyHash = hashApiKey(patch.apiKey.trim());
    }
    if (typeof patch.monthlyBudgetUsd === "number" && patch.monthlyBudgetUsd >= 0) {
      existing.monthlyBudgetUsd = patch.monthlyBudgetUsd;
    }
    if (typeof patch.rpmLimit === "number" && patch.rpmLimit > 0) {
      existing.rpmLimit = patch.rpmLimit;
    }
    if (typeof patch.dailyTokenLimit === "number" && patch.dailyTokenLimit >= 0) {
      existing.dailyTokenLimit = patch.dailyTokenLimit;
    }
    if (typeof patch.enabled === "boolean") {
      existing.enabled = patch.enabled;
    }
    return existing;
  }

  authenticate(authHeader: string | undefined): TeamConfig {
    const token = extractBearerToken(authHeader);
    if (!token) {
      throw new GatewayError(
        "Missing or invalid Authorization header. Provide 'Authorization: Bearer <team_api_key>'.",
        {
          statusCode: 401,
          errorType: "invalid_request_error",
          code: "invalid_api_key",
          retryable: false,
        },
      );
    }

    const candidateHash = hashApiKey(token);
    const teams = this.teamsProvider();
    const matched = teams.find(
      (team) => team.enabled && timingSafeEqualHex(candidateHash, team.apiKeyHash),
    );

    if (!matched) {
      throw new GatewayError("Invalid API key provided.", {
        statusCode: 401,
        errorType: "invalid_request_error",
        code: "invalid_api_key",
        retryable: false,
      });
    }

    return matched;
  }

  authenticateAdmin(authHeader: string | undefined): void {
    const adminKey = (process.env.ADMIN_API_KEY ?? "").trim();
    if (!adminKey) {
      throw new GatewayError(
        "Admin endpoints require ADMIN_API_KEY to be configured on the server.",
        {
          statusCode: 500,
          errorType: "server_error",
          code: "missing_admin_key",
          retryable: false,
        },
      );
    }

    const token = extractBearerToken(authHeader);
    if (!token) {
      throw new GatewayError(
        "Missing or invalid Authorization header. Provide 'Authorization: Bearer <admin_api_key>'.",
        {
          statusCode: 401,
          errorType: "invalid_request_error",
          code: "invalid_api_key",
          retryable: false,
        },
      );
    }

    if (!timingSafeEqualHex(hashApiKey(token), hashApiKey(adminKey))) {
      throw new GatewayError("Invalid admin API key provided.", {
        statusCode: 401,
        errorType: "invalid_request_error",
        code: "invalid_api_key",
        retryable: false,
      });
    }
  }
}
