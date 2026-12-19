import assert from "node:assert/strict";
import test from "node:test";
import { hashApiKey, loadTeamsConfig } from "../src/auth/apiKeys.js";

test("loadTeamsConfig loads hashed team credentials from GATEWAY_TEAMS_JSON", () => {
  const previous = process.env.GATEWAY_TEAMS_JSON;
  try {
    process.env.GATEWAY_TEAMS_JSON = JSON.stringify([
      {
        id: "env-team",
        name: "Environment Team",
        api_key_hash: hashApiKey("a-long-test-team-key"),
        rpm_limit: 25,
        monthly_budget_usd: 12,
        daily_token_limit: 1000,
        enabled: true,
      },
    ]);

    const teams = loadTeamsConfig("/path/that/does/not/exist/teams.yaml");
    assert.equal(teams.length, 1);
    assert.deepEqual(teams[0], {
      id: "env-team",
      name: "Environment Team",
      apiKeyHash: hashApiKey("a-long-test-team-key"),
      rpmLimit: 25,
      monthlyBudgetUsd: 12,
      dailyTokenLimit: 1000,
      enabled: true,
    });
  } finally {
    if (previous === undefined) delete process.env.GATEWAY_TEAMS_JSON;
    else process.env.GATEWAY_TEAMS_JSON = previous;
  }
});

test("loadTeamsConfig lets environment team entries override YAML entries by id", () => {
  const previous = process.env.GATEWAY_TEAMS_JSON;
  try {
    process.env.GATEWAY_TEAMS_JSON = JSON.stringify([
      {
        id: "same-team",
        name: "Updated Team",
        api_key_hash: hashApiKey("replacement-test-key"),
        rpm_limit: 10,
      },
    ]);

    const teams = loadTeamsConfig("/path/that/does/not/exist/teams.yaml");
    assert.equal(teams[0]?.id, "same-team");
    assert.equal(teams[0]?.name, "Updated Team");
    assert.equal(teams[0]?.rpmLimit, 10);
  } finally {
    if (previous === undefined) delete process.env.GATEWAY_TEAMS_JSON;
    else process.env.GATEWAY_TEAMS_JSON = previous;
  }
});
