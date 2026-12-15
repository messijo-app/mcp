// Run in a separate Node process. Every request is handled by this in-memory stub.
import assert from "node:assert/strict";

const id = "0".repeat(26) + "1b5bf8";
const prefix = "https://api.cloudflare.com/client/v4/accounts/" + id + "/r2/buckets";
process.env.CLOUDFLARE_ACCOUNT_ID = id;
process.env.CLOUDFLARE_API_TOKEN = "synthetic";
const buckets = new Map();
const writes = [];
let exposed = false;
let forbidden = false;
globalThis.fetch = async (url, { method, headers, body }) => {
  assert(url.startsWith(prefix));
  assert.equal(headers.Authorization, "Bearer synthetic");
  const [name, ...bits] = url.slice(prefix.length + 1).split("/");
  const route = bits.join("/");
  const ok = result => Response.json({ success: true, result });
  if (forbidden) return Response.json({ errors: [{ code: 10000 }] }, { status: 403 });
  if (method !== "GET") writes.push(method);
  if (method === "POST") {
    const bucket = JSON.parse(body);
    assert(!buckets.has(bucket.name));
    buckets.set(bucket.name, { rules: [{ id: "abort", enabled: true, abortMultipartUploadsTransition: {} }] });
    return ok(bucket);
  }
  if (!buckets.has(name)) return Response.json({ errors: [{ code: 10006 }] }, { status: 404 });
  if (route === "domains/managed") return ok({ enabled: exposed });
  if (route === "domains/custom") return ok({ domains: [] });
  if (route === "lifecycle") {
    if (method === "PUT") buckets.set(name, JSON.parse(body));
    return ok(buckets.get(name));
  }
  assert.equal(route, "");
  return ok({ name });
};

process.argv = ["node", "scripts/report-buckets.mjs", "--create"];
console.log("Simulating Cloudflare R2 offline");
await import("../scripts/report-buckets.mjs?create");
assert.equal(buckets.size, 2);
for (const { rules } of buckets.values()) {
  assert.equal(rules.length, 2);
  assert.equal(rules[0].id, "abort");
  assert.equal(rules[1].deleteObjectsTransition.condition.maxAge, 63_072_000);
}
await import("../scripts/report-buckets.mjs?repeat");
exposed = true;
await assert.rejects(import("../scripts/report-buckets.mjs?exposed"), /public access/);
exposed = false;
buckets.get("messijo-mcp-reports-staging").rules.pop();
await assert.rejects(import("../scripts/report-buckets.mjs?other"), /whole-bucket expiry/);
forbidden = true;
await assert.rejects(import("../scripts/report-buckets.mjs?forbidden"), /HTTP 403/);
forbidden = false;
buckets.clear();
process.argv.pop();
await assert.rejects(import("../scripts/report-buckets.mjs?check"), /Missing bucket/);
assert.deepEqual(writes, ["POST", "PUT", "POST", "PUT"]);
console.log("Offline provisioning checks passed.");
