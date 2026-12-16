# MCP usage and privacy

**Both Wrangler targets enable aggregate collection.** The report counts successful actions and adjacent pairs. A count can come from **one account**. Someone familiar with a rare workflow may recognize it. Do not promise anonymity or use these totals to identify anyone.

## What counts

The Worker accepts only known actions with a successful tool response and a 2xx delegated REST result. For scoped actions the organization must also appear in the verified grant. Denials, invalid inputs, failed exchanges, retries and rejected operations add no separate observations. A read that succeeds after retry counts once.

The Worker sends four values to one private `UsageCollector` Durable Object named `weekly-v1` per environment. No public route exposes the collector.

| Value | Purpose |
| --- | --- |
| `action` | A fixed label such as `keywords.list` from the routing table |
| `window` | UTC start of the five-minute window containing completion |
| `contributor` | Window-specific key tag followed by an account token for deduplication across grants |
| `group` | Separate token for the account, authorization grant, original client and confirmed organization, or a separate group for organization-free calls |

The tokens use domain-separated HMAC-SHA-256 truncated to 128 bits, bound to the environment and window. They are **pseudonymous** while in memory. The signal contains no trace, span, request or RPC IDs, exact timestamps, user-provided labels, URLs, headers, credentials, account details, argument values, prompts or results. Do not log signals or forward them to tracing or error reporting.

Each account can contribute once per action and once per ordered pair of different adjacent actions in a group, across all of its grants in a window. The second action in a pair is the next successful action received in that group. Concurrent requests can arrive out of order. Tasks can cross a boundary or overlap. There is no link across windows, even with a shared client trace.

The collector drops stale signals and admits at most 4,096 groups per window. At the boundary it discards its in-memory grouping tables and adds every positive count to the weekly totals. Repeating an action in the next window adds another contribution. Capacity limits, restarts and failed deliveries can reduce counts. An absent row does not establish zero usage. There is no raw fallback, replay queue or cross-window deduplication.

