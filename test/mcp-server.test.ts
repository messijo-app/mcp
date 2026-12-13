import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { keywordCreate as createKeyword, keywordUpdate as updateKeyword } from "./action-examples";
import { app } from "./app";
import {
  initializeRequest,
  postMcp,
  rpcBody,
  signMcpToken,
  TEST_ENV,
  toolCallRequest,
  toolResult,
  toolsListRequest,
} from "./helpers";
import { doubles, installDoubles, resetDoubles } from "./doubles";
import { resetIntrospectionCache } from "../src/auth/introspection";
import { resetJwksCache } from "../src/auth/jwks";

beforeAll(() => {
  installDoubles();
});

beforeEach(() => {
  resetDoubles();
  resetIntrospectionCache();
  resetJwksCache();
});

describe("health and metadata routes", () => {
  it("serves a health route at /", async () => {
    const response = await app.request("/", undefined, TEST_ENV);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, service: "mcp-worker" });
  });

  it("publishes /.well-known/oauth-protected-resource without authentication", async () => {
    const response = await app.request(
      "/.well-known/oauth-protected-resource",
      undefined,
      TEST_ENV,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe("https://mcp.test/mcp");
    expect(body.authorization_servers).toEqual(["https://auth.test"]);
  });
});

describe("stateless MCP endpoint at /mcp", () => {
  it("completes an initialize round trip without issuing mcp-session-id", async () => {
    const token = await signMcpToken();
    const response = await postMcp(app, token, initializeRequest());
    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const body = await rpcBody(response);
    const result = body.result as { protocolVersion: string; serverInfo: { name: string } };
    expect(result.serverInfo.name).toBe("messijo-mcp-worker");
  });

  it("rejects unauthenticated requests with 401 before touching upstreams", async () => {
    const response = await postMcp(app, null, initializeRequest());
    expect(response.status).toBe(401);
    expect(doubles().counts.introspect).toBe(0);
    expect(doubles().counts.rest).toBe(0);
  });

  it("rejects GET and DELETE on /mcp with 405 (stateless mode)", async () => {
    const token = await signMcpToken();
    const getResponse = await postMcp(app, token, {}, "GET");
    expect(getResponse.status).toBe(405);
    const deleteResponse = await postMcp(app, token, {}, "DELETE");
    expect(deleteResponse.status).toBe(405);
  });

  it("lists exactly the seven first-release tools", async () => {
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolsListRequest());
    expect(response.status).toBe(200);
    const body = await rpcBody(response);
    const tools = (body.result as { tools: { name: string; description: string }[] }).tools.map(
      (tool) => tool.name,
    );
    expect(tools.sort()).toEqual(
      [
        "me",
        "organizations",
        "keywords",
        "keyword_events",
        "lenses",
        "lens_results",
        "stats",
      ].sort(),
    );
  });
});

