# Beta workflow analysis

The Worker writes tool usage to [Cloudflare Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/). The companion [API change](https://github.com/messijo-app/api/pull/31) sends sampled API transactions directly to Sentry. Use the Worker records to count calls and the API spans to verify which requests reached the server. Check both destinations in each environment before opening public connections.

## Collection and access

- Limit access to Worker logs and Sentry traces to the on-call service operators and the designated release verifier. Give product reviewers aggregate reports only. Keep records and temporary extracts at most seven days, or the shorter provider limit. Delete local extracts after verification. Review access before each release. Keep private OAuth audits in their separate store.
- Set a different random 256-bit `WORKFLOW_HMAC_KEY` secret in each Worker environment. Use a secrets manager. Rotate the secret every 30 days and after any suspected exposure. HMAC-SHA-256 includes the environment, UTC start date and field type, truncated to 128 bits. Pseudonyms change daily and at rotation. Cross-boundary workflows split. Without a usable secret only counts are available. Alert on `mcp.partition_unavailable`.
- Both Wrangler targets set `WORKFLOW_DISABLED=true`, which suppresses workflow events while preserving trace propagation. Only staging enables custom logs. Both disable automatic invocation logs and traces because HTTP records can include URLs.
- After the access and retention review, provision the environment's workflow key and enable collection in staging first. For production, update the release checks with the reviewed settings, enable custom Workers Logs at full sampling and remove the workflow disable flag. Leave automatic invocation logs and traces off.
- The API enables sampled MCP spans by default in production builds with `SENTRY_ENVIRONMENT=staging`. Elsewhere it requires `MCP_API_SPANS_ENABLED=true`. Set it to `false` and restart the API to disable export. The Worker and API switches are independent.
- HTTP and MCP traceparents accept lower-case W3C version 00, nonzero trace and parent IDs and flags 00 or 01. Matching trace IDs prefer MCP context. Conflicts or malformed input create local traces. When collection is on, the Worker records all invocation outcomes, including unsampled calls. Local spans request sampling. An upstream 00 suppresses linked API span export.
- For a privacy stop, set `WORKFLOW_DISABLED=true`, disable Wrangler observability, set `MCP_API_SPANS_ENABLED=false` and redeploy through the service rollout process. Stop downstream forwarding, restrict access to affected extracts, investigate and follow the incident process. Do not disable OAuth to stop analytics.

## Allowlist and joins

Count **only** the JSON payload of `mcp.usage`. This terminal event is the tool span. Each call has a new call ID and span ID. A server-generated request ID can cover several batched calls. Individual retries share their parent. Exchange can be shared by concurrent calls in one request.

| Record | Allowed fields in addition to event |
| --- | --- |
| mcp.usage | version, environment, release, call_id, request_id, trace_id, span_id, parent_span_id, sampled, source, started_at_ms, duration_ms, tool, action, outcome, retries, grant_key, client_key, org_key |
| mcp.started, mcp.dropped | call_id |
| mcp.api.span | operation, request_id, trace_id, span_id, parent_span_id, started_at_ms, duration_ms, status, route_policy, organization |

Use only the listed fields. Exclude provider envelopes and metadata, URLs, headers, baggage, credentials, identity fields, RPC IDs, arguments, prompts, responses, exception text and OAuth audit records. Preserve only server-known tool/action labels and bounded outcome categories. Trace context is untrusted correlation data. Never grant access from it. Check the restricted originals for synthetic canaries, including automatic spans, errors, provider metadata and Sentry. Stop release on leakage.

Join request_id and trace_id with the API parent_span_id equal to the Worker span_id. Inspect both authorization outcomes on scoped REST calls. Exchange and retries may produce multiple spans. Inspect individual attempts separately from counts. An authenticated scoped success must also match an introspected organization before the Worker emits org_key. Failures without that confirmation stay in overall outcome counts.

## Run the report

Use Node 24 on a host approved for operational logs. Select one environment, the candidate versions and a bounded UTC interval.

1. From Workers Logs, extract the allowed fields from `mcp.usage`, `mcp.started` and `mcp.dropped` messages.
2. Look up sampled trace IDs in the API's Sentry project. Find transactions with operation `mcp.api`. Extract only the `mcp.api.span` object in `contexts.trace.data` from each transaction. The Worker parent ID can appear even when Worker collection is off. A Sentry trace alone cannot reconstruct the tool usage report.
3. Put those JSON objects in `workflow.ndjson`, one per line without provider wrappers. Run the report from this checkout.

```sh
pnpm test test/workflow-report.test.mjs
node scripts/workflow-report.mjs < workflow.ndjson
node scripts/workflow-report.mjs 60000 < workflow.ndjson
node scripts/workflow-report.mjs 600000 < workflow.ndjson
```

Compare the default 300000 ms window with one and ten minutes. The report deduplicates by call ID, retains genuine repetitions, separates organization-free discovery, and partitions by environment and grant, original client and organization pseudonyms. A valid parent partitions further by shared trace ID. Singleton traces expose clients creating a new trace per call. For local traces, an idle gap from the latest completion at least as long as the window starts another estimated group. Estimates can combine simultaneous conversations. Neither method proves a user goal.

For each source, pair share uses **distinct groups** as the denominator, including singletons. Sequences use start times. A block separated by vertical bars contains overlapping or tied calls with no assumed internal order. The group completion rate covers included calls only. Scoped groups exclude unverified organization failures by design. Use scoped_success_rate and scoped_outcomes across all scoped calls to measure reliability, including failures with no organization key. Grouping coverage includes singletons. Compare the repeatable five-call fixture with two groups and a 0.5 list/totals pair share.

Alert on drops, missing keys, truncation or unmatched starts after the export interval has settled. Compare `sampled_successes` with `linked_rest_successes`. The latter requires a matching successful REST operation and the applicable authorization checks. An exchange span alone cannot satisfy that check. SDK rejections have no API spans.

A failed console write produces a best-effort drop marker. The API emits `[:messijo, :oauth, :span, :dropped]` for local SDK failures or exclusions. Successful queueing cannot confirm ingestion. Run a known synthetic workflow and reconcile counts with stored transactions, independent API request metrics and provider ingestion limits. Withhold release on any unexplained gap.
