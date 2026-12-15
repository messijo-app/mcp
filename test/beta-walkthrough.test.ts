import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { UsageSignal } from "../src/usage-window";
import { app } from "./app";
import { activeIntrospection, doubles, inactiveIntrospection, installDoubles, resetDoubles } from "./doubles";
import { GRANT_EXTENSION, MCP_RESOURCE, signMcpToken, TEST_ENV } from "./helpers";

beforeAll(() => { installDoubles(); });
afterEach(() => { vi.restoreAllMocks(); });

// Match the synthetic examples in the API delegated-route suite and the guide.
// This tests SDK negotiation and the Worker. Live OAuth remains a release gate.
it.each([true, false])("reviews unread mentions with shared context = %s", async shared => {
  resetDoubles();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const token = await signMcpToken({ grant: { organization_ids: ["org-1"] } });
  doubles().introspection = () => {
    const state = activeIntrospection();
    Object.assign(state[GRANT_EXTENSION] as object, { organization_ids: ["org-1"] });
    return state;
  };
  const routes: Record<string, object> = {
    "/api/orgs": { orgs: [{ id: "org-1", name: "Example Studio" }] },
    "/api/orgs/org-1/keywords": { keywords: [{ id: "kw-1", value: "Northstar" }] },
    "/api/orgs/org-1/keywords/kw-1/events?status=unread": {
      keyword_events: [{ is_read: false, snippet: "Does Northstar support team plans?" }],
    },
  };
  doubles().rest = ({ path }) => routes[path] ? { status: 200, body: routes[path] } : { status: 404, body: null };
  const logs: string[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args.join(" ")); });
  }
  const signals: UsageSignal[] = [];
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({ record: async (signal: UsageSignal) => { signals.push(signal); } }),
  };
  const env: Env = {
    ...TEST_ENV,
    ENVIRONMENT: "staging",
    WORKFLOW_DISABLED: "false",
    USAGE: namespace as unknown as NonNullable<Env["USAGE"]>,
    INTROSPECTION_CACHE_TTL_SECONDS: "0",
  };
  const client = new Client({ name: "beta-smoke", version: "1" }, {
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  const headers: Record<string, string> = { authorization: "Bearer " + token };
  if (shared) headers.traceparent = "00-00112233445566778899aabbccddeeff-1234567890abcdef-01";
  const transport = new StreamableHTTPClientTransport(new URL(MCP_RESOURCE), {
    requestInit: { headers },
    fetch: async (url, init) => app.request(String(url), init, env),
  });
  try {
    await client.connect(transport);
    expect((await client.listTools()).tools).toHaveLength(7);
    const list = async (name: string, args = {}) => {
      const reply = await client.callTool({ name, arguments: { action: "list", ...args } });
      expect(reply.isError).toBe(false);
      return (reply.structuredContent as { body: Record<string, { id: string }[]> }).body;
    };
    const { orgs } = await list("organizations");
    expect(orgs).toEqual([{ id: "org-1", name: "Example Studio" }]);
    const organization_id = orgs![0]!.id;
    const { keywords } = await list("keywords", { organization_id });
    expect(keywords).toEqual([{ id: "kw-1", value: "Northstar" }]);
    const result = await list("keyword_events", {
      organization_id, keyword_id: keywords![0]!.id, params: { status: "unread" },
    });
    expect(result.keyword_events).toEqual([{ is_read: false, snippet: "Does Northstar support team plans?" }]);
    expect(signals.map(s => s.action)).toEqual(["organizations.list", "keywords.list", "keyword_events.list"]);
    expect(new Set(signals.map(s => s.contributor)).size).toBe(1);
    expect(signals[0]!.group).not.toBe(signals[1]!.group);
    expect(signals[1]!.group).toBe(signals[2]!.group);
    const traces = doubles().seen.rest.map(r => r.traceparent?.split("-")[1]);
    expect(new Set(traces).size).toBe(shared ? 1 : 3);
    for (const id of traces) {
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      if (shared) expect(id).toBe("00112233445566778899aabbccddeeff");
      expect(JSON.stringify(signals)).not.toContain(id!);
    }
    const hidden = await client.callTool({ name: "keywords", arguments: { action: "list", organization_id: "org-2" } });
    expect(hidden).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    doubles().introspection = inactiveIntrospection;
    await expect(client.listTools()).rejects.toThrow();
    expect(doubles().seen.rest.map(r => r.method)).toEqual(["GET", "GET", "GET", "GET"]);
    expect(signals).toHaveLength(3);
    expect(logs.join("")).not.toMatch(/mcp\.|contributor|group|keywords\.list/);
    expect(logs.join("") + JSON.stringify(signals)).not.toMatch(/Example Studio|Northstar|org-[12]|kw-1|user-1|grant-1|claude/);
  } finally {
    await client.close();
  }
});