describe("tool calls", () => {
  it("me delegates to GET /api/users/current and returns the API payload", async () => {
    doubles().rest = (request) => {
      expect(request.method).toBe("GET");
      expect(request.path).toBe("/api/users/current");
      return { status: 200, body: { id: "user-1", email: "user@example.com", name: "Test", isAdmin: false } };
    };
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolCallRequest("me", { action: "me" }));
    const body = await rpcBody(response);
    const result = toolResult(body);
    expect(result?.status).toBe(200);
    expect(result?.body).toEqual({ id: "user-1", email: "user@example.com", name: "Test", isAdmin: false });
    expect(result?.isError).toBe(false);
  });

  it("organizations.list delegates to GET /api/orgs with live names", async () => {
    doubles().rest = (request) => {
      expect(request.path).toBe("/api/orgs");
      return {
        status: 200,
        body: { orgs: [{ id: "org-1", name: "Acme" }, { id: "org-2", name: "Globex" }] },
      };
    };
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolCallRequest("organizations", { action: "list" }));
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(200);
    expect((result?.body as { orgs: { name: string }[] }).orgs[0]!.name).toBe("Acme");
  });

  it("requires organization_id before making any REST call", async () => {
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolCallRequest("keywords", { action: "list" }));
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(result?.status).toBe(400);
    expect(doubles().counts.rest).toBe(0);
    expect(doubles().counts.exchange).toBe(0);
  });

  it("requires id for actions with a resource id path parameter", async () => {
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", { action: "get", organization_id: "org-1" }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(result?.status).toBe(400);
    expect(doubles().counts.rest).toBe(0);
  });

  const missingNestedIdCases: { tool: string; args: Record<string, unknown>; missing: string }[] = [
    { tool: "keyword_events", args: { action: "list", organization_id: "org-1" }, missing: "keyword_id" },
    { tool: "lenses", args: { action: "list", organization_id: "org-1" }, missing: "keyword_id" },
    { tool: "lens_results", args: { action: "list", organization_id: "org-1" }, missing: "keyword_id" },
    {
      tool: "lens_results",
      args: { action: "list", organization_id: "org-1", keyword_id: "kw-1" },
      missing: "lens_id",
    },
  ];

  for (const { tool, args, missing } of missingNestedIdCases) {
    it(`rejects ${tool} without ${missing} before any exchange or REST call`, async () => {
      const token = await signMcpToken();
      const response = await postMcp(app, token, toolCallRequest(tool, args));
      const result = toolResult(await rpcBody(response));
      expect(result?.isError).toBe(true);
      expect(result?.status).toBe(400);
      expect(JSON.stringify(result?.body)).toContain(missing);
      expect(doubles().counts.exchange).toBe(0);
      expect(doubles().counts.rest).toBe(0);
    });
  }

  it("URL-encodes path identifiers containing reserved characters", async () => {
    doubles().rest = (request) => {
      expect(request.path).toBe(
        "/api/orgs/org-1/keywords/kw-1/lenses/lens%2Fwith%20spaces%3F/results",
      );
      return { status: 200, body: { lens_results: [] } };
    };
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("lens_results", {
        action: "list",
        organization_id: "org-1",
        keyword_id: "kw-1",
        lens_id: "lens/with spaces?",
      }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(200);
  });

  it("rejects non-scalar params at the tool level without REST calls", async () => {
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", {
        action: "list",
        organization_id: "org-1",
        params: { filter: { nested: "object" } },
      }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(result?.status).toBe(400);
    expect(doubles().counts.rest).toBe(0);
  });

  it("rejects unknown actions without REST calls", async () => {
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", { action: "explode", organization_id: "org-1" }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(doubles().counts.rest).toBe(0);
    expect(doubles().counts.exchange).toBe(0);
  });

  it("encodes the documented scalar filters on event reads", async () => {
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keyword_events", {
        action: "list",
        organization_id: "org-1",
        keyword_id: "kw-1",
        params: { page: "2", per_page: 10, status: "unread", platform: "all" },
      }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(200);
    const url = new URL(doubles().seen.rest[0]!.path, "https://example.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page: "2", per_page: "10", status: "unread", platform: "all",
    });
  });

  it.each([
    ["create", createKeyword, 201],
    ["update", updateKeyword, 200],
    // Keep the structured pair in sync with WorkerDelegationRoutesTest on the API.
    ["create", {
      ...createKeyword, value: "synthetic", platforms: ["lobsters"],
      parts: [{ value: "test", is_whole_word: true, qualifier: "not" }],
      ignored_users: [{ name: "example", platform: "lobsters" }],
    }, 201],
    ["update", {
      is_whole_word: false, parts: [{ is_whole_word: false }], platforms: ["bluesky"],
      ignored_users: [{ name: "changed", platform: "bluesky" }],
    }, 200],
    ["create", { ...createKeyword, value: "🌱".repeat(32) }, 201],
    ["create", { ...createKeyword, type: "simple", parts: [], platforms: [] }, 201],
    ["update", { is_whole_word: true, parts: [], ignored_users: [], platforms: [] }, 200],
  ] as const)("passes typed keyword %s params through unchanged", async (action, params, status) => {
    const body = { id: "kw-1", ...params, read_events: 1, unread_events: 2 };
    doubles().rest = () => ({ status, body });
    const response = await postMcp(app, await signMcpToken(), toolCallRequest("keywords", {
      action, organization_id: "org-1", ...(action === "update" && { id: "kw-1" }), params,
    }));
    expect(toolResult(await rpcBody(response))).toEqual({ isError: false, status, body });
    expect(doubles().seen.rest).toHaveLength(1);
    expect(JSON.parse(String(doubles().seen.rest[0]!.body))).toEqual(params);
  });

  it.each([
    ["keywords", "create", { term: "x" }, "value"],
    ["keywords", "create", { ...createKeyword, value: "🌱".repeat(33) }, "value"],
    ["keywords", "create", { ...createKeyword, parts: [{}] }, "parts"],
    ["keywords", "create", { ...createKeyword, parts: Array(5).fill(createKeyword.parts[0]) }, "parts"],
    ["keywords", "create", { ...createKeyword, ignored_users: ["x"] }, "ignored_users"],
    ["keywords", "create", { ...createKeyword, platforms: ["all"] }, "platforms"],
    ["keywords", "create", { ...createKeyword, ignored_users: null }, "ignored_users"],
    ["keywords", "update", { ...updateKeyword, platforms: "bluesky" }, "platforms"],
    ["keywords", "update", { ...updateKeyword, parts: [{ value: "bar" }] }, "parts"],
    ["keywords", "update", { ...updateKeyword, ignored_users: [{ name: "", platform: "x" }] }, "ignored_users"],
    ["keywords", "update", { ...updateKeyword, value: "new" }, "value"],
    ["keywords", "delete", { force: true }, "force"],
    ["keyword_events", "list", { status: { nested: "read" } }, "status"],
    ["keyword_events", "full_events", { per_page: [12] }, "per_page"],
    ["keyword_events", "list", { page: 10001 }, "page"],
    ["keyword_events", "mark_all_read", { include_lenses: "false" }, "include_lenses"],
    ["keyword_events", "update_status", { status: "all" }, "status"],
    ["lenses", "create", { enabled: false, name: "valid" }, "prompt"],
    ["lenses", "update", { enabled: 1, name: "valid", prompt: "prompt" }, "enabled"],
    ["lens_results", "list", { status: ["unread"] }, "status"],
  ] as const)("rejects invalid %s.%s params %j before exchange", async (tool, action, params, field) => {
    const response = await postMcp(app, await signMcpToken(), toolCallRequest(tool, {
      action, organization_id: "org-1", keyword_id: "kw-1", lens_id: "lens-1", id: "id", params,
    }));
    const result = toolResult(await rpcBody(response));
    expect(result).toMatchObject({ isError: true, status: 400 });
    expect(JSON.stringify(result?.body)).toContain(field);
    expect(doubles().counts.exchange).toBe(0);
    expect(doubles().counts.rest).toBe(0);
  });

  it.each([
    ["keywords", "lenses"],
    ["keyword_events", "full"],
    ["keyword_events", "totals"],
    ["lens_results", "totals"],
    ["lens_results", "pending"],
  ] as const)("rejects %s.get when id selects the %s route", async (tool, id) => {
    const response = await postMcp(app, await signMcpToken(), toolCallRequest(tool, {
      action: "get", organization_id: "org-1", keyword_id: "kw-1", lens_id: "lens-1", id,
    }));
    expect(toolResult(await rpcBody(response))).toMatchObject({ isError: true, status: 400 });
    expect(doubles().counts.exchange).toBe(0);
    expect(doubles().counts.rest).toBe(0);
  });

  it.each(["keyword_events", "lens_results"])("rejects an item id on %s.mark_all_read", async tool => {
    const response = await postMcp(app, await signMcpToken(), toolCallRequest(tool, {
      action: "mark_all_read", organization_id: "org-1", keyword_id: "kw-1", lens_id: "lens-1",
      id: "item-1", params: tool === "keyword_events" ? { include_lenses: false } : {},
    }));
    expect(toolResult(await rpcBody(response))).toMatchObject({ isError: true, status: 400 });
    expect(doubles().counts.exchange).toBe(0);
    expect(doubles().counts.rest).toBe(0);
  });

  it("rejects a dot segment before URL normalization can change the route", async () => {
    const response = await postMcp(app, await signMcpToken(), toolCallRequest("keywords", {
      action: "delete", organization_id: "org-1", id: "..",
    }));
    expect(toolResult(await rpcBody(response))).toMatchObject({ isError: true, status: 400 });
    expect(doubles().counts.exchange).toBe(0);
  });

  it("surfaces a mutating tool description as non-idempotent", async () => {
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolsListRequest());
    const body = await rpcBody(response);
    const tools = (body.result as { tools: { name: string; description: string }[] }).tools;
    const keywords = tools.find((tool) => tool.name === "keywords");
    expect(keywords?.description).toMatch(/non-idempotent/i);
  });
});

