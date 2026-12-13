// Node 24. Process only allowlisted workflow records, never print identifiers.
import { ROUTE_TABLE } from "../src/mcp/route-table.ts";

const routes = new Map(ROUTE_TABLE.map(r => [r.tool + "." + r.action, r]));
const outcomes = new Set([
  "ok", "validation", "exchange", "transport", "internal", "rest_error",
  "rest_401", "rest_402", "rest_403", "rest_404", "rest_422", "rest_429",
]);
const digest = value => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const increment = (counts, label) => counts.set(label, (counts.get(label) ?? 0) + 1);
const rate = (n, total) => total ? n / total : null;
const rank = counts => [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));

function summarize(groups) {
  const pairs = new Map(), sequences = new Map(), outcomes = new Map(), overlaps = new Map();
  let singletons = 0, complete = 0, calls = 0;
  for (const group of groups) {
    if (group.length === 1) singletons++;
    if (group.every(c => c.outcome === "ok")) complete++;
    calls += group.length;
    const labels = [...new Set(group.map(c => c.label))].sort();
    for (const [i, a] of labels.entries()) {
      for (const b of labels.slice(i + 1)) increment(pairs, a + " + " + b);
    }
    // Connected overlapping intervals form a concurrent block. Its members
    // have no asserted order. Equal timestamps are also ambiguous.
    const blocks = [];
    let end = -1, previous = -1;
    for (const c of group) {
      increment(outcomes, c.outcome);
      if (c.start >= end && previous !== c.start) blocks.push([]);
      blocks.at(-1).push(c.label);
      previous = c.start;
      end = Math.max(end, c.end);
    }
    const sequence = blocks.map(block => {
      if (block.length === 1) return block[0];
      const concurrent = block.sort().join(" | ");
      increment(overlaps, concurrent);
      return "(" + concurrent + ")";
    }).join(" → ");
    increment(sequences, sequence);
  }
  return {
    groups: groups.length, singletons, calls, all_included_calls_succeeded: rate(complete, groups.length),
    pairs: rank(pairs).map(([pair, count]) => ({ pair, groups: count, share: count / groups.length })),
    sequences: Object.fromEntries(rank(sequences)),
    overlapping_blocks: Object.fromEntries(rank(overlaps)),
    outcomes: Object.fromEntries(outcomes),
  };
}

export function report(records, windowMs = 300_000) {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) throw Error("Expected positive integer window in ms");
  const calls = new Map(), starts = new Set(), drops = new Set(), spans = new Map();
  const scopedOutcomes = new Map();
  const results = new Map(), sources = new Map(), actions = new Map(), partitions = new Map();
  let duplicates = 0, invalid = 0, retries = 0, sampled = 0, linked = 0, scoped = 0;
  for (const e of records) {
    if (e?.event === "mcp.api.span") {
      // Exchange shares its parent with REST. Match the actual controller
      // operation and authorization checks, even if a retry happened first.
      const key = JSON.stringify([e.request_id, e.trace_id, e.parent_span_id, e.operation]);
      if (!spans.has(key)) spans.set(key, []);
      spans.get(key).push(e);
      continue;
    }
    if (!e?.call_id) continue;
    if (e.event === "mcp.started") starts.add(e.call_id);
    if (e.event === "mcp.dropped") drops.add(e.call_id);
    if (e.event !== "mcp.usage") continue;
    if (e.version !== 1 || !Number.isSafeInteger(e.started_at_ms) || e.started_at_ms < 0 ||
        !Number.isSafeInteger(e.duration_ms) || e.duration_ms < 0) {
      invalid++;
      continue;
    }
    if (calls.has(e.call_id)) duplicates++;
    else calls.set(e.call_id, e);
  }

  for (const e of calls.values()) {
    const route = routes.get(e.tool + "." + e.action);
    const outcome = outcomes.has(e.outcome) ? e.outcome : "unknown";
    const source = ["mcp", "http", "local", "conflict", "invalid"].includes(e.source) ? e.source : "unknown";
    const label = route ? route.tool + "." + route.action : "unknown";
    increment(results, outcome);
    increment(sources, source);
    increment(actions, label);
    if (Number.isSafeInteger(e.retries) && e.retries >= 0) retries += e.retries;
    if (!route) continue;
    const discovery = !route.pathParams.includes("organization_id");
    if (!discovery) {
      increment(scopedOutcomes, outcome);
      scoped++;
    }
    if (e.sampled === true && outcome === "ok") {
      sampled++;
      const operation = route.controller + "." + route.policyAction;
      const key = JSON.stringify([e.request_id, e.trace_id, e.span_id, operation]);
      if (spans.get(key)?.some(s => s.status >= 200 && s.status < 300 &&
        s.route_policy === "allowed" && (discovery || s.organization === "allowed"))) linked++;
    }
    if (!e.environment || !digest(e.grant_key) || !digest(e.client_key)) continue;
    if (!discovery && !digest(e.org_key)) continue;
    const explicit = source === "http" || source === "mcp";
    if (source === "unknown" || (explicit && !digest(e.trace_id))) continue;
    const section = (discovery ? "discovery_" : "") + (explicit ? "client" : "estimated");
    const key = JSON.stringify([section, e.environment, e.grant_key, e.client_key,
      discovery ? null : e.org_key, explicit ? e.trace_id : null]);
    if (!partitions.has(key)) partitions.set(key, { section, explicit, entries: [] });
    partitions.get(key).entries.push({
      label, outcome, start: e.started_at_ms, end: e.started_at_ms + e.duration_ms,
    });
  }

  const groups = { client: [], estimated: [], discovery_client: [], discovery_estimated: [] };
  for (const { section, explicit, entries } of partitions.values()) {
    let end = -1, group;
    for (const c of entries.sort((a, b) => a.start - b.start)) {
      if (!group || (!explicit && c.start - end >= windowMs)) {
        group = [];
        groups[section].push(group);
      }
      group.push(c);
      end = Math.max(end, c.end);
    }
  }
  const summaries = Object.fromEntries(Object.entries(groups).map(([name, g]) => [name, summarize(g)]));
  const grouped = Object.values(summaries).reduce((n, g) => n + g.calls, 0);
  return {
    window_ms: windowMs, invocations: calls.size, duplicates, invalid, retries,
    delivery: { reported_drops: drops.size, unmatched_starts: [...starts].filter(id => !calls.has(id)).length },
    sampled_successes: sampled, linked_rest_successes: linked,
    scoped_outcomes: Object.fromEntries(scopedOutcomes),
    scoped_success_rate: rate(scopedOutcomes.get("ok") ?? 0, scoped),
    counts_only: calls.size - grouped, grouping_coverage: rate(grouped, calls.size),
    sources: Object.fromEntries(sources), outcomes: Object.fromEntries(results), actions: Object.fromEntries(actions),
    ...summaries,
  };
}

if (import.meta.main) {
  const { readFileSync } = await import("node:fs");
  const records = readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const summary = report(records, process.argv[2] ? Number(process.argv[2]) : undefined);
  if (!summary.invocations) throw Error("No v1 mcp.usage records. Check the log projection and export.");
  console.log(JSON.stringify(summary, null, 2));
}
