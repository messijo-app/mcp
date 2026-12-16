# Messijo MCP Worker (Beta)

Hono-based Cloudflare Worker that exposes the Messijo REST API as a
Model Context Protocol (MCP) server at `https://mcp.messijo.com/mcp`
(Streamable HTTP, stateless sessions).

The Beta groups 28 actions into seven tools. We want to learn which actions
agents use together so we can design more focused tools for common workflows.
Public setup is pending the [release checks](docs/beta-release.md).

The Worker plays two OAuth roles simultaneously:

1. **Protected resource** for the MCP resource `https://mcp.messijo.com/mcp` —
   it verifies MCP access tokens locally (RS256/JWKS) and introspects them for
   grant liveness.
2. **Confidential OAuth client** (`messijo-mcp-worker`) of
   `https://auth.messijo.com` — it authenticates with `client_secret_basic` to
   introspect MCP tokens and to exchange them for short-lived
   `worker_backend` tokens (RFC 8693) used against `https://api.messijo.com`.

Both Worker configurations enable aggregate MCP usage collection and disable
automatic Cloudflare traces. A private Durable Object groups successful actions
in memory for up to five minutes. The [weekly report](docs/workflow-analysis.md)
counts each account once per action or adjacent pair per window. A single
account can contribute a recognizable pattern. Keep the reports private.
The database stores no individual calls, tokens, trace IDs,
prompts, keywords, mentions or results. API diagnostics in Sentry are separate.

