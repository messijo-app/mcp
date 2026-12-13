import { assert, test } from "vitest";
import { report } from "../scripts/workflow-report.mjs";

const hex = n => n.toString(16).padStart(32, "0");

function call(i, changes = {}) {
  return {
    version: 1, event: "mcp.usage", environment: "staging", call_id: i, request_id: hex(i),
    source: "http", trace_id: hex(10), span_id: hex(i).slice(-16), sampled: true,
    grant_key: hex(1), client_key: hex(2), org_key: hex(3), tool: "keywords", action: "list",
    started_at_ms: i * 1000, duration_ms: 1, retries: 0, outcome: "ok", ...changes,
  };
}

test("known five calls, two groups, one pair occurrence, repeated steps and duplicate deliveries", () => {
  const events = { tool: "keyword_events" };
  const repeated = call(2, events);
  const r = report([
    call(4, { ...events, action: "totals", retries: 1, source: "mcp" }),
    call(5, { trace_id: hex(11) }), repeated, call(1), repeated, call(3, events),
    { event: "mcp.started", call_id: 1 },
    {
      event: "mcp.api.span", status: 200, operation: "MessijoWeb.KeywordController.index",
      route_policy: "allowed", organization: "allowed", request_id: hex(1), trace_id: hex(10),
      parent_span_id: hex(1).slice(-16),
    },
  ]);
  assert.strictEqual(r.invocations, 5);
  assert.strictEqual(r.duplicates, 1);
  assert.strictEqual(r.retries, 1);
  assert.strictEqual(r.linked_rest_successes, 1);
  assert.strictEqual(r.client.groups, 2);
  assert.strictEqual(r.client.singletons, 1);
  assert.strictEqual(r.client.pairs.length, 3);
  assert.deepEqual(r.client.pairs.find(p => p.pair === "keyword_events.list + keyword_events.totals"),
    { pair: "keyword_events.list + keyword_events.totals", groups: 1, share: 0.5 });
  assert.strictEqual(r.client.sequences["keywords.list → keyword_events.list → keyword_events.list → keyword_events.totals"], 1);
  assert.strictEqual(r.grouping_coverage, 1);
});

test("shared trace never joins another partition or a different simultaneous conversation", () => {
  const r = report([{}, { environment: "production" }, { client_key: hex(4) },
    { grant_key: hex(5) }, { org_key: hex(6) }, { trace_id: hex(7) },
    { tool: "organizations", org_key: null }, { org_key: null }, { grant_key: null }, { client_key: null },
  ].map((overrides, index) => call(index + 1, { started_at_ms: 1, ...overrides })));
  assert.strictEqual(r.client.groups, 6);
  assert.strictEqual(r.discovery_client.groups, 1);
  assert.strictEqual(r.counts_only, 3);
  assert.strictEqual(r.grouping_coverage, 0.7);
});

test("local and rejected contexts use inactivity since the last completion, independently of sampling", () => {
  const records = [
    call(1, { source: "local", duration_ms: 5000 }),
    call(2, { source: "conflict", tool: "keyword_events", sampled: false }),
    call(3, { source: "invalid", started_at_ms: 305999 }),
    call(4, { source: "local", started_at_ms: 606000 }),
    call(5, { source: "local", started_at_ms: 606000 }),
    call(6, { source: "local", tool: "organizations", org_key: null }),
  ];
  const r = report(records);
  assert.strictEqual(r.sampled_successes, 5);
  assert.strictEqual(r.estimated.groups, 2);
  assert.strictEqual(r.estimated.calls, 5);
  assert.strictEqual(r.estimated.sequences["(keyword_events.list | keywords.list) → keywords.list"], 1);
  assert.strictEqual(r.estimated.overlapping_blocks["keywords.list | keywords.list"], 1);
  assert.strictEqual(r.discovery_estimated.groups, 1);
  assert.strictEqual(report(records, 60_000).estimated.groups, 3);
  assert.strictEqual(report(records, 600_000).estimated.groups, 1);
  assert.throws(() => report([], 0));
});

test("delivery gaps and unassigned outcomes are visible without printing raw data", () => {
  const r = report([
    { event: "mcp.started", call_id: 9 }, { event: "mcp.dropped", call_id: 9 },
    call(1, { tool: "CANARY", outcome: "CANARY", source: "CANARY" }),
    call(2, { org_key: null, outcome: "rest_404" }),
    call(3, { tool: "me", action: "me", outcome: "exchange", org_key: null }),
  ]);
  assert.deepEqual(r.delivery, { reported_drops: 1, unmatched_starts: 1 });
  assert.strictEqual(r.counts_only, 2);
  assert.strictEqual(r.outcomes.rest_404, 1);
  assert.strictEqual(r.discovery_client.all_included_calls_succeeded, 0);
  assert.ok(!JSON.stringify(r).includes("CANARY"));
});

test("exchange or partial authorization evidence cannot substitute for linked REST work", () => {
  const c = call(1);
  const span = {
    event: "mcp.api.span", request_id: c.request_id, trace_id: c.trace_id,
    parent_span_id: c.span_id, status: 200, operation: "MessijoWeb.KeywordController.index",
  };
  const r = report([c, { ...span, operation: "exchange" }, { ...span, route_policy: "allowed" },
    call(2, { org_key: null, outcome: "rest_404" })]);
  assert.strictEqual(r.sampled_successes, 1);
  assert.strictEqual(r.linked_rest_successes, 0);
  assert.strictEqual(r.scoped_success_rate, 0.5);
});
