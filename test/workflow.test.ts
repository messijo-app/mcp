import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetIntrospectionCache } from "../src/auth/introspection";
import { resetJwksCache } from "../src/auth/jwks";
import { Invocation, traceContext } from "../src/workflow";
import { app } from "./app";
import { doubles, installDoubles, resetDoubles } from "./doubles";
import { signMcpToken, TEST_ENV, toolCallRequest, toolsListRequest } from "./helpers";

const trace = "1234567890abcdef1234567890abcdef";
const http = `00-${trace}-1234567890abcdef-01`;
const meta = `00-${trace}-aaaaaaaaaaaaaaaa-00`;
const env = {
  ...TEST_ENV, ENVIRONMENT: "staging" as const,
  VERSION: { id: "build-a", tag: "", timestamp: "" },
};
let token: string;
let lines: string[];
let failSink: boolean;
const logs = (event: string) => lines.map(line => JSON.parse(line)).filter(e => e.event === event);
const usage = () => logs("mcp.usage");

beforeAll(() => { installDoubles(); });
beforeEach(async () => {
  resetDoubles();
  resetIntrospectionCache();
  resetJwksCache();
  lines = [];
  failSink = false;
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(line => {
      if (failSink && String(line).includes("mcp.usage")) throw new Error("CANARY");
      lines.push(line);
    });
  }
  token = await signMcpToken();
});
afterEach(() => { vi.restoreAllMocks(); });

