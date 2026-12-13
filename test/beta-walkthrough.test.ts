import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { app } from "./app";
import { activeIntrospection, doubles, inactiveIntrospection, installDoubles, resetDoubles } from "./doubles";
import { GRANT_EXTENSION, MCP_RESOURCE, signMcpToken, TEST_ENV } from "./helpers";

beforeAll(() => { installDoubles(); });
afterEach(() => { vi.restoreAllMocks(); });

// Match the synthetic examples in the API delegated-route suite and the guide.
// This tests SDK negotiation and the Worker. Live OAuth remains a release gate.
it.each([true, false])("reviews unread mentions with shared context = %s", async shared => {
  resetDoubles();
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
  vi.spyOn(console, "log").mockImplementation(line => { logs.push(line); });
  const client = new Client({ name: "beta-smoke", version: "1" }, {
    jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
  });
  const headers: Record<string, string> = { authorization: "Bearer " + token };
  if (shared) headers.traceparent = "00-00112233445566778899aabbccddeeff-1234567890abcdef-01";
  const transport = new StreamableHTTPClientTransport(new URL(MCP_RESOURCE), {
    requestInit: { headers },
    fetch: async (url, init) => app.request(String(url), init, { ...TEST_ENV, INTROSPECTION_CACHE_TTL_SECONDS: "0" }),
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
    const calls = logs.map(line => JSON.parse(line)).filter(e => e.event === "mcp.usage");
    expect(calls.map(e => e.tool)).toEqual(["organizations", "keywords", "keyword_events"]);
    expect(calls[0].org_key).toBeNull();
    expect(calls[1].org_key).toBeTruthy();
    expect(calls[1].org_key).toBe(calls[2].org_key);
    expect(new Set(calls.map(c => c.trace_id)).size).toBe(shared ? 1 : 3);
    expect(logs.join("")).not.toMatch(/Example Studio|Northstar|org-1|kw-1/);
    const hidden = await client.callTool({ name: "keywords", arguments: { action: "list", organization_id: "org-2" } });
    expect(hidden).toMatchObject({ isError: true, structuredContent: { status: 404 } });
    doubles().introspection = inactiveIntrospection;
    await expect(client.listTools()).rejects.toThrow();
    expect(doubles().seen.rest.map(r => r.method)).toEqual(["GET", "GET", "GET", "GET"]);
  } finally {
    await client.close();
  }
});
