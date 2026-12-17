import assert from "node:assert/strict";
import { describe,it } from "node:test";
import { metricsText,recordUsage } from "../src/observability.js";
describe("observability",()=>{it("exports Prometheus metrics and records token/cost usage",()=>{recordUsage("openai","gpt-4o-mini",12,8,0.00002);const body=metricsText();assert.match(body,/gateway_requests_total/);assert.match(body,/gateway_request_duration_seconds_bucket/);assert.match(body,/gateway_tokens_total/);assert.match(body,/gateway_request_cost_usd_total/);assert.match(body,/direction="input"/);});});
