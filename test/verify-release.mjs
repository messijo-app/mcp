// Run with Node 24 from the Worker checkout. No network or API credentials needed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { unstable_readConfig as readConfig } from "wrangler";
import { validateParams } from "../src/mcp/params.ts";
import { ROUTE_TABLE } from "../src/mcp/route-table.ts";
import { examples } from "./action-examples.ts";
import { restDigest } from "../scripts/release-inputs.mjs";

const api = process.argv[2];
assert(api, "Usage: node test/verify-release.mjs --config-only | /path/to/api [marketing-dist]");
for (const [config, domain, environment, worker] of [
  ["wrangler.staging.jsonc", "staging.messijo.com", "staging", "mcp-staging"],
  ["wrangler.jsonc", "messijo.com", "production", "mcp-prod"],
]) {
  const { name, compatibility_flags, routes, vars, workers_dev, preview_urls, version_metadata, observability,
    durable_objects, migrations, secrets, r2_buckets, triggers } = readConfig({ config });
  assert(compatibility_flags?.includes("durable_object_io_tasks_prevent_eviction"),
    `${config} must protect the five-minute collector timer from idle eviction`);
  assert.deepEqual(triggers.crons, ["15 0 * * MON,TUE"]);
  assert.deepEqual(r2_buckets, [{ binding: "REPORTS", bucket_name: "messijo-mcp-reports-" + (environment === "production" ? "prod" : "staging") }]);
  assert.equal(name, worker, `${config} must target the Worker serving mcp.${domain}`);
  assert.equal(workers_dev, false);
  assert.equal(preview_urls, false);
  assert.equal(version_metadata.binding, "VERSION");
  assert.equal(observability.logs.invocation_logs, false);
  assert.equal(observability.traces.enabled, false);
  assert.deepEqual(durable_objects.bindings, [{ name: "USAGE", class_name: "UsageCollector" }]);
  assert.deepEqual(migrations[0].new_sqlite_classes, ["UsageCollector"]);
  assert.deepEqual(secrets.required, ["MCP_WORKER_CLIENT_SECRET", "WORKFLOW_HMAC_KEY"]);
  assert.equal(vars.WORKFLOW_DISABLED, "false", "Aggregate collection requires explicit opt-in");
  if (environment === "production") {
    assert.equal(observability.enabled, false);
    assert.equal(observability.logs.enabled, false);
  }
  assert.deepEqual(routes, [{ pattern: "mcp." + domain, custom_domain: true }]);
  assert.equal(vars.ENVIRONMENT, environment);
  assert.equal(vars.AUTH_BASE_URL, "https://auth." + domain);
  assert.equal(vars.REST_API_BASE_URL, "https://api." + domain);
  assert.equal(vars.MCP_PUBLIC_BASE_URL, "https://mcp." + domain);
  assert.equal(vars.MCP_RESOURCE_URL, vars.MCP_PUBLIC_BASE_URL + "/mcp");
}
if (api === "--config-only") {
  console.log("Staging and production Worker targets, domains, bindings and collection settings verified.");
  process.exit(0);
}
for (const file of ["mcp-producer-contract-v1", "dashboard-producer-contract-v1", "dependency-proof-contract-v1"]) {
  const path = `test/fixtures/oauth/${file}.json`;
  assert(readFileSync(path).equals(readFileSync(join(api, path))), `Stale fixture: ${path}`);
}
const { api_revision, payload } = JSON.parse(readFileSync("test/fixtures/oauth/mcp-producer-contract-v1.json"));
const bytes = readFileSync(join(api, "priv/static/openapi.json"));
const digest = createHash("sha256").update(bytes).digest("hex");
assert.equal(digest, restDigest);
const { info, paths, components } = JSON.parse(bytes);
assert.equal(info.version, payload.rest_contract_version);

