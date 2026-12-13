import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { GrantContext } from "./auth/introspection";
import type { Env } from "./env";
import { logEvent } from "./log";
import { findRoute, ROUTE_TABLE } from "./mcp/route-table";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function parseParent(value: unknown) {
  if (typeof value !== "string" || value.length !== 55) return;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-(00|01)$/.exec(value);
  if (!match || /^0+$/.test(match[1]!) || /^0+$/.test(match[2]!)) return;
  return { trace_id: match[1]!, parent_span_id: match[2]!, sampled: match[3] === "01" };
}

export function traceContext(http: string | undefined, meta: unknown) {
  const header = parseParent(http);
  const mcp = parseParent(meta);
  const conflict = header && mcp && header.trace_id !== mcp.trace_id;
  const invalid = (http !== undefined && !header) || (meta !== undefined && !mcp);
  const parent = mcp ?? header;
  if (parent && !conflict && !invalid) {
    return { ...parent, source: mcp ? "mcp" : "http" };
  }
  return {
    trace_id: hex(crypto.getRandomValues(new Uint8Array(16))),
    parent_span_id: null,
    sampled: true,
    source: conflict ? "conflict" : invalid ? "invalid" : "local",
  };
}

async function partition(env: Env, start: number, grant: GrantContext, org?: string) {
  const secret = env.WORKFLOW_HMAC_KEY;
  if (!secret || secret.length < 32) return {};
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const day = new Date(start).toISOString().slice(0, 10);
  async function digest(kind: string, value: string) {
    const payload = JSON.stringify(["v1", env.ENVIRONMENT, day, kind, value]);
    const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
    return hex(new Uint8Array(mac, 0, 16));
  }
  return {
    grant_key: await digest("grant", grant.grant_id),
    client_key: await digest("client", grant.original_client_id),
    org_key: org ? await digest("org", org) : null,
  };
}

type Failure = "exchange" | "transport" | "internal";

/** One per authenticated tools/call. Never retain raw arguments or the result. */
export class Invocation {
  private readonly start = Date.now();
  private readonly id = crypto.randomUUID();
  private readonly span = hex(crypto.getRandomValues(new Uint8Array(8)));
  private readonly trace;
  private readonly tool;
  private readonly action;
  private readonly scoped;
  private org?: string;
  private retries = 0;
  private outcome = "validation";

  constructor(
    private readonly env: Env,
    private readonly requestId: string,
    private readonly grant: GrantContext,
    http: string | undefined,
    params?: Record<string, unknown>,
  ) {
    const name = params?.name;
    const action = (params?.arguments as { action?: unknown } | undefined)?.action;
    this.tool = typeof name === "string" && ROUTE_TABLE.some(r => r.tool === name) ? name : "unknown";
    const route = typeof action === "string" ? findRoute(this.tool, action) : undefined;
    this.action = route?.action ?? "unknown";
    this.scoped = route?.pathParams.includes("organization_id") ?? false;
    this.trace = traceContext(http, (params?._meta as { traceparent?: unknown })?.traceparent);
    if (env.WORKFLOW_DISABLED !== "true") {
      logEvent("info", "mcp.started", { call_id: this.id });
    }
  }

  get headers() {
    return {
      "x-request-id": this.requestId,
      traceparent: `00-${this.trace.trace_id}-${this.span}-${this.trace.sampled ? "01" : "00"}`,
    };
  }

  retry() { this.retries++; }
  failed(failure: Failure) { this.outcome = failure; }

  restResult(status: number, org?: string) {
    if (status >= 200 && status < 300) {
      this.outcome = "ok";
      // Only a successful scoped route and the introspected selection together
      // authorize an organization key. An argument alone is never sufficient.
      if (this.scoped && org && this.grant.organization_ids.includes(org)) this.org = org;
    } else {
      this.outcome = [401, 402, 403, 404, 422, 429].includes(status) ? `rest_${status}` : "rest_error";
    }
  }

  async finish() {
    if (this.env.WORKFLOW_DISABLED === "true") return;
    const duration = Math.max(0, Date.now() - this.start);
    const fields = {
      version: 1,
      environment: this.env.ENVIRONMENT ?? "local",
      release: this.env.VERSION?.id ?? "local",
      call_id: this.id,
      request_id: this.requestId,
      span_id: this.span,
      ...this.trace,
      started_at_ms: this.start,
      duration_ms: duration,
      tool: this.tool,
      action: this.action,
      outcome: this.outcome,
      retries: this.retries,
    };
    try {
      const keys = await partition(this.env, this.start, this.grant, this.org);
      if (!keys.grant_key) logEvent("warn", "mcp.partition_unavailable");
      // A single terminal record is also the manual tool span. Unsampled
      // traces still have a terminal record, independent of API span export.
      console.log(JSON.stringify({ event: "mcp.usage", ...fields, ...keys }));
    } catch {
      logEvent("error", "mcp.dropped", { call_id: this.id });
    }
  }
}

/**
 * Observe the public SDK transport boundary after connect. A tool callback
 * alone cannot see unknown tools or Zod rejections. RPC ids stay request-local
 * and are never exported. Dispatch can interleave for JSON-RPC batches.
 */
export function observeCalls(
  transport: WebStandardStreamableHTTPServerTransport,
  calls: Map<string | number, Invocation>,
  env: Env,
  requestId: string,
  grant: GrantContext,
  httpParent?: string,
) {
  const dispatch = transport.onmessage!;
  const send = transport.send.bind(transport);
  transport.onmessage = (message, extra) => {
    if ("method" in message && message.method === "tools/call" && "id" in message) {
      calls.set(message.id, new Invocation(env, requestId, grant, httpParent, message.params));
    }
    dispatch(message, extra);
  };
  transport.send = async (message, options) => {
    if (("result" in message || "error" in message) && message.id != null) {
      const call = calls.get(message.id);
      if (call) {
        calls.delete(message.id);
        await call.finish();
      }
    }
    return send(message, options);
  };
}