Both Workers use `durable_object_io_tasks_prevent_eviction` to keep the collector active until its five-minute timer fires, even after the last call returns. The [Cloudflare timer protection](https://developers.cloudflare.com/changelog/post/2026-10-01-pending-io-keep-alive/) keeps duration billing active while the timer is pending. A deployment or restart can still discard an unfinished window.

## Collection and access

- Deploy each Worker's SQLite class migration and private `USAGE` binding with collection disabled first. A window timer can keep one object active for up to five minutes after the first accepted signal. Review [duration billing](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), storage permissions and recovery settings before activation.
- Give access only to designated operators. [Cloudflare Data Studio](https://developers.cloudflare.com/workers/authorization/durable-objects/) requires Worker editing privileges. Share only completed weekly reports with product reviewers. Never join analytics to OAuth or diagnostic records. The SQLite table retains the current and preceding Monday-based UTC weeks. An alarm prunes it even when traffic stops. [Cloudflare point-in-time recovery](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/) can restore prior database states for up to 30 days.
- Use a separate random 256-bit `WORKFLOW_HMAC_KEY` secret in each Worker. Rotate between windows every 30 days and after suspected exposure. During a key change the collector accepts only the first key tag seen in a window to prevent double counting. Keep automatic invocation logging and traces off. [Cloudflare fetch spans](https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/) can include URL paths and queries.
- The aggregate build requires `WORKFLOW_DISABLED="false"` and both Worker secrets. Deploy the initial SQLite migration with `--var WORKFLOW_DISABLED:true` first. Verify the live module, migration, binding and key presence before deploying without the override. Test staging first. Missing flags, an unknown environment, an absent binding or an unusable key cause the Worker to skip collection.
- To pause, redeploy this build with `--var WORKFLOW_DISABLED:true` on the intended target. Verify the live flag. Allow any active window to end. Preserve the class and migration for cleanup. Keep the release assertions and site disclosure in sync with any lasting change. Never enable the previous per-call logger.
- Keep diagnostics separate. The API controls sampled Sentry transactions via `MCP_API_SPANS_ENABLED`, which defaults on only for production builds labeled `SENTRY_ENVIRONMENT=staging`. Diagnostic trace propagation is independent of aggregate collection. Disable API export separately if needed. Keep private authorization records out of product analysis.

### Upgrade existing collectors

Keep the `weekly-v1` object, SQLite namespace and `usage-v1` class migration. On the first nonempty flush, an existing table with the previous minimum is rebuilt inside a SQLite transaction. Its primary key and stored totals carry over. If the copy fails the original table survives and that batch is dropped. Earlier discarded contributions cannot be recovered. Avoid deploying the old exporter against the new table because it rejects small counts. To pause, use the current build's collection switch.

## Verify staging

Use an isolated environment and a synthetic account. Verify the deployed Worker version, timer protection and absence of automatic invocation logs and traces. Record the current week's totals in Data Studio. On a fresh installation no table is expected until the first nonempty window closes.

1. In the first two minutes of a five-minute UTC window, call `organizations.list` once, `keywords.list` once and `keyword_events.list` twice. Use one grant and one selected organization. Leave the collector idle until the window closes. Avoid further calls and Data Studio queries during this interval so the timer must survive more than [140 seconds of inactivity](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). After the boundary, verify one new contribution to each action and one to the pair `keywords.list` → `keyword_events.list`. Expect no pair between the organization lookup and scoped reads.
2. In the next window, repeat the same calls. Verify that each of the four counts increases by one. Check that denied, failed or revoked requests add nothing.
3. Repeat with diagnostic sampling off and on. Verify only weekly rows exist. Check synthetic canaries in operational logs and diagnostic spans separately. Never use customer data or copy secrets.
4. Run the local Worker suite for window boundaries, overflow, failure isolation, token rotation, SQL schema, expiry and the SDK walkthrough.

## Weekly archive

Each Worker has one [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/). Monday at 00:15 UTC publishes the previous week. Tuesday at 00:15 UTC checks that both files exist and can finish an interrupted upload. This runs independently of tool calls. No LLM, public URL or external analytics service is involved.

| Worker | Private `REPORTS` binding |
| --- | --- |
| `mcp-staging` | `messijo-mcp-reports-staging` |
| `mcp-prod` | `messijo-mcp-reports-prod` |

### Set up storage

Use the Messijo account ID as `CLOUDFLARE_ACCOUNT_ID` and supply `CLOUDFLARE_API_TOKEN` from a secure environment for this operator command only. [Workers R2 Storage Write](https://developers.cloudflare.com/r2/api/tokens/) is required for creation and [lifecycle configuration](https://developers.cloudflare.com/r2/buckets/object-lifecycles/). Keep this token out of Worker bindings, source control and chat. The running Worker uses the R2 binding directly.

```sh
node scripts/report-buckets.mjs --create
node scripts/report-buckets.mjs
```

The first command creates missing buckets and adds a whole-bucket 730-day expiry rule only to newly created buckets. It preserves the default multipart cleanup rule. The second command is read-only. Both commands check that public access is disabled, there are no custom domains and the expiry policy matches. If setup was interrupted, inspect the existing bucket and its contents before applying any missing policy in Cloudflare. Never repurpose an unrelated bucket.

Deploy staging first. Confirm its binding, `15 0 * * MON,TUE` schedule and discovery checks, then repeat for production. Review account permissions separately. Grant access only to designated reviewers. Keep `r2.dev` and custom domains off. Setting `WORKFLOW_DISABLED=true` pauses both collection and reports while existing data continues to expire.

### Read a completed week

In Cloudflare's R2 dashboard select the environment's bucket and open the folder named for the UTC Monday that started the week. Download the files privately.

- `2026-12-14/usage.csv` contains **all recorded totals**. The columns are `week`, `action`, `followed_by` and `contributions`. A blank `followed_by` means an individual action. No event-level data is available.
- `2026-12-14/report.html` opens offline. It ranks up to ten actions and ten ordered pairs separately. Comparable prior counts come from the preceding CSV. Counts and changes cannot establish intent, conversion rates or user totals. Use a leading pair to identify a workflow to discuss with users.

The first week starting December 14, 2026 has partial coverage. A legacy CSV has no counting marker. New archives mark a partial or transition week with `counting=transition` and ordinary weeks with `counting=all` in R2 metadata. Compare only consecutive full weeks using the same counting rule. A header-only CSV and an explicit no-data report mean no rows were available. Missing counts stay unknown. Each file expires 730 days after upload. A count can also appear as a comparison in the following week's report, which has its own expiration date. R2 cleanup is asynchronous.

### Recover an interrupted run

Check Cron Events after Monday's run. A missing file indicates an incomplete export. Tuesday reuses a saved CSV to generate missing HTML. Conditional writes protect completed files and their expiration dates. A failed read, foreign archive, malformed data or HTML without a CSV causes a failed event. Inspect access and binding names before retrying. If both runs fail, fix the issue and run the same scheduled handler again before the following Monday, when SQLite drops that week's source rows. The manual query below can still recover the totals during this interval. Keep accepted labels compatible with the last two weekly exports when retiring or renaming routes.

## Verify totals manually

1. In Cloudflare, open **Durable Objects** and select the intended Worker's `UsageCollector` namespace.
2. Open [Data Studio](https://developers.cloudflare.com/durable-objects/observability/data-studio/) and enter the object name `weekly-v1`. Queries run against the deployed database.
3. In **Query**, run the read-only [weekly query](../scripts/workflow-report.sql). Share only that completed week's rows. A blank second action indicates a single action.

A contribution counts an account once for an action or pair within a window. The same account may count in multiple windows. Use these totals to inform tool design. One observation alone does not establish a recurring workflow.
