import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { GrantContext } from "./auth/introspection";
import type { Env } from "./env";
import { findRoute } from "./mcp/route-table";
import { USAGE_OBJECT, WINDOW_MS } from "./usage-window";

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

/** Separate from diagnostic trace context. Nothing here is logged or retried. */
async function recordUsage(env: Env, grant: GrantContext, org: string | null, action: string) {
  const { WORKFLOW_HMAC_KEY: secret, ENVIRONMENT: environment, USAGE } = env;
  if (env.WORKFLOW_DISABLED !== "false" || !USAGE || !secret || secret.length < 32 ||
      (environment !== "production" && environment !== "staging") ||
      !grant.user_id || !grant.grant_id || !grant.original_client_id) return;

  const window = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  async function token(kind: string, ...parts: (string | null)[]) {
    const payload = JSON.stringify(["usage-v2", environment, window, kind, ...parts]);
    const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
    return hex(new Uint8Array(mac, 0, 16));
  }
  const [keyTag, account, group] = await Promise.all([
    token("window"), token("account", grant.user_id),
    token("group", grant.user_id, grant.grant_id, grant.original_client_id, org),
  ]);
  // The common prefix changes each window. Never mix two signing keys in one tally.
  const contributor = keyTag + account;
  await USAGE.get(USAGE.idFromName(USAGE_OBJECT)).record({ window, group, contributor, action });
}

export class Invocation {
  private readonly span = hex(crypto.getRandomValues(new Uint8Array(8)));
  private readonly trace;
  private readonly route;
  // undefined = unconfirmed, null = operation has no organization.
  private organization?: string | null;

  constructor(
    private readonly env: Env,
    private readonly requestId: string,
    private readonly grant: GrantContext,
    httpParent?: string,
    params?: Record<string, unknown>,
  ) {
    const action = (params?.arguments as { action?: unknown })?.action;
    if (typeof params?.name === "string" && typeof action === "string") {
      this.route = findRoute(params.name, action);
    }
    this.trace = traceContext(httpParent, (params?._meta as { traceparent?: unknown })?.traceparent);
  }

  get headers() {
    return {
      "x-request-id": this.requestId,
      traceparent: `00-${this.trace.trace_id}-${this.span}-${this.trace.sampled ? "01" : "00"}`,
    };
  }

  restResult(status: number, org?: string) {
    if (!this.route || !(status >= 200 && status < 300)) return;
    if (!this.route.pathParams.includes("organization_id")) this.organization = null;
    else if (org && this.grant.organization_ids.includes(org)) this.organization = org;
  }

  async finish() {
    if (!this.route || this.organization === undefined) return;
    const { tool, action } = this.route;
    const org = this.organization;
    this.organization = undefined;
    try {
      await recordUsage(this.env, this.grant, org, tool + "." + action);
    } catch {
      // Analytics is best effort. Do not log RPC errors, signals or per-call drop markers.
    }
  }
}

/**
 * Match calls and responses at the SDK boundary. RPC IDs stay request-local
 * even when dispatch interleaves for JSON-RPC batches.
 */
export function observeCalls(
  transport: WebStandardStreamableHTTPServerTransport,
  calls: Map<string | number, Invocation>,
  env: Env,
  requestId: string,
  grant: GrantContext,
  httpParent?: string,
  waitUntil?: (work: Promise<void>) => void,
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
        if ("result" in message && !message.result.isError && env.WORKFLOW_DISABLED === "false") {
          const work = call.finish();
          if (!waitUntil) await work;
          else {
            try { waitUntil(work); } catch { /* Never fail the tool on scheduler failure. */ }
          }
        }
      }
    }
    return send(message, options);
  };
}
