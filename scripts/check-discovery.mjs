// Non-authenticated release probe. Never follows redirects, prints headers,
// submits an OAuth form or reads credentials.
import assert from "node:assert/strict";

const target = process.argv[2];
assert(["staging", "production"].includes(target), "Use staging or production");
const extended = process.argv[3] === "--extended";
assert(!extended || target === "staging", "Extended probes are staging-only");
const domain = target === "staging" ? "staging.messijo.com" : "messijo.com";
const worker = "https://mcp." + domain;
const issuer = "https://auth." + domain;
const resource = worker + "/mcp";
const metadata = worker + "/.well-known/oauth-protected-resource";
const jwks = issuer + "/.well-known/jwks.json";

// Report only bounded failure classes, never raw error messages or certificates.
function connectionFailure(error) {
  if (error?.name === "TimeoutError") return "timeout";
  switch (error?.cause?.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "DNS lookup failed";
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "TLS certificate hostname mismatch";
    case "CERT_HAS_EXPIRED":
      return "TLS certificate expired";
    default:
      return "unreachable";
  }
}

async function probe(label, url, status, validate, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(10000) });
    if (response.status !== status || !await validate(response)) throw Error();
    console.log(label, status, "pass");
  } catch (error) {
    console.error(label, response?.status ?? connectionFailure(error), "fail");
    process.exitCode = 1;
  }
}

console.log(target, new Date().toISOString());
await Promise.all([
  probe("health", worker, 200, async res => (await res.json()).ok === true),
  probe("challenge", resource, 401, res =>
    res.headers.get("www-authenticate")?.includes('Bearer resource_metadata="' + metadata + '"'), { method: "POST" }),
  probe("resource", metadata, 200, async res => {
    const doc = await res.json();
    return doc.resource === resource && doc.authorization_servers?.length === 1 &&
      doc.authorization_servers[0] === issuer;
  }),
  probe("issuer", issuer + "/.well-known/oauth-authorization-server", 200, async res => {
    const doc = await res.json();
    return doc.issuer === issuer && doc.jwks_uri === jwks &&
      doc.authorization_endpoint === issuer + "/oauth/authorize" &&
      doc.token_endpoint === issuer + "/oauth/token" &&
      doc.code_challenge_methods_supported?.includes("S256") &&
      doc.client_id_metadata_document_supported === true &&
      doc.token_endpoint_auth_methods_supported?.includes("none");
  }),
  probe("keys", jwks, 200, async res => {
    const { keys } = await res.json();
    return Array.isArray(keys) && keys.length > 0 && keys.every(k =>
      k.kid && k.use === "sig" && k.kty === "RSA" && k.alg === "RS256" && k.n && k.e &&
      !["d", "p", "q", "dp", "dq", "qi", "oth"].some(field => field in k));
  }),
]);

if (extended) {
  const { checkStaging } = await import("./check-staging.mjs");
  await checkStaging({ probe, resource, metadata, issuer });
}