describe("faithful backend error surfacing", () => {
  it("surfaces 402 quota errors with the API's payload", async () => {
    doubles().rest = () => ({
      status: 402,
      body: { error: "quota_exceeded", detail: "keyword limit reached" },
    });
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", { action: "create", organization_id: "org-1", params: createKeyword }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(402);
    expect(result?.body).toEqual({ error: "quota_exceeded", detail: "keyword limit reached" });
    expect(result?.isError).toBe(true);
  });

  it("surfaces 404 hidden routes without editorializing", async () => {
    doubles().rest = () => ({ status: 404, body: { error: "not_found" } });
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("organizations", { action: "get", organization_id: "org-9" }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(404);
    expect(result?.body).toEqual({ error: "not_found" });
    expect(JSON.stringify(result)).not.toMatch(/inaccessible|unselected|denied/i);
  });

  it("surfaces 422 validation errors and never retries the mutation", async () => {
    let restCalls = 0;
    doubles().rest = () => {
      restCalls += 1;
      return { status: 422, body: { errors: { parts: ["is invalid"] } } };
    };
    const token = await signMcpToken();
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", { action: "update", organization_id: "org-1", id: "kw-1", params: updateKeyword }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(422);
    expect(restCalls).toBe(1);
  });

  it("surfaces a read-only grant's scope failure from the backend untouched", async () => {
    doubles().rest = () => ({ status: 403, body: { error: "insufficient_scope" } });
    const token = await signMcpToken({ grant: { effective_scopes: ["messijo:read"] } });
    const response = await postMcp(
      app,
      token,
      toolCallRequest("keywords", { action: "delete", organization_id: "org-1", id: "kw-1" }),
    );
    const result = toolResult(await rpcBody(response));
    expect(result?.status).toBe(403);
    expect(result?.body).toEqual({ error: "insufficient_scope" });
  });
});

describe("exchange failure surfacing", () => {
  it("maps a 400 invalid_target exchange rejection to 500 with the operator message", async () => {
    doubles().exchange = () => ({
      status: 400,
      body: { error: "invalid_target", error_description: "resource mismatch" },
    });
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolCallRequest("me", { action: "me" }));
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(result?.status).toBe(500);
    expect(result?.body).toMatchObject({ failure: "exchange_invalid_target" });
    expect(JSON.stringify(result)).toMatch(/misconfiguration/i);
    // No retry storm: a single exchange attempt, no REST calls.
    expect(doubles().counts.exchange).toBe(1);
    expect(doubles().counts.rest).toBe(0);
  });

  it("keeps mapping a 400 invalid_grant exchange rejection to 401", async () => {
    doubles().exchange = () => ({
      status: 400,
      body: { error: "invalid_grant", error_description: "subject token revoked" },
    });
    const token = await signMcpToken();
    const response = await postMcp(app, token, toolCallRequest("me", { action: "me" }));
    const result = toolResult(await rpcBody(response));
    expect(result?.isError).toBe(true);
    expect(result?.status).toBe(401);
    expect(result?.body).toMatchObject({ failure: "exchange_invalid_grant" });
    expect(JSON.stringify(result)).toMatch(/revoke|re-authorize/i);
    expect(doubles().counts.exchange).toBe(1);
    expect(doubles().counts.rest).toBe(0);
  });
});
