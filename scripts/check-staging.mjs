// Invoked by check-discovery.mjs staging --extended. No account, grant or session required.
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { restDigest } from "./release-inputs.mjs";

export async function checkStaging({ probe, resource, metadata, issuer }) {
  const dashboard = "https://app.staging.messijo.com";
  const consent = issuer + "/oauth/consent/transactions/synthetic";
  const challenge = res => res.status === 401 && !res.headers.has("mcp-session-id") &&
    res.headers.get("www-authenticate") === 'Bearer resource_metadata="' + metadata + '"';
  const missing = async res => challenge(res) && (await res.json()).error === "missing_bearer";
  const rpc = (method, params = {}, headers = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const preflight = origin => ({
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type",
    },
  });
  const includes = (res, header, value) =>
    res.headers.get(header)?.toLowerCase().split(/\s*,\s*/).includes(value);

  await Promise.all([
    probe("REST contract", "https://api.staging.messijo.com/openapi.json", 200, async res =>
      createHash("sha256").update(new Uint8Array(await res.arrayBuffer())).digest("hex") === restDigest),
    probe("GET without token", resource, 401, missing),
    probe("tools/list without token", resource, 401, missing, rpc("tools/list")),
    probe("tools/call without token", resource, 401, missing,
      rpc("tools/call", { name: "organizations", arguments: { action: "list" } })),
    probe("invalid bearer", resource, 401, async res => challenge(res) && (await res.json()).error === "invalid_token",
      rpc("tools/list", {}, { authorization: "Bearer synthetic-invalid" })),
    probe("consent without login", consent, 401, async res =>
      res.headers.get("access-control-allow-origin") === dashboard && (await res.json()).error === "invalid_token",
      { headers: { origin: dashboard } }),
    probe("dashboard preflight", consent + "/decision", 204, res =>
      res.headers.get("access-control-allow-origin") === dashboard &&
      includes(res, "vary", "origin") && includes(res, "access-control-allow-methods", "post") &&
      ["authorization", "content-type"].every(h => includes(res, "access-control-allow-headers", h)),
      preflight(dashboard)),
    probe("other origin preflight", consent + "/decision", 403, res =>
      !res.headers.has("access-control-allow-origin"), preflight("https://client.invalid")),
  ]);

  // Use the SDK's own initialize request and check both the wire response and the client error.
  const client = new Client({ name: "messijo-staging-check", version: "1" });
  let challenged = false;
  let rejected = false;
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (url, init) => {
      const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(10000) });
      challenged = challenge(res);
      return res;
    },
  });
  try {
    await client.connect(transport);
  } catch (error) {
    rejected = error instanceof StreamableHTTPError && error.code === 401;
  } finally {
    await client.close();
  }
  if (challenged && rejected) console.log("SDK initialize without token 401 pass");
  else {
    console.error("SDK initialize without token fail");
    process.exitCode = 1;
  }
}
