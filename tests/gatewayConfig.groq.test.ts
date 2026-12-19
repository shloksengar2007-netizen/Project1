import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadGatewayYaml } from "../src/gatewayConfig.js";

test("loadGatewayYaml preserves Groq provider route targets", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gateway-config-"));
  const file = path.join(dir, "gateway.yaml");
  try {
    writeFileSync(
      file,
      [
        "routes:",
        "  gpt-4o-mini:",
        "    - provider: groq",
        "      model: openai/gpt-oss-120b",
        "    - provider: openai",
        "      model: gpt-4o-mini",
        "",
      ].join("\n"),
      "utf8",
    );

    const config = loadGatewayYaml(file);
    assert.deepEqual(config.routes?.["gpt-4o-mini"], [
      { provider: "groq", model: "openai/gpt-oss-120b" },
      { provider: "openai", model: "gpt-4o-mini" },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
