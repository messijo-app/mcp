import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { resetIntrospectionCache, type GrantContext } from "../src/auth/introspection";
import { resetJwksCache } from "../src/auth/jwks";
import type { Env } from "../src/env";
import { UsageWindow, type UsageSignal } from "../src/usage-window";
import { Invocation, traceContext } from "../src/workflow";
import { app } from "./app";
import { activeIntrospection, doubles, installDoubles, resetDoubles } from "./doubles";
import { GRANT_CONTEXT_KEY, signMcpToken, TEST_ENV, toolCallRequest, toolsListRequest } from "./helpers";

const trace = "1234567890abcdef1234567890abcdef";
const http = `00-${trace}-1234567890abcdef-01`;
const meta = `00-${trace}-aaaaaaaaaaaaaaaa-00`;
const interval = 5 * 60_000;
const digest = /^[a-f0-9]{32}$/;
const record = vi.fn<(signal: UsageSignal) => Promise<void>>();
const idFromName = vi.fn((name: string) => ({ name }));
const get = vi.fn((_id: { name: string }) => ({ record }));
const env: Env = {
  ...TEST_ENV,
  ENVIRONMENT: "staging",
  WORKFLOW_DISABLED: "false",
  USAGE: { idFromName, get } as unknown as NonNullable<Env["USAGE"]>,
};
const signals = () => record.mock.calls.map(([signal]) => signal);
let token: string;
let lines: string[];

beforeAll(() => { installDoubles(); });
beforeEach(async () => {
  resetDoubles();
  resetIntrospectionCache();
  resetJwksCache();
  lines = [];
  record.mockReset().mockResolvedValue(undefined);
  idFromName.mockClear();
  get.mockClear();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args.join(" ")); });
  }
  token = await signMcpToken();
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(lines.join("")).not.toMatch(/mcp\.|CANARY|org-1|grant-1|user-1|claude|Bearer|Basic|https:/);
});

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

it("skips non-tool calls and SDK and handler rejections", async () => {
  await send(toolsListRequest());
  await send(toolCallRequest("CANARY", { action: "list" }));
  await send(toolCallRequest("keywords", { action: "CANARY" }));
  await send(toolCallRequest("keywords", { action: "list" }));
  await send(toolCallRequest("keywords", { action: "list", organization_id: 42 }));
  expect(record).not.toHaveBeenCalled();
  expect(doubles().counts.rest).toBe(0);
});

it("propagates one parent across exchange and read retry, even when API spans are sampled out", async () => {
  doubles().rest = () => ({ status: doubles().counts.rest === 1 ? 403 : 200, body: { text: "CANARY" } });
  const req = list();
  await send({ ...req, params: { ...req.params, _meta: { traceparent: meta, baggage: "CANARY" } } }, http);
  expect(idFromName).toHaveBeenCalledWith("weekly-v1");
  expect(get).toHaveBeenCalledWith({ name: "weekly-v1" });
  expect(record.mock.calls).toStrictEqual([[{
    window: expect.any(Number),
    contributor: expect.stringMatching(/^[a-f0-9]{64}$/),
    group: expect.stringMatching(digest),
    action: "keywords.list",
  }]]);
  const signal = signals()[0]!;
  expect(signal.window % interval).toBe(0);
  expect(signal.contributor).not.toBe(signal.group);
  const downstream = [...doubles().seen.exchange, ...doubles().seen.rest];
  expect(downstream).toHaveLength(4);
  const { traceparent, requestId } = downstream[0]!;
  expect(traceparent).toMatch(new RegExp(`^00-${trace}-[0-9a-f]{16}-00$`));
  expect(traceparent).not.toBe(meta);
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(doubles().seen.introspect[0]?.marker).toBe("1");
  for (const request of downstream) {
    expect(request.traceparent).toBe(traceparent);
    expect(request.requestId).toBe(requestId);
    expect(request.marker).toBe("1");
    expect(request.baggage).toBeUndefined();
  }
  const projection = JSON.stringify(signal);
  for (const value of [trace, traceparent!.split("-")[2]!, requestId!, "CANARY", token, env.WORKFLOW_HMAC_KEY!]) {
    expect(projection).not.toContain(value);
  }
  expect(lines.join("")).not.toContain(signal.contributor);
  expect(lines.join("")).not.toContain(signal.group);
});

