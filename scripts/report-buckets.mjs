// One-time operator setup. Run without --create for a read-only deployment check.
// Credentials are scoped to a single account and never passed to the Worker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
const args = process.argv.slice(2);
const create = args.length === 1 && args[0] === "--create";
assert(create || !args.length, "Usage: node scripts/report-buckets.mjs [--create]");
assert(/^[a-f0-9]{26}1b5bf8$/.test(account ?? ""), "Expected the Messijo CLOUDFLARE_ACCOUNT_ID");
assert(token, "Missing CLOUDFLARE_API_TOKEN for R2 administration");
const endpoint = "https://api.cloudflare.com/client/v4/accounts/" + account + "/r2/buckets";
const rule = {
  id: "expire-weekly-reports", enabled: true, conditions: { prefix: "" },
  deleteObjectsTransition: { condition: { type: "Age", maxAge: 730 * 86400 } },
};

async function api(path, method = "GET", body) {
  const result = await fetch(endpoint + path, {
    method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await result.json();
  const code = data.errors?.[0]?.code;
  if (result.status === 404 && code === 10006 && method === "GET" && /^\/[^/]+$/.test(path)) return null;
  if (!result.ok || !data.success) throw new Error(`R2 ${method} ${path} failed (HTTP ${result.status}, code ${code})`);
  return data.result;
}

for (const [suffix, config] of [["staging", "wrangler.staging.jsonc"], ["prod", "wrangler.jsonc"]]) {
  const bucket = "messijo-mcp-reports-" + suffix;
  const { r2_buckets } = JSON.parse(readFileSync(new URL("../" + config, import.meta.url), "utf8"));
  assert.deepEqual(r2_buckets, [{ binding: "REPORTS", bucket_name: bucket }]);
  const path = "/" + bucket;
  const existing = await api(path);
  if (!existing) {
    assert(create, `Missing bucket ${bucket}`);
    const created = await api("", "POST", { name: bucket });
    assert.equal(created.name, bucket);
  }
  const [managed, custom, policy] = await Promise.all([
    api(path + "/domains/managed"), api(path + "/domains/custom"), api(path + "/lifecycle"),
  ]);
  assert.equal(managed.enabled, false, `Disable public access for ${bucket}`);
  assert.equal(custom.domains.length, 0, `Unexpected domain on ${bucket}`);
  let { rules } = policy;
  // Never change retention on a pre-existing bucket. Preserve Cloudflare's
  // default rule for unfinished multipart uploads on a new bucket.
  if (!existing) {
    assert(!rules.some(r => r.deleteObjectsTransition), "Review unexpected existing expiry rules");
    await api(path + "/lifecycle", "PUT", { rules: [...rules, rule] });
    ({ rules } = await api(path + "/lifecycle"));
  }
  const expiry = rules.filter(r => r.enabled && r.deleteObjectsTransition);
  assert(expiry.length === 1 && !expiry[0].conditions?.prefix, `Check whole-bucket expiry for ${bucket}`);
  const condition = expiry[0].deleteObjectsTransition.condition;
  assert(condition.type === "Age" && condition.maxAge === rule.deleteObjectsTransition.condition.maxAge,
    `Check 730-day retention for ${bucket}`);
  console.log(`${bucket} verified private with 730-day expiration.`);
}
