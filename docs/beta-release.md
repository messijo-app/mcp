# MCP Beta release checks

**Hold public setup** until the deployed candidates pass the checks below. The
OAuth issuer runs on the API server. The staging Worker and the production
Worker use separate domains, credentials and deployment histories.

## Candidate contracts

The Worker uses REST `0.8.1` and the producer revision
`sha256:52f4e5cc6b4a88bece66b08fa24afe5cb3b8cc4222175f30d9230bbf2b8f6db8`
for the default origins. Staging uses the [staging origins](../README.md#provisioning-staging).
Those URLs contribute to the producer revision. Compare each deployed consumer
with the running API in its own environment.

| Artifact | Embedded fixture SHA-256 | File SHA-256 |
| --- | --- | --- |
| Dashboard | c06ce050a0e1ab0bf6b19ed56579b31f73a78f3f7576f1d3a10a63217e879ff3 | abf45ae78e2ab6b8a7c44b06ad50ba8116339f21c72d9582a34daeac0c015be7 |
| MCP | 3c908bd16b6d54b6b9c924b5a187840fb56c37baeb8d155cf61ad07156bef80c | fc2e4764c64a6a1367772de0bcde83685514f0641a0b2bff4c6fc5b1a7627197 |
| REST 0.8.1 (priv/static/openapi.json) | — | b7d90506e42e19280c298e79352ef056b9c077bd600b2311b5d72f6b40355f88 |

## Local verification

Run the following from the Worker checkout with Node 24. The marketing build is
optional for a Worker-only check. Include it before publishing the setup guide.

```sh
pnpm typecheck
pnpm test --silent
node test/verify-report-buckets.mjs
node test/verify-release.mjs /path/to/api /path/to/web/apps/marketing/dist
pnpm exec wrangler deploy --config wrangler.staging.jsonc --dry-run
pnpm exec wrangler deploy --config wrangler.jsonc --dry-run
```

The verifier checks all seven tools and 28 actions against the API route policy.
The public OpenAPI document covers 27 actions. Verify `GET /api/users/current`
and the delegated responses separately in the API checkout.

```sh
mix test test/messijo_web/worker_delegation_routes_test.exs test/messijo_web/worker_trace_test.exs test/messijo/oauth/mcp_api_spans_config_test.exs
```

The local rehearsal uses a synthetic account with two organizations. Consent
selects only Example Studio. A Lobsters mention of the Northstar keyword
starts unread. Use equivalent isolated data when checking a deployed release.
Never copy credentials, grant IDs or response bodies into release notes.

## Before public setup

Before deploying the scheduled Worker, verify both [private R2 buckets and
their expiration rules](workflow-analysis.md#weekly-archive). Compare the
deployed `REPORTS` binding and Cron Trigger with each Wrangler config. Keep
the disclosure in draft until storage and the rest of the rollout are verified.

1. Verify the target account, domain, Worker version, dashboard build and API
   release. Record the time and the running producer revision in the deployment
   record. Review [access and retention](workflow-analysis.md#collection-and-access)
   for aggregate storage and the separate API diagnostics before enabling collection.
2. Check the deployed dashboard and Worker against the producer fixtures,
   route policy, REST contract and organization selection. Only after each
   consumer passes, record its verified revision in the corresponding API
   setting, `OAUTH_DASHBOARD_COMPATIBILITY_REVISION` or
   `OAUTH_MCP_COMPATIBILITY_REVISION`. Confirm signing readiness and the API's
   discovery, authorization, client metadata and token exchange settings.
3. Run `node scripts/check-discovery.mjs staging --extended`. Require all
   14 checks to pass. Use the staging dashboard for consent. Follow
   `/docs/mcp/connect` in a fresh client profile with the staging resource URL.
   Deny once, restart, then grant read access to Example Studio only.
4. Verify seven tools. Call `organizations.list`, `keywords.list` and
   `keyword_events.list` with an unread filter on the last call. Confirm the
   mention remains unread, the other organization stays hidden and a fresh
   request fails after revocation.
5. In isolated staging, run the [aggregation check](workflow-analysis.md#verify-staging)
   with a synthetic account. Check API trace continuity independently with
   and without a shared trace. A count of one is expected. Investigate any
   identifiers, content or per-call records in product analytics.
6. Repeat the compatibility checks, `node scripts/check-discovery.mjs production`,
   the read-only walkthrough and telemetry checks on the production candidate
   before publishing the website. Match the usage disclosure to the live
   collection switches, access and retention controls. Update the preview
   wording if collection changes. Verify the landing page, setup guide,
   feedback link, sitemap, Markdown and both LLM indexes.

## Rollback

Keep the prior marketing build and generated indexes available. Restore the
last compatible version of the affected service, revalidate compatibility and
repeat discovery. If telemetry is unsafe, follow the
[collection stop procedure](workflow-analysis.md#collection-and-access).
Reserve system-wide OAuth shutdown for coordinated incident response.