async function send(body: unknown, traceparent?: string, bindings = env) {
  return app.request("/mcp?secret=CANARY", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`, "cf-ray": "CANARY", baggage: "CANARY",
      ...(traceparent === undefined ? {} : { traceparent }),
    },
    body: JSON.stringify(body),
  }, bindings);
}

function list(org = "org-1", id = 1) {
  return toolCallRequest("keywords", { action: "list", organization_id: org }, id);
}

it("counts SDK and handler rejection once, without unbounded labels or non-tool calls", async () => {
  await send(toolsListRequest());
  await send(toolCallRequest("CANARY", { action: "list" }));
  await send(toolCallRequest("keywords", { action: "CANARY" }));
  await send(toolCallRequest("keywords", { action: "list" }));
  await send(toolCallRequest("keywords", { action: "list", organization_id: 42 }));
  expect(usage().map(e => [e.tool, e.action, e.outcome])).toEqual([
    ["unknown", "unknown", "validation"], ["keywords", "unknown", "validation"],
    ["keywords", "list", "validation"], ["keywords", "list", "validation"],
  ]);
  expect(doubles().counts.rest).toBe(0);
  expect(lines.join("")).not.toContain("CANARY");
});

it("propagates one parent across exchange and read retry, even when API spans are sampled out", async () => {
  doubles().rest = () => ({ status: doubles().counts.rest === 1 ? 403 : 200, body: { text: "CANARY" } });
  const req = list();
  await send({ ...req, params: { ...req.params, _meta: { traceparent: meta, baggage: "CANARY" } } }, http);
  expect(usage()).toHaveLength(1);
  const [call] = usage();
  expect(call).toMatchObject({
    version: 1, environment: "staging", release: "build-a", source: "mcp", trace_id: trace,
    parent_span_id: "aaaaaaaaaaaaaaaa", sampled: false, retries: 1, outcome: "ok",
    org_key: expect.stringMatching(/^[0-9a-f]{32}$/),
  });
  expect(call.duration_ms).toBeGreaterThanOrEqual(0);
  expect(call.started_at_ms).toBeLessThanOrEqual(Date.now());
  expect(call.call_id).not.toBe(call.request_id);
  const downstream = [...doubles().seen.exchange, ...doubles().seen.rest];
  expect(downstream).toHaveLength(4);
  expect(doubles().seen.introspect[0]?.marker).toBe("1");
  for (const request of downstream) {
    expect(request.traceparent).toBe(`00-${trace}-${call.span_id}-00`);
    expect(request.requestId).toBe(call.request_id);
    expect(request.marker).toBe("1");
    expect(request.baggage).toBeUndefined();
  }
  expect(lines.join("")).not.toMatch(/CANARY|org-1|grant-1|user-1|claude|Bearer|Basic|https:/);
});

it("keeps separate spans and call IDs even in one batch and never keys guessed organizations", async () => {
  await send([list("org-1", 1), list("org-2", 2), list("CANARY", 3)], http);
  const calls = usage();
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map(e => e.call_id)).size).toBe(3);
  expect(new Set(calls.map(e => e.span_id)).size).toBe(3);
  expect(new Set(calls.map(e => e.request_id)).size).toBe(1);
  expect(new Set(calls.map(e => e.grant_key)).size).toBe(1);
  expect(new Set(calls.map(e => e.org_key)).size).toBe(3);
  expect(calls.filter(e => e.org_key === null)).toHaveLength(1);
  expect(calls.every(e => e.source === "http" && e.trace_id === trace)).toBe(true);
  expect(lines.join("")).not.toContain("CANARY");
});

it("classifies exchange, API and transport failures without exporting customer data", async () => {
  doubles().exchange = () => ({ status: 400, body: { error: "CANARY" } });
  await send(list());
  resetDoubles();
  doubles().rest = () => ({ status: 404, body: { text: "CANARY" } });
  await send(toolCallRequest("lenses", {
    action: "create", organization_id: "org-1", keyword_id: "CANARY",
    params: { name: "CANARY", prompt: "CANARY", enabled: true },
  }));
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input).startsWith(TEST_ENV.REST_API_BASE_URL)) throw new Error("CANARY");
    return original(input, init);
  });
  await send(list());
  expect(usage().map(e => [e.outcome, e.retries, e.org_key])).toEqual([
    ["exchange", 0, null], ["rest_404", 0, null], ["transport", 1, null],
  ]);
  expect(lines.join("")).not.toMatch(/CANARY|org-1|grant-1|user-1|claude|Bearer|Basic|https:/);
});

it("isolates malformed or contradictory parents without altering the tool result", async () => {
  for (const bad of ["", null, 0, "CANARY", http.toUpperCase(), http.replace(trace, "0".repeat(32)),
    http.replace("1234567890abcdef-01", "0000000000000000-01"), http + ", " + meta]) {
    expect(traceContext(http, bad).source).toBe("invalid");
  }
  const req = list();
  await send({ ...req, params: { ...req.params, _meta: { traceparent: meta.replace(trace, "b".repeat(32)) } } }, http);
  await send(req, "CANARY");
  await send(req);
  expect(usage().map(e => e.source)).toEqual(["conflict", "invalid", "local"]);
  expect(usage().every(e => e.outcome === "ok" && e.parent_span_id === null && e.trace_id !== trace)).toBe(true);
  expect(new Set(usage().map(e => e.trace_id)).size).toBe(3);
});

it("degrades to counts without keys, detects a failed sink and can switch collection off", async () => {
  await send(list(), undefined, { ...env, WORKFLOW_HMAC_KEY: undefined });
  expect(usage()[0].grant_key).toBeUndefined();
  expect(logs("mcp.partition_unavailable")).toHaveLength(1);
  await send(list(), undefined, { ...env, WORKFLOW_DISABLED: "true" });
  expect(usage()).toHaveLength(1);
  failSink = true;
  const response = await send(list());
  expect(await response.json()).toMatchObject({ result: { isError: false } });
  expect(logs("mcp.dropped")[0].call_id).toBe(logs("mcp.started")[1].call_id);
  expect(lines.join("")).not.toContain("CANARY");
});

it("rejects ambiguous batch IDs before a write can run under another tool span", async () => {
  const write = toolCallRequest("keywords", { action: "delete", organization_id: "org-1", id: "kw-1" }, 1);
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
  for (const second of [list(), cancel]) {
    expect((await send([write, second])).status).toBe(400);
  }
  expect(doubles().counts.exchange).toBe(0);
  expect(doubles().counts.rest).toBe(0);
  expect(logs("mcp.started")).toHaveLength(0);
});

it("separates pseudonyms at UTC midnight and on secret rotation", async () => {
  const now = vi.spyOn(Date, "now");
  const grant = {
    grant_id: "g", original_client_id: "c", organization_ids: ["org-1"],
    resource: env.MCP_RESOURCE_URL, user_id: "u", effective_scopes: ["messijo:read"],
  };
  for (const [ms, secret] of [[0, "a"], [1, "a"], [1, "b"]] as const) {
    now.mockReturnValue(Date.UTC(2026, 11, 11, 23, 59, 59, 999) + ms);
    const call = new Invocation({ ...env, WORKFLOW_HMAC_KEY: secret.repeat(32) }, "test", grant, undefined, list().params);
    call.restResult(200, "org-1");
    await call.finish();
  }
  now.mockRestore();
  for (const field of ["grant_key", "client_key", "org_key"]) {
    expect(new Set(usage().map(e => e[field])).size).toBe(3);
  }
});