it("forwards distinct spans in one batch and skips unselected organizations even on 200", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await send([list("org-1", 1), list("org-2", 2), list("CANARY", 3)], http);
  const requests = doubles().seen.rest;
  expect(requests).toHaveLength(3);
  expect(new Set(requests.map(r => r.requestId)).size).toBe(1);
  expect(new Set(requests.map(r => r.traceparent)).size).toBe(3);
  for (const request of requests) {
    expect(request.traceparent).toMatch(new RegExp(`^00-${trace}-[0-9a-f]{16}-01$`));
  }
  expect(signals().map(s => s.action)).toEqual(["keywords.list", "keywords.list"]);
  expect(new Set(signals().map(s => s.contributor)).size).toBe(1);
  expect(new Set(signals().map(s => s.group)).size).toBe(2);
});

it("counts a single account's repeated workflow once across two grants", async () => {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const window = new UsageWindow(Math.floor(now / interval) * interval);
  record.mockImplementation(async signal => window.accept(signal));
  const events = toolCallRequest("keyword_events", {
    action: "list", organization_id: "org-1", keyword_id: "CANARY",
  });
  for (const grant_id of ["grant-1", "grant-2"]) {
    token = await signMcpToken({ grant: { grant_id } });
    doubles().introspection = () => {
      const response = activeIntrospection();
      Object.assign(response[GRANT_CONTEXT_KEY] as object, { grant_id });
      return response;
    };
    for (const request of [list(), events, events]) {
      const response = await send(request);
      expect(await response.json()).toMatchObject({ result: { isError: false } });
    }
  }
  expect(record).toHaveBeenCalledTimes(6);
  expect(new Set(signals().map(s => s.group)).size).toBe(2);
  // The end of the first grant's sequence must not pair with the start of the second.
  expect(window.totals()).toEqual([
    { action: "keywords.list", next: "", count: 1 },
    { action: "keywords.list", next: "keyword_events.list", count: 1 },
    { action: "keyword_events.list", next: "", count: 1 },
  ]);
});

it("skips exchange, API and transport failures without exporting customer data", async () => {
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
  expect(record).not.toHaveBeenCalled();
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
  const traces = doubles().seen.rest.map(r => r.traceparent?.split("-")[1]);
  expect(new Set(traces).size).toBe(3);
  for (const id of traces) {
    expect(id).toMatch(digest);
    expect(id).not.toBe(trace);
    expect(id).not.toBe("b".repeat(32));
  }
  expect(record).toHaveBeenCalledTimes(3);
});

it("requires explicit enablement, a recognized environment, a strong key and a binding", async () => {
  const overrides: Partial<Env>[] = [
    { WORKFLOW_DISABLED: undefined }, { WORKFLOW_DISABLED: "true" }, { WORKFLOW_DISABLED: "0" },
    { WORKFLOW_DISABLED: "FALSE" }, { WORKFLOW_HMAC_KEY: undefined }, { WORKFLOW_HMAC_KEY: "a".repeat(31) },
    { ENVIRONMENT: undefined }, { ENVIRONMENT: "preview" as Env["ENVIRONMENT"] }, { USAGE: undefined },
  ];
  for (const override of overrides) {
    const response = await send(list(), undefined, { ...env, ...override });
    expect(await response.json()).toMatchObject({ result: { isError: false } });
  }
  expect(record).not.toHaveBeenCalled();
});

it("isolates collector lookup and write failures from successful tool responses", async () => {
  get.mockImplementationOnce(() => { throw new Error("CANARY"); });
  record.mockRejectedValueOnce(new Error("CANARY"));
  for (let i = 0; i < 2; i++) {
    const response = await send(list());
    expect(await response.json()).toMatchObject({ result: { isError: false } });
  }
  expect(record).toHaveBeenCalledTimes(1);
  expect(doubles().counts.rest).toBe(2);
});

