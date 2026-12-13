import type { Invocation } from "../workflow";
import type { DelegationContext, ExchangeError } from "./exchange";

export interface RestCallOptions {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  /** Mutations are never retried; reads may retry once on transport failure. */
  isMutation: boolean;
  invocation?: Invocation;
}

export interface RestResult {
  status: number;
  body: unknown;
}

export class RestTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestTransportError";
  }
}

export type RestDelegate = (
  ctx: DelegationContext,
  options: RestCallOptions,
) => Promise<RestResult>;

/**
 * Perform a delegated REST call with the exchanged `worker_backend` token.
 *
 * - The MCP access token is never sent to the REST API (token isolation).
 * - On REST 401/403: drop cached credentials and introspection. Only
 *   reads re-authenticate and retry once. Mutations are never replayed.
 * - On transport failure: reads retry at most once; mutations never retry.
 * - Non-2xx responses (402 quota, 404 hidden, 422 validation) are returned
 *   faithfully with the API's own payload.
 */
export async function restCall(
  ctx: DelegationContext,
  options: RestCallOptions,
): Promise<RestResult> {
  for (let attempt = 0; ; attempt++) {
    const token = await ctx.getBackendToken(options.invocation);
    let result: RestResult;
    try {
      result = await performFetch(ctx, token, options);
    } catch (error) {
      if (!(error instanceof RestTransportError) || options.isMutation || attempt > 0) throw error;
      options.invocation?.retry();
      continue;
    }
    if (result.status !== 401 && result.status !== 403) return result;
    ctx.dropCredentials();
    // No pre-execution guarantee across intermediaries, even for 401/403.
    if (options.isMutation || attempt > 0) return result;
    options.invocation?.retry();
  }
}

async function performFetch(
  ctx: DelegationContext,
  backendToken: string,
  options: RestCallOptions,
): Promise<RestResult> {
  const url = new URL(options.path, ctxRestBase(ctx));
  if (options.query !== undefined) {
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
  }

  const headers: Record<string, string> = {
    "x-messijo-mcp": "1",
    ...options.invocation?.headers,
    authorization: `Bearer ${backendToken}`,
    accept: "application/json",
  };
  const hasBody = options.body !== undefined && options.method !== "GET" && options.method !== "DELETE";
  if (hasBody) headers["content-type"] = "application/json";

  try {
    const response = await fetch(url.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      method: options.method,
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
    });
    return { status: response.status, body: await parseBody(response) };
  } catch {
    throw new RestTransportError("REST transport failure");
  }
}

function ctxRestBase(ctx: DelegationContext): string {
  return ctx.restBaseUrl;
}

async function parseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export type { ExchangeError };
