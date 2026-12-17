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

  constructor(teams?: TeamConfig[] | (() => TeamConfig[])) {
    if (Array.isArray(teams)) {
      this.teamsProvider = () => teams;
    } else if (typeof teams === "function") {
      this.teamsProvider = teams;
    } else {
      this.teamsProvider = () => loadTeamsConfig();
    }
  }

  getTeams(): TeamConfig[] {
    return this.teamsProvider();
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