it("keeps a successful result when the runtime rejects background work", async () => {
  const pending: Promise<unknown>[] = [];
  const waitUntil = (work: Promise<unknown>) => {
    pending.push(work);
    throw new Error("CANARY");
  };
  const response = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: "Bearer " + token,
    },
    body: JSON.stringify(list()),
  }, env, { waitUntil, passThroughOnException() {}, props: {} });
  await Promise.all(pending);
  expect(await response.json()).toMatchObject({ result: { isError: false } });
  expect(record).toHaveBeenCalledTimes(1);
  expect(doubles().counts.rest).toBe(1);
});

it("rejects ambiguous batch IDs before a write can run under another tool span", async () => {
  const write = toolCallRequest("keywords", { action: "delete", organization_id: "org-1", id: "kw-1" }, 1);
  const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
  for (const second of [list(), cancel]) {
    expect((await send([write, second])).status).toBe(400);
  }
  expect(doubles().counts.exchange).toBe(0);
  expect(doubles().counts.rest).toBe(0);
  expect(record).not.toHaveBeenCalled();
});

const grant: GrantContext = {
  grant_id: "grant-1", original_client_id: "client-1", organization_ids: ["org-1", "org-2"],
  resource: env.MCP_RESOURCE_URL, user_id: "user-1", effective_scopes: ["messijo:read"],
};

it("uses the five-minute UTC completion window and rotates both digests by window, key and environment", async () => {
  const boundary = Date.UTC(2026, 11, 11, 12, 5);
  const now = vi.spyOn(Date, "now");
  for (const [time, overrides] of [
    [boundary - interval, {}],
    [boundary - 1, {}],
    [boundary, {}],
    [boundary, { WORKFLOW_HMAC_KEY: "b".repeat(32) }],
    [boundary, { ENVIRONMENT: "production" }],
  ] as const) {
    now.mockReturnValue(time - 1);
    const call = new Invocation({ ...env, ...overrides }, "CANARY", grant, http, list().params);
    now.mockReturnValue(time);
    call.restResult(200, "org-1");
    await call.finish();
    await call.finish();
  }
  expect(signals().map(s => s.window)).toEqual([boundary - interval, boundary - interval, boundary, boundary, boundary]);
  expect(signals()[0]).toStrictEqual(signals()[1]);
  for (const field of ["contributor", "group"] as const) {
    expect(new Set(signals().map(s => s[field])).size).toBe(4);
  }
});

it("keeps one contributor per user and separates grant, client and organization groups", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  for (const [identity, org] of [
    [grant, "org-1"],
    [{ ...grant, grant_id: "grant-2" }, "org-1"],
    [{ ...grant, original_client_id: "client-2" }, "org-1"],
    [grant, "org-2"],
    [{ ...grant, user_id: "user-2" }, "org-1"],
  ] as const) {
    const call = new Invocation(env, "CANARY", identity, http, list(org).params);
    call.restResult(200, org);
    await call.finish();
  }
  const calls = signals();
  expect(calls).toHaveLength(5);
  expect(new Set(calls.slice(0, 4).map(s => s.contributor)).size).toBe(1);
  expect(calls[4]!.contributor).not.toBe(calls[0]!.contributor);
  expect(new Set(calls.map(s => s.contributor.slice(0, 32))).size).toBe(1);
  expect(new Set(calls.map(s => s.group)).size).toBe(5);
  expect(JSON.stringify(calls)).not.toMatch(/CANARY|org-|grant-|user-|client-/);
});

it("records only known successful actions with confirmed scope", async () => {
  for (const [params, status, org] of [
    [toolCallRequest("keywords", { action: "CANARY" }).params, 200, "org-1"],
    [toolCallRequest("CANARY", { action: "list" }).params, 200, "org-1"],
    [list().params, 200, undefined],
    [list().params, 199, "org-1"],
    [list().params, 300, "org-1"],
    [list().params, 503, "org-1"],
    [toolCallRequest("keywords", { action: "delete", organization_id: "org-1", id: "kw-1" }).params, 204, "org-1"],
  ] as const) {
    const call = new Invocation(env, "CANARY", grant, undefined, params);
    call.restResult(status, org);
    await call.finish();
  }
  expect(signals().map(s => s.action)).toEqual(["keywords.delete"]);
});