const normalize = path => path.replace(/\{\w+\}/g, "{}");
const jsonRef = body => body?.content?.["application/json"]?.schema.$ref.split("/").pop();
assert.equal(ROUTE_TABLE.length, 28);
assert.equal(new Set(ROUTE_TABLE.map(entry => entry.tool)).size, 7);
assert.deepEqual(ROUTE_TABLE.map(entry => `${entry.tool}.${entry.action}`).sort(), Object.keys(examples).sort());
for (const entry of ROUTE_TABLE) {
  const key = `${entry.tool}.${entry.action}`;
  const policy = payload.route_policy.find(row => row.controller === entry.controller && row.action === entry.policyAction);
  assert.equal(policy?.decision, "allowed", key);
  assert.equal(policy.minimum_scope, entry.minScope, key);
  const { status, response, params } = examples[key];
  assert.deepEqual(validateParams(entry, params ?? {}).data, params ?? {}, key);
  if (key === "me.me") {
    assert.equal(`${entry.method} ${entry.pathTemplate}`, "GET /api/users/current");
    assert.equal(entry.controller, "MessijoWeb.UserController");
    assert.equal(entry.policyAction, "current");
    continue;
  }
  const path = Object.keys(paths).find(candidate => normalize(candidate) === normalize(entry.pathTemplate));
  const operation = paths[path]?.[entry.method.toLowerCase()];
  assert(operation, `No released route for ${key}`);
  const parameters = operation.parameters;
  assert.equal(parameters.filter(p => p.in === "path" && p.required).length, entry.pathParams.length, key);
  if (operation.requestBody) {
    const schema = components.schemas[jsonRef(operation.requestBody)];
    assert.deepEqual(Object.keys(params).sort(), schema.required.slice().sort(), key);
    assert.deepEqual(params, schema.example ?? { status: schema.properties.status.example }, key);
    for (const required of schema.required) {
      const partial = { ...params };
      delete partial[required];
      assert.equal(validateParams(entry, partial).success, false, `${key} requires ${required}`);
    }
  } else {
    const query = parameters.filter(p => p.in === "query");
    assert.deepEqual(Object.keys(params ?? {}).sort(), query.map(p => p.name).sort(), key);
  }
  assert(operation.responses[status], `Unexpected success status for ${key}`);
  assert.equal(jsonRef(operation.responses[status]), response, key);
  if (response) assert(components.schemas[response]?.example, `Missing response example for ${key}`);
}
console.log(`${api_revision}, REST ${info.version} (${digest}): 27 public actions + authenticated me.me, 28 policy checks.`);

// Optional marketing build, checked against the exact same inventory and validators.
const dist = process.argv[3];
if (dist) {
  const read = file => readFileSync(join(dist, file), "utf8");
  const sitemap = read("sitemap.xml");
  const llms = read("llms.txt");
  const full = read("llms-full.txt");
  for (const page of [read("solutions/mcp-server.md"), read("docs/mcp/usage.md"), full]) {
    assert(!/usage telemetry is off/i.test(page), "Usage disclosure still describes collection as off");
    assert(/weekly totals/i.test(page) && /one account/i.test(page)
      && /five-minute window/i.test(page) && /recogniz/i.test(page), "Missing single-account privacy disclosure");
    assert(!/five different accounts|five-account minimum|at least (five|5) accounts/i.test(page),
      "Stale usage minimum in disclosure");
    assert(/private (weekly )?reports[\s\S]*?two years/i.test(page), "Missing private report retention");
  }
  const articles = ["connect", "tools", "usage", "troubleshooting"].map(name => "docs/mcp/" + name);
  for (const path of ["solutions/mcp-server", "docs/mcp", ...articles]) {
    assert(read(path + "/index.html").includes("MCP"), path);
    assert(read(path + ".md").includes("MCP"), path);
    assert(sitemap.includes("https://messijo.com/" + path + "</loc>"), path);
    if (path !== "docs/mcp") assert(llms.includes("/" + path + ".md)"), path);
  }
  const reference = read("docs/mcp/tools.md");
  const published = [...reference.matchAll(/\*\*(Read|Write|Admin)\*\* `([\w.]+)`/g)]
    .map(([, scope, name]) => name + " messijo:" + scope.toLowerCase());
  const expected = ROUTE_TABLE.map(r => r.tool + "." + r.action + " " + r.minScope);
  assert.deepEqual(published.sort(), expected.sort(), "Published actions and minimum scopes");
  const guide = read("docs/mcp/connect.md");
  assert(guide.includes("https://mcp.messijo.com/mcp"));
  for (const action of ["organizations.list", "keywords.list", "keyword_events.list"]) {
    assert(guide.includes(action) && full.includes(action), action);
  }
  for (const [doc, action] of [[guide, "keyword_events.list"], [reference, "keywords.create"]]) {
    const json = doc.match(/```(?:json)?\s*(\{[^]*?\})\s*```/);
    assert(json, action);
    const input = JSON.parse(json[1]);
    const route = ROUTE_TABLE.find(r => r.tool + "." + r.action === action);
    assert(validateParams(route, input.params ?? input).success, action);
  }
  console.log("Marketing build: six routes, machine indexes, scopes and input examples verified.");
}