The Monday schedule archives the completed UTC week in a private R2 bucket
per environment. Each folder contains all recorded totals in `usage.csv`
and a standalone `report.html`. Reports expire 730 days after upload.
See [archive setup and recovery](docs/workflow-analysis.md#weekly-archive).

## Pinned contracts

All behavior is derived from the producer contract, never from API source code:

- Producer revision: `sha256:52f4e5cc6b4a88bece66b08fa24afe5cb3b8cc4222175f30d9230bbf2b8f6db8`
- Fixture: `test/fixtures/oauth/mcp-producer-contract-v1.json`
  (fixture version 1, `fixture_sha256`
  `3c908bd16b6d54b6b9c924b5a187840fb56c37baeb8d155cf61ad07156bef80c`)
- REST contract: `0.8.1` (`https://api.messijo.com`)
- Handoff docs: `docs/mcp-worker-oauth-producer-handoff.md`,
  `docs/mcp-worker-implementation-handoff.md`

A guard test (`test/fixture-guard.test.ts`) fails if the vendored fixture is
edited. If the producer revision changes, the Worker must be re-verified
against the new fixture before deployment.

For a release, run `node test/verify-release.mjs /path/to/api` with Node 24
from this directory alongside the Worker suite. The check compares all three
OAuth files byte for byte and pins the released OpenAPI artifact. It checks
route policy for all 28 actions, the 27 published methods and path templates,
required inputs, examples, query names and successful response classes.
Pass the generated marketing directory as a second argument to validate
the six published routes, search indexes, action permissions and examples
(`node test/verify-release.mjs /path/to/api /path/to/web/apps/marketing/dist`).
The authenticated `GET /api/users/current` is absent from public OpenAPI.
Verify that route and actual responses in the API delegation tests before
recording compatibility evidence. A successful local check alone is insufficient.

## Requirements

- Node 24 for release verification
- pnpm 10.26+ for the dependency build settings (CI uses 10.34.10)
- Wrangler 4.173.1 or later in the 4.x series (installed as a dev dependency)

## Setup

```bash
pnpm install
```

## Development

```bash
pnpm dev          # wrangler dev on http://127.0.0.1:8787
```

Create a `.dev.vars` file (git-ignored) for local secrets:

```
MCP_WORKER_CLIENT_SECRET=<256-bit secret>
# Optional rotation window:
# MCP_WORKER_CLIENT_SECRET_RETIRING=<previous secret>
# MCP_WORKER_CLIENT_SECRET_RETIRING_VALID_UNTIL=<unix seconds deadline>
```

Base URLs (auth server, MCP resource, REST API) come from `vars` in
`wrangler.jsonc`; adjust them for your local environment as needed.

### Routes

| Route | Purpose |
| --- | --- |
| `GET /` | Health check |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 metadata pointing at the authorization server |
| `POST /mcp` | Streamable HTTP MCP endpoint (stateless; requires a valid MCP access token) |

## Testing

```bash
pnpm test         # Vitest on the Workers runtime (vitest-pool-workers)
pnpm test:watch
pnpm typecheck
pnpm test test/usage-*.test.ts test/workflow.test.ts
node test/verify-release.mjs /path/to/api
```

Tests execute inside workerd. Upstream HTTP (authorization server + REST API)
is routed to in-test doubles via `fetchMock` (`test/doubles.ts`), so no network
access is required. The suite covers:

- Fixture guard (pinned `fixture_sha256`, producer revision, file digest)
- Token verification matrix (wrong audience/issuer, missing claims,
  non-RS256, unknown kid after refresh, expired, revoked, kill switch)
- JWKS rotation convergence (refresh-on-unknown-kid)
- Introspection cache (jti-keyed, TTL, bounded by token exp, REST-401
  invalidation)
- Token exchange (RFC 8693 shape, no scope narrowing, in-flight dedupe)
- Token isolation (T_mcp never sent to REST)
- Secret rotation drill (retiring-secret fallback, post-deadline rejection)
- Kill-switch drill (OAuth routes concealed, backend tokens rejected)
- Tool surface conformance against the fixture route policy
- Faithful error surfacing (402/404/422), no mutation retries
- Logging discipline (no token/secret material in logs)

## Deployment

Each deployment target has its own Wrangler configuration.

| Target | Worker | Config | Domain |
| --- | --- | --- | --- |
| Production | `mcp-prod` | `wrangler.jsonc` | `mcp.messijo.com` |
| Staging | `mcp-staging` | `wrangler.staging.jsonc` | `mcp.staging.messijo.com` |

Before deploying either target, [verify its private R2 bucket](docs/workflow-analysis.md#weekly-archive).
Use `pnpm run deploy` for production only after the [release checks](docs/beta-release.md).

### Deploy staging from GitHub

The [Staging Worker workflow](.github/workflows/staging.yml) checks pull requests
targeting `staging` without Cloudflare credentials. A push to `staging` in
`messijo-app/mcp` runs the same checks, then deploys that commit to `mcp-staging`
with `wrangler.staging.jsonc`. Deployments run one at a time. A rerun stops if
the branch already points to a newer commit. There is no deploy job for `main`,
tags or pull requests. Keep Cloudflare Workers Builds disconnected for this
Worker to avoid duplicate deployments.

In the [GitHub deployment environment](https://github.com/messijo-app/mcp/settings/environments),
restrict `mcp-staging` to the branch `staging` and configure these environment secrets.

| Secret | Value |
| --- | --- |
| `MCP_STAGING_ACCOUNT_ID` | The Cloudflare account ID for Messijo |
| `MCP_STAGING_API_TOKEN` | A dedicated [Wrangler deployment token](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/) scoped to the Messijo account and the `messijo.com` zone |

Workers Scripts edit access can affect other Workers in the same account.
Review changes to the workflow and staging branch before merging. Keep the
Worker's runtime secrets in Cloudflare. Never copy a local Wrangler login into GitHub.

To supply the deployment token from a terminal, run this command and paste
the token at the hidden prompt.

```sh
gh secret set MCP_STAGING_API_TOKEN --repo messijo-app/mcp --env mcp-staging
```

The deployment message includes the Git commit SHA. After upload, the workflow
runs the [public staging checks](scripts/check-staging.mjs). A failed check
after upload leaves the new version running. Inspect the active version before
retrying or rolling back. After fixing a missing secret, rerun the failed job
for the current staging tip.

For a manual recovery, verify the staging profile and check out the intended
commit before deploying.

```bash
pnpm run deploy:staging --profile "$STAGING_PROFILE"
```

These assume DNS for the custom domain is managed in the same Cloudflare
account (Wrangler creates the custom-domain route on first deploy).

### Provisioning staging

Set `STAGING_PROFILE` to the staging profile name and verify the account
before deployment. This version of `wrangler whoami` reads the active
directory profile and rejects `--profile`. Use `wrangler auth activate`
in an isolated directory to check a named profile, then remove that
binding with `wrangler auth deactivate`. Keep staging secrets separate.
`mcp-staging` needs the staging API client secret and, for analytics, its own workflow key.
Preview URLs and workers.dev routes are disabled.

The API server handles OAuth directly in both environments. In staging,
`auth.staging.messijo.com` and `api.staging.messijo.com` must reach the
staging API server with valid TLS for each name. Preserve the issuer
Host when forwarding to Phoenix. Configure the API and dashboard together.

| Setting | Staging value |
| --- | --- |
| API `OAUTH_ISSUER` and dashboard `VITE_OAUTH_BASE_URL` | `https://auth.staging.messijo.com` |
| API `OAUTH_MCP_RESOURCE` | `https://mcp.staging.messijo.com/mcp` |
| API `OAUTH_WORKER_BACKEND_RESOURCE` | `https://api.staging.messijo.com/oauth/worker-delegation` |
| API `DASHBOARD_BASE_URL` | `https://app.staging.messijo.com` |

Verify the deployed consumer revisions, then run the staging checks from this checkout with Node 24 and the Worker dependencies installed.

```sh
node scripts/check-discovery.mjs staging --extended
```

The command checks discovery, public keys, the REST contract, the SDK's first
request, access without a valid token and consent preflights from two origins.
It uses no account credentials, follows no redirects and exits nonzero if any
check fails. A 401 passes only where the request should be rejected.
Once all checks pass, follow the signed-in walkthrough in the
[release checklist](docs/beta-release.md).
Both targets explicitly set `WORKFLOW_DISABLED="false"` and require their own
workflow secret. Production keeps Workers Logs off. See the
[collection controls](docs/workflow-analysis.md#collection-and-access).

## Secrets and configuration

Worker secrets (set per environment with `wrangler secret put`, or via your
secrets manager such as Doppler):

| Secret | Purpose |
| --- | --- |
| `MCP_WORKER_CLIENT_SECRET` | Active 256-bit client secret for `client_secret_basic` (generate with the API repo's `scripts/generate-mcp-worker-secret.sh`) |
| `WORKFLOW_HMAC_KEY` | Independent random 256-bit secret for five-minute tokens. Required only for [aggregate collection](docs/workflow-analysis.md). |
| `MCP_WORKER_CLIENT_SECRET_RETIRING` | Previous secret, accepted only during the rotation overlap |
| `MCP_WORKER_CLIENT_SECRET_RETIRING_VALID_UNTIL` | Absolute Unix-seconds deadline for the retiring secret |

Vars (in the wrangler configs): `AUTH_BASE_URL`, `REST_API_BASE_URL`,
`MCP_RESOURCE_URL`, `MCP_PUBLIC_BASE_URL`, `INTROSPECTION_CACHE_TTL_SECONDS`
(default 10), `JWKS_CACHE_TTL_SECONDS` (default 300), `JWKS_COOLDOWN_MS`
(default 30000).

### Rotation runbook

1. Generate the new secret on the API side and record it.
2. In the Worker: set `MCP_WORKER_CLIENT_SECRET_RETIRING` to the current
   active secret and `MCP_WORKER_CLIENT_SECRET_RETIRING_VALID_UNTIL` to
   now + 15 minutes.
3. Set `MCP_WORKER_CLIENT_SECRET` to the new secret and deploy.
4. The Worker always sends the active secret first and falls back to the
   retiring one only when rejected and before the deadline.
5. After the deadline, remove the retiring secret variables and deploy again.

### Rollback / kill switch

The API's `OAUTH_SYSTEM_ENABLED=false` hard-disables the OAuth surface: OAuth
routes are concealed (404) and worker-backend tokens are rejected by REST.
This Worker fails closed with clear MCP-level errors and does not retry-storm.
Restore the last compatible Worker and API releases for a normal rollback.
Reserve system-wide OAuth shutdown for coordinated incident response.

## Compatibility gate

Discovery stays gated until an operator records the exact producer revision in
the API's `OAUTH_MCP_COMPATIBILITY_REVISION` after the deployed Worker passes
the fixture, REST-artifact, selected-organization, and route-policy tests.
