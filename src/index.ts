import { Hono } from "hono";
import { WebStandardStreamableHTTPServerTransport as StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { AppEnv } from "./auth/middleware";
import { configMiddleware, mcpAuthMiddleware } from "./auth/middleware";
import { DelegationContext } from "./delegation/exchange";
import { buildMcpServer } from "./mcp/server";
import { observeCalls, type Invocation } from "./workflow";
import { logEvent } from "./log";
import { scheduled } from "./usage-export";

export { UsageCollector } from "./usage-collector";

const app = new Hono<AppEnv>();

app.use("*", configMiddleware);

/** Health route. */
app.get("/", (c) => c.json({ ok: true, service: "mcp-worker" }));

/**
 * RFC 9728 protected-resource metadata so MCP clients can discover the
 * authorization server from the resource. Unauthenticated by design.
 */
app.get("/.well-known/oauth-protected-resource", (c) => {
  const config = c.get("config");
  return c.json({
    resource: config.mcpResourceUrl,
    authorization_servers: [config.authBaseUrl],
  });
});

/**
 * Stateless Streamable HTTP MCP endpoint. Each request is authenticated
 * independently (local JWKS verification + introspection) and gets a fresh
 * McpServer + transport pair; no `mcp-session-id` is ever issued.
 */
app.on(["POST", "GET", "DELETE"], "/mcp", mcpAuthMiddleware, async (c) => {
  if (c.req.method !== "POST") {
    // Stateless mode: no server-initiated streams (GET) and no sessions to
    // terminate (DELETE).
    return c.json(
      { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null },
      405,
      { allow: "POST" },
    );
  }

  // The SDK dispatches a batch concurrently and keys responses by RPC ID.
  // Refuse ambiguous batches before any call (especially a write) can run.
  let parsedBody: unknown;
  if (c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json") {
    try {
      parsedBody = await c.req.json();
    } catch {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }, 400);
    }
    if (Array.isArray(parsedBody)) {
      const requests = parsedBody.filter(m => typeof m?.method === "string" && m.id != null);
      const ids = new Set(requests.map(m => m.id));
      const ambiguous = ids.size !== requests.length ||
        parsedBody.some(m => m?.method === "notifications/cancelled" && ids.has(m.params?.requestId));
      if (ambiguous) {
        return c.json({
          jsonrpc: "2.0", id: null,
          error: { code: -32600, message: "Batch request IDs must be unique and cannot be cancelled in the same batch." },
        }, 400);
      }
    }
  }

  const config = c.get("config");
  const auth = c.get("auth");
  const requestId = c.get("requestId");

  const delegation = new DelegationContext(config, auth.claims, auth.grant, auth.token);
  const calls = new Map<string | number, Invocation>();
  const server = buildMcpServer(delegation, calls);

  try {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    // The test harness can call app.request without an execution context.
    let ctx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try { ctx = c.executionCtx; } catch { /* No background work in direct requests. */ }
    observeCalls(transport, calls, c.env, requestId, auth.grant, c.req.header("traceparent"),
      ctx?.waitUntil.bind(ctx));
    const response = await transport.handleRequest(c.req.raw, { parsedBody });

    logEvent("info", "mcp_request", {
      requestId,
      outcome: response.ok ? "ok" : "rejected",
    });

    // Release per-request SDK state after the response is produced
    // (per the SDK's stateless-mode guidance). Failures here are
    // inconsequential cleanup errors. When no ExecutionContext is
    // available (e.g. direct app.request() in tests), close inline.
    const cleanup = Promise.resolve(transport.close()).then(() => server.close()).catch(() => {});
    try { ctx?.waitUntil(cleanup); } catch { /* Cleanup is already running. */ }

    return response;
  } catch {
    logEvent("error", "mcp_request", {
      requestId,
      outcome: "transport_error",
    });
    return c.json(
      {
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal error handling MCP request.",
        },
        id: null,
      },
      500,
    );
  }
});

export default Object.assign(app, { scheduled });
