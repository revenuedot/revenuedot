# RevenueDot Cloud (Cloudflare Workers)

RevenueDot Cloud is the same Hono app as self-host, run on Cloudflare Workers with Postgres through Hyperdrive. It has
been live since 2026-09-30: sign-up is open at https://app.revenuedot.app. Building and testing are free with no card;
an account starts Pro (a card on file, $0 until its apps make $10,000 a month) when its apps go live.
Everything is built and deployed with the [`cf` CLI](https://www.npmjs.com/package/cf) (not wrangler), on the
Cloudflare account **Circo** (`5a8f4d72ace5f438725e1dfd1b0380ff`), zone `revenuedot.app`. Production deploys run from
GitHub Actions on every push to `main` (see [Deploy](#deploy)).

| Host | Worker | Source | What it serves |
| --- | --- | --- | --- |
| https://api.revenuedot.app | `revenuedot` | `apps/server` | The whole API (SDK `/v1`, REST `/v2`, `/auth`, OAuth, `/.well-known`) |
| https://app.revenuedot.app | `revenuedot` | `apps/server` + `apps/dashboard` | The dashboard (static assets, single-page fallback) plus same-origin API calls |
| https://mcp.revenuedot.app | `revenuedot-mcp` | [revenuedot/mcp](https://github.com/revenuedot/mcp) | The hosted MCP server (`/mcp`), pointed at `https://api.revenuedot.app` |
| https://revenuedot.app | `revenuedot-site` | `apps/site` | The marketing site and docs (static assets), plus `/api/*`: the contact-sales form and the sales voice agent |
| https://www.revenuedot.app | `revenuedot-site` | zone redirect rule | 301 to `https://revenuedot.app` with the path and query kept |

| Piece | Where |
| --- | --- |
| Worker entry | `apps/server/src/entry.worker.ts` |
| Config | `apps/server/cloudflare.config.ts` (worker, domains, cron, bindings) and `apps/server/vite.config.ts` (bundling, dashboard assets) |
| Workers build of the db package | `packages/db/src/worker.ts` (picked by the `workerd` export condition) |
| Postgres | Railway `production` environment, through the Hyperdrive config `revenuedot` (id `29af8eac2bfb43fe801c51d5bd20ee33`) |
| Migrations | `scripts/migrate.ts` (`pnpm migrate`), run from Node before each deploy |
| Deploy | `scripts/deploy-cloud.sh` (`pnpm deploy:cloud`) |
| Smoke test | `scripts/smoke-cloud.mjs <base URL>` |

Two plans since 2026-10-05: **Pro** ($0 until an account's apps make $10,000 a month, then 0.5% of revenue above $10,000,
never more than $999 a month) and **Enterprise** (custom, from $50,000 a year). An account starts with no plan (`none`,
the build stage) until it starts Pro (`billing_accounts`, `prd/cloud-billing/PRD.md`). `/auth/me` returns
`account: { edition: "cloud", plan, billing_status }` on the cloud build. Billing stays off (the Billing page says "not set
up yet") until the Stripe secrets below are set.

## Requirements

- **Node 24** (`.nvmrc`; CI uses the same file). `cf` itself needs Node 22.18 or newer: it loads `cloudflare.config.ts`
  with Node's module hooks and refuses older versions.
- **`cf auth login`** as a user with access to the Circo account. The account is selected by `accountId` in each
  `cloudflare.config.ts` (the Circo id); set `CLOUDFLARE_ACCOUNT_ID` to override it. Run `cf` from the folder that has
  the `cloudflare.config.ts` so it picks up that account.
- `WRANGLER_DOCKER_BIN=false` if Docker is installed but not running: the Vite plugin otherwise waits forever on
  `docker image ls`. The deploy scripts set it; none of the workers use containers.

## Local development

No local Postgres. Use the Railway Postgres in the `development` environment (project RevenueDot) with a database of your own on it. The `production` environment is only for RevenueDot Cloud.

```sh
source ~/.config/revenuedot/dev.env            # REVENUEDOT_DEV_DATABASE_URL; never print or commit it
psql "$REVENUEDOT_DEV_DATABASE_URL" -c 'CREATE DATABASE rd_yourname'
export REVENUEDOT_LOCAL_DATABASE_URL=$(node -e 'const u=new URL(process.env.REVENUEDOT_DEV_DATABASE_URL);u.pathname="/rd_yourname";console.log(u.toString())')
pnpm migrate "$REVENUEDOT_LOCAL_DATABASE_URL"
pnpm --filter @revenuedot/dashboard build      # the worker serves apps/dashboard/dist
cd apps/server && pnpm exec cf dev             # prints the local URL (http://localhost:5173 unless taken)
node ../../scripts/smoke-cloud.mjs http://localhost:5173
```

- `cf dev` connects the `HYPERDRIVE` binding to `REVENUEDOT_LOCAL_DATABASE_URL`.
- Set `REVENUEDOT_API_URL` and `REVENUEDOT_PUBLIC_URL` to the local URL in the shell that runs `cf dev` (for example
  `REVENUEDOT_API_URL=http://localhost:5615 REVENUEDOT_PUBLIC_URL=http://localhost:5615 pnpm exec cf dev --port 5615`).
  Without them, SDK snippets, paywall assets, web pay pages and email links point at api. and app.revenuedot.app.
  `.dev.vars` only fills secrets declared in `cloudflare.config.ts`, so these do not work from there.
- To test response signing, put `REVENUEDOT_SIGNING_KEY=...` (from `pnpm tsx scripts/signing-keygen.ts`) in
  `apps/server/.dev.vars` (gitignored) and restart `cf dev`.
- The smoke test signs up, creates a Test Store app, a product and a secret key, makes a test purchase, reads the
  subscriber back and verifies its `X-Signature`, checks the dashboard and runs the scheduled handler through the local
  explorer (`POST /cdn-cgi/local/explorer/api/local/scheduled?worker=revenuedot`). Drop your database when you are done.

### RevenueDot AI locally
Each conversation is a Cloudflare Agents Durable Object (`AssistantAgent`, prd/ai-assistant/PRD.md). Workers AI has no
local simulation, so `cf dev` calls the real model (billed to the Circo account). To test without model calls, run the
scripted fake model instead:

```sh
cd apps/server && REVENUEDOT_ASSISTANT_FAKE=1 WRANGLER_DOCKER_BIN=false pnpm exec cf dev --port 5409
cd apps/dashboard && node e2e/do-smoke.mjs http://localhost:5409
```

The smoke test asks a question, reloads (the transcript comes back from the Durable Object), approves a grant, approves
a grant asked together with a customer lookup (the lookup's result must be stored before the approval), checks the audit
log, checks that another user and a signed-out browser cannot open the conversation's socket, and deletes it.
`REVENUEDOT_ASSISTANT_FAKE` is read only when set in the shell that runs `cf dev`; never set it for a deploy.
Approval cards are signed with `REVENUEDOT_ENCRYPTION_KEY` (else `REVENUEDOT_SIGNING_KEY`). The Durable Object keeps
the transcript the browser sends, so without either key it offers no write tools: put `REVENUEDOT_SIGNING_KEY` in
`.dev.vars` (above) before the smoke test. Production has the signing key.

## Deploy

```sh
pnpm deploy:cloud --dry-run    # builds and bundles, no migrations, no upload
pnpm deploy:cloud              # dashboard build, Hyperdrive lookup, migrations, cf deploy
node scripts/smoke-cloud.mjs https://api.revenuedot.app --read-only --app https://app.revenuedot.app \
  --public-key gXdn2hmqR/TbdtQwK02laE0YgFz0Rtf918LICLrgZhg=
```

Production deploys run from GitHub Actions (`.github/workflows/deploy.yml`) on every push to `main` once CI passes, with
the GitHub `production` environment's secrets. The workflow looks at the changed paths: server, dashboard, package and
migration changes run migrations, deploy the Worker and run the read-only smoke test above against production; site,
design and brand changes deploy the site, alongside the server. CI is skipped when the merged tree is the one its pull
request's CI already passed (main did not move between the two); otherwise the full CI runs first. `scripts/deploy-cloud.sh` reads the production URL from `CLOUD_DATABASE_URL`
(a manual deploy must set it too). Unless `REVENUEDOT_HYPERDRIVE_ID`
is set (CI sets it), it looks up the Hyperdrive config named `revenuedot` and passes its id to
`cloudflare.config.ts` as `REVENUEDOT_HYPERDRIVE_ID`. If there is none, it creates one, writing the connection details
to a mode-600 temp file that it deletes. Deploy from a clean checkout of `main`: the script deploys and migrates whatever
is in the working tree. Never run the full smoke test against production; `--read-only` makes no writes.

The response-signing root key is the secret `REVENUEDOT_SIGNING_KEY` (public key
`gXdn2hmqR/TbdtQwK02laE0YgFz0Rtf918LICLrgZhg=`). It was uploaded on the first deploy with
`pnpm deploy:cloud --secrets-file <file>`; later versions keep it. The master copy is kept in the team's password
manager, not on disk. To rotate it, write a new key to a temp file, pass it with the same flag, then delete the file.
**Rotate it only after the sealed secrets have moved to their own key (below)**: today they are sealed with a key derived
from it, and a new signing key alone would make every saved store key and integration token unreadable.

### Sealed secrets and key rotation

Every store secret (the App Store In-App Purchase and App Store Connect `.p8` keys, the Play service account JSON,
Apple and Amazon shared secrets, Stripe, Paddle, Roku and Galaxy keys), integration and export credentials and two-factor
secrets are sealed with AES-256-GCM (`apps/server/src/services/secrets.ts`). `apps.credentials` holds only what is not
secret (key ids, issuer ids, bundle ids). The key is `REVENUEDOT_ENCRYPTION_KEY` when set, else one derived from
`REVENUEDOT_SIGNING_KEY`; Cloud uses the derived one. Each sealed value starts `v1:<key id>:`, where the key id is the
first 8 hex characters of the SHA-256 of the raw key. Migration 0041 needs no step: the cron tick moves any plain store
secret into `apps.secrets` and seals it (`services/seal-backfill.ts`, it logs counts and app ids only).

To rotate the key (or to move Cloud off the derived key before rotating the signing key):

1. Make a key: `openssl rand -base64 32`, saved in 1Password (vault `RevenueDot`). Its id:
   `printf %s "$NEW" | base64 -d | shasum -a 256 | cut -c1-8`.
2. Set the Worker secret `REVENUEDOT_ENCRYPTION_KEY` to `NEW,OLD` (new first; leave `OLD` out when moving off the
   derived key, which stays readable while `REVENUEDOT_SIGNING_KEY` is unchanged):
   `printf %s "$NEW,$OLD" | cf workers secrets put REVENUEDOT_ENCRYPTION_KEY --worker revenuedot`. The first key seals,
   every key opens.
3. Within a few minutes the tick seals every value again with the new key (apps, integrations, data export jobs,
   two-factor secrets, server moves, archive export and import keys, SSO client secrets). Check read-only on production
   that nothing is left with another id: run
   `select count(*) from <table> where <column> like 'v1:%' and split_part(<column>, ':', 2) <> '<new id>'` for
   `apps.secrets`, `integrations.secrets`, `export_jobs.secrets`, `users.totp_secret`, `project_moves.secrets`,
   `project_exports.secret_key`, `project_imports.secret_key` and `ee_sso_connections.secret`. All must be 0.
4. Set the secret to `NEW` alone. Only now may `REVENUEDOT_SIGNING_KEY` be rotated.

A value sealed with a key the server no longer has cannot be opened: the app's Check credentials says so and the
developer enters the key again. The backfill leaves such rows untouched and logs their ids.

Every AI feature uses the Vercel AI Gateway with `openai/gpt-6-luna` and medium reasoning when the Worker has the secret
`AI_GATEWAY_API_KEY`: "Generate with AI" on paywalls, funnels' "Build with AI", RevenueDot AI (the assistant and its
Create with AI flows for products, experiments and targeting) and the insights. **The key also moves RevenueDot AI on
Cloud from Workers AI (Kimi K2.6, billed to the Circo account) to GPT-6 Luna billed per token through the gateway.**
Without the key everything falls back to Workers AI. The deploy script puts the key on the Worker after each deploy when
the variable is set (CI: the GitHub `production` secret `AI_GATEWAY_API_KEY`, scoped to the deploy step; a manual run:
`prod.env`), with the per-secret API, so other secrets stay; it then checks by name that `REVENUEDOT_SIGNING_KEY` and
`AI_GATEWAY_API_KEY` are still on the Worker. To rotate it, update the GitHub secret and redeploy. Removing the GitHub
secret leaves the Worker's copy; delete it with `cf workers secrets delete AI_GATEWAY_API_KEY --worker revenuedot`.

The site and the MCP server also deploy from CI: a push to `main` in [revenuedot/docs](https://github.com/revenuedot/docs)
runs its `deploy-site.yml` (docs checks, then the site), and a push to `main` in
[revenuedot/mcp](https://github.com/revenuedot/mcp) runs its `ci.yml` (tests, deploy, then a live check). By hand:

```sh
pnpm --filter site run deploy               # Astro build, checks, then cf deploy --prebuilt (apps/site/cloudflare.config.ts)
cd ../mcp && pnpm run deploy                # cf deploy (mcp/cloudflare.config.ts)
```

The site's build reads the docs repo at `../docs` (override with `DOCS_DIR`). `cf build` on its own would run
`astro build` without the Pagefind step, so the site's deploy script runs its own build and packages `dist/` with the
Cloudflare Vite plugin.

## Monitoring and alerts

Better Stack watches RevenueDot Cloud (monitor group **RevenueDot**). Every alert goes to the on-call owner through the
team's escalation policy; SSL certificates are checked 14 days and the domain 30 days before they expire.

| Check | What must hold | Every |
| --- | --- | --- |
| RevenueDot API and database | `GET https://api.revenuedot.app/readyz` answers `{"status":"ok"}`: the Worker runs `select 1` on Postgres through Hyperdrive (query caching is off, so it reaches the database) and answers 503 `database_unavailable` after 2 seconds | 60 s from 4 regions, 60 s confirmation |
| RevenueDot SDK offerings | `GET https://api.revenuedot.app/v1/offerings` with a live app's public SDK key answers its offerings (`"current_offering_id"`): the SDK's own offerings handler (key lookup, catalog, targeting). Without an app user id it writes no customer | 60 s, 60 s confirmation |
| RevenueDot dashboard | `https://app.revenuedot.app/login` serves the single-page app (`<title>RevenueDot</title>`) | 180 s |
| RevenueDot App Store audit (heartbeat) | Once a UTC day, when every App Store app's audit pass is done (`services/apple-audit.ts`, `prd/apple-audit/PRD.md`), the cron pings with the day's verdict: the URL when no chain is left different from Apple, `<url>/fail` when one is, a pass failed, or a pass has not finished by 22:00 UTC. A verdict that changes later the same day (a pass asked for with `POST …/apps/{app_id}/actions/run_apple_audit`) is sent again | period 1 day, grace 6 hours; at once on `/fail` |
| RevenueDot cron (heartbeat) | The every-minute cron pings the heartbeat after each run that finished. No ping for 6 minutes means the cron stopped (Cloudflare stopped calling it, or each run hangs or dies). `<url>/fail` is sent when the run itself failed: the database or the app could not be reached, or expirations, the voided-purchase scan, webhook deliveries or credential checks threw. Steps that catch their own errors (App Store history imports and reconcile, integration deliveries, notification forward retries) log them and do not page | alerts after 6 minutes without a ping, or at once on `/fail` |

- **`/healthz` and `/readyz`** are answered on every host by both the Worker (`entry.worker.ts`) and the Node server
  (`health.ts`). `/healthz` never touches the database. The read-only smoke test after each deploy checks `/readyz`.
- **Heartbeat URL:** the Worker secret `REVENUEDOT_HEARTBEAT_URL` (not declared in `cloudflare.config.ts`, so deploys keep
  it). Only an https URL is used; a ping waits at most 5 seconds and never fails the cron. Self-hosted servers take the same
  variable: the replica holding the job lock pings at most once a minute (and at once after a failed run). To rotate it, copy the heartbeat's URL in Better Stack
  and write it to a mode-600 temp file as JSON (`{"name":"REVENUEDOT_HEARTBEAT_URL","text":"<url>","type":"secret_text"}`), then
  `pnpm exec cf workers secrets update REVENUEDOT_HEARTBEAT_URL --worker revenuedot --body @<file>` from `apps/server`, and delete the file.
  The App Store audit's heartbeat is the Worker secret `REVENUEDOT_APPLE_AUDIT_HEARTBEAT_URL`, set the same way; what each
  pass found is at `GET /v2/projects/{id}/apps/{app_id}/apple_audit`.
- **Proving an alert:** pause the heartbeat's pings (or point a monitor at a path that answers 404) and check that Better
  Stack opens an incident and notifies the owner, then resolve it. Done on 2026-12-20 for each check above.

## Backups and restore

Production Postgres is the Railway service `Postgres` in the `production` environment (volume `postgres-volume`).

**Backups (Railway volume backups, on since 2026-12-20):**

| Schedule | When (UTC) | Kept |
| --- | --- | --- |
| Daily | 21:13 | 6 days |
| Weekly | Saturday 05:14 | 27 days |
| Monthly | 1st, 22:56 | 89 days |

They are billed by the gigabyte stored, with no commitment. Before 2026-12-20 production had no schedule, only a manual
backup from 2026-12-13. See them in Railway → RevenueDot → production → Postgres → Backups, or with the GraphQL query
`volumeInstanceBackupList(volumeInstanceId)`. A backup is a volume snapshot: it takes about a second and does not pause
the database.

**What a restore loses, and how to win it back.** A backup is up to 24 hours old. After restoring one:
- App Store subscriptions: run the App Store history import for each app (`npx revenuedot import apple --to
  https://api.revenuedot.app --wait`, or Import → App Store in the dashboard). Apple keeps 180 days of notifications, so
  every notification since the backup is replayed; existing ones are skipped.
- Every app posts its receipts again on its next launch or purchase (the SDK syncs), which repairs anything else on a
  customer's next app open.
- Webhooks and integrations sent after the backup point may be sent again when their events are replayed; receivers
  deduplicate on `event.id`.

**Path A: restore a Railway backup (the whole database, fastest).** Measured on 2026-12-20 in the `development`
environment with a fresh backup of its volume: the restore staged a new service in 40 seconds, it was running 13 seconds
after the change was committed, and a table written just before the backup came back intact (12,345 rows, same md5).
1. Railway → production → Postgres → Backups → pick the backup → **Restore**. Choose the same service (in place: same
   host and password, so Hyperdrive and `CLOUD_DATABASE_URL` need no change) when the database is damaged, or a new service
   to read an old copy next to the live one. The API equivalent is `volumeInstanceBackupRestore(volumeInstanceId,
   volumeInstanceBackupId, destination: IN_PLACE | NEW_SERVICE)`.
2. Review the staged change (it should touch only that service) and **Deploy** it (`environmentPatchCommitStaged`).
3. Check `https://api.revenuedot.app/readyz`, then win back the gap as above.
4. A new service has no public TCP proxy. To use it as production, add one in its Networking settings, update the
   Hyperdrive config `revenuedot` to its host and port, the GitHub `production` secret `CLOUD_DATABASE_URL`, the password
   manager copy and `~/.config/revenuedot/prod.env`.

**Path B: a logical copy (any Postgres, any environment).** `pg_dump` at one exported snapshot, then `pg_restore`. Drill
on 2026-12-20: production dumped in 23 seconds (38 MB, custom format), restored in 28 seconds into a new database on the
development server, and every one of the 135 tables had the same row count as the snapshot (386,317 rows, 54 migrations);
the copy was then dropped. About one minute in all. The client tools must be the server's major version or newer
(Postgres 18: `/opt/homebrew/opt/libpq/bin`).
1. Open a read-only repeatable-read session on production and keep it open:
   `begin isolation level repeatable read read only; select pg_export_snapshot();`
2. Count every table in that session (`select count(*) from <table>` for each row of `pg_tables`).
3. `pg_dump "$CLOUD_DATABASE_URL" --snapshot=<id> -Fc --no-owner --no-privileges -f prod.dump`, then `commit` the session.
4. `create database rd_restore_drill` on the target server and
   `pg_restore -d <its URL> -j 4 --no-owner --no-privileges prod.dump`.
5. Count every table again and compare; for a real restore, point Hyperdrive and `CLOUD_DATABASE_URL` at it as in path A,
   step 4. For a drill, drop the database and delete the dump.

**Monthly drill.** `.github/workflows/restore-drill.yml` runs path B on the 2nd of each month (or by hand: `gh workflow run
restore-drill.yml`): `scripts/restore-drill.sh` copies production into a throwaway Postgres on the runner and compares every
table's row count with the snapshot. The run fails when one differs. Its log is public, so it shows only the time taken, the
number of tables and the names of tables that differ. It stops itself as soon as a query on production waits for one of its
read locks (a deploy's migration), and then says to run it again. For the details, run the script on your machine with `SHOW_DETAILS=1`.

## Voice agent

The sales voice agent runs on ElevenLabs (agent `agent_0801m3xdj6pqffnshp716p97jccc`, Twilio number
`phnum_9001m3zasth9e6r8j4mtkc4m3pfh`). Its webhooks and tools are served by the site Worker, `apps/site/worker/agent.ts`:

| Route | Used by ElevenLabs as |
| --- | --- |
| `POST /api/agent/init` | Conversation initiation webhook (inbound calls): the caller's lead record as dynamic variables |
| `POST /api/agent/lookup`, `/meeting`, `/send_info`, `GET /api/agent/docs?q=` | Server tools, with header `x-agent-token` |
| `POST /api/agent/postcall` | Post-call webhook, signed with `ElevenLabs-Signature` |

- **Secrets** on worker `revenuedot-site`: `AGENT_TOKEN`, `ELEVENLABS_WEBHOOK_SECRET`, `ELEVENLABS_API_KEY`. They are not
  declared in `cloudflare.config.ts`, so deploys keep them. Without them the routes answer 503 and no calls go out.
- **Outbound calls:** a contact-sales lead scored hot or warm, with a valid phone number, is called at once, only
  between 8am and 8pm in their time zone (from the phone number's country). The sales email says when and why a lead
  was not called.
- **Data** (D1 `revenuedot-leads`): `sales_meetings`, `agent_calls`, and `sales_leads.outbound_conversation_id`.

## Zone settings

- Custom domains (apex, `www`, `app`, `api`, `mcp`) are attached by `cf deploy` from each `cloudflare.config.ts`; each
  gets a proxied DNS record and a Google Trust Services edge certificate.
- `www.revenuedot.app` → `https://revenuedot.app` is a Single Redirect rule in the zone's
  `http_request_dynamic_redirect` phase (301, path and query kept).
- The site sends HSTS and its security headers from `apps/site/public/_headers`.
- `http://` requests on every host answer 301 to `https://` (checked 2026-09-30). `api.revenuedot.app` sends
  `Strict-Transport-Security: max-age=31536000; includeSubDomains`. Change zone settings with
  `cf zones settings edit <setting> -z revenuedot.app`.

## Hosted web pages and custom domains (manual steps, need Kai's approval)

Purchase links, funnels and redemption links (`prd/web-billing/PRD.md`) are served by the `revenuedot` Worker. Until the
steps below are done, Cloud serves them at `https://api.revenuedot.app/pay/<project>/<page>` (the default `payUrl` in
`entry.worker.ts`), which works today without any account change.

1. **`pay.revenuedot.app`** (nicer links): add `pay.revenuedot.app` to `domains` in `apps/server/cloudflare.config.ts`
   (`cf deploy` then creates the proxied DNS record and the certificate) and set the Worker variable
   `REVENUEDOT_PAY_URL=https://pay.revenuedot.app`. The Worker already serves any host other than `app.` at the root
   (`entry.worker.ts`), and `app.ts` serves the pay host's paths without the `/pay` prefix. Existing links on
   `api.revenuedot.app/pay/…` keep working.
2. **Customers' custom domains** (Cloudflare for SaaS, on the `revenuedot.app` zone):
   - Enable Cloudflare for SaaS on the zone and create a fallback origin, for example `domains.revenuedot.app`
     (a proxied DNS record; the Worker route `*/*` on the zone's custom hostnames, or a route for the fallback host,
     sends the traffic to the `revenuedot` Worker).
   - Set `REVENUEDOT_CUSTOM_DOMAIN_TARGET=domains.revenuedot.app`, so the dashboard tells customers to CNAME there.
   - For each customer domain that the dashboard shows as verified (CNAME and TXT checked by the server), add a custom
     hostname: SSL/TLS → Custom Hostnames → Add, the customer's hostname, HTTP DCV. The certificate is issued once the
     CNAME resolves. Automating this needs an API token with "SSL and Certificates: Edit" on the zone, which is an
     account change; until then it is done by hand.
   - Self-hosted servers need none of this: the custom domain points at the server, which answers the verified host.
3. **Verified Metrics custom domains** use the same fallback origin and custom hostnames. With the Worker secrets
   `REVENUEDOT_CF_SAAS_ZONE_ID` (the `revenuedot.app` zone id) and `REVENUEDOT_CF_SAAS_API_TOKEN` (a token with
   "SSL and Certificates: Edit" on that zone, Cloudflare for SaaS enabled), Verify on the Verified Metrics tab adds and
   checks the custom hostname itself. Until both are set (the current API token gets "Authentication error" on custom
   hostnames), add the hostname by hand as in step 2 for each domain the dashboard shows as verified; the dashboard tells
   the developer the certificate is added by hand.

## Cloud billing on RevenueDot's own Stripe account (live since 2026-10-03)

Spec: `prd/cloud-billing/PRD.md`. Live mode is on: the Worker has a live restricted key with `REVENUEDOT_BILLING_LIVE=true`,
so Upgrade charges real cards. The Stripe account is **RevenueDot** (`acct_1UM8tn5EyLfuSyjA`, Circo); the test copy is the
sandbox **RevenueDot sandbox** (`acct_1UMD6673qxAZFIVo`). Keys live in `apps/server/.env.production.local` (live) and
`apps/server/.env.local` (sandbox), gitignored, master copies in 1Password `RevenueDot`.

What exists in Stripe (live and sandbox):
1. **Billing Meter** `revenuedot_cloud_bill_cents`: aggregation **Last**, customer mapping `stripe_customer_id`, value key `value`.
2. **Product** RevenueDot Pro (renamed from "RevenueDot Cloud Standard" on 2026-10-05; rename it in the Stripe
   dashboard, live and sandbox, so Checkout, invoices and receipts say Pro), monthly **metered** price of **$0.01 per unit** on that meter (the server reports the
   month's bill in cents, so the invoice equals the bill).
3. **Customer Portal** (default configuration): cancel at end of billing period, invoice history, payment-method updates.
4. **Webhook** `https://api.revenuedot.app/v2/billing/stripe/webhook` with `checkout.session.completed`,
   `customer.subscription.created|updated|deleted`, `invoice.created|finalized|paid|payment_failed|voided|marked_uncollectible`.
   DataFast has its own endpoint on the live account for revenue attribution (`docs/analytics.md`).

5. **Branding** (Settings → Branding, live): icon `brand/kit/icon/revenuedot-icon-dark-512.png`, logo
   `brand/kit/wordmark/revenuedot-lockup-black@2x.png` (logo preferred over icon), brand colour `#FFFFFF`, accent `#0A0A0A`.
   They show on Checkout, the Customer Portal, invoices and receipts.
6. **Public details**: RevenueDot (Circo, Inc.), support email `hello@revenuedot.app`, support URL
   `https://revenuedot.app/docs`, website `https://revenuedot.app`, privacy `https://revenuedot.app/legal/privacy`, terms
   `https://revenuedot.app/legal/terms`, statement descriptor `REVENUEDOT`.
7. **Customer emails**: receipts for successful payments and refunds on. **Revenue recovery**: Stripe's smart retries; Stripe
   emails the customer when a card payment fails (our server also sends one "payment failed" email per invoice); when every
   retry fails the subscription becomes **unpaid** (not cancelled), so the account drops to no plan with an email (a live account
   is then paused at once) and paying the open invoice later brings Pro back.

How it runs:
- **Stripe is the source of truth.** Every event makes the server re-read the customer's subscriptions and the invoice, so
  out-of-order, repeated and late events cannot leave a wrong plan. If Stripe cannot be read the webhook answers 500 and
  Stripe retries. The hourly billing pass re-reads every unsettled account, so a lost webhook is repaired within the hour.
- **One subscription per account.** Checkout re-reads Stripe first (409 if one is live) and expires the customer's older open
  sessions; a duplicate that slips through is cancelled at once.
- **Every endpoint must answer 2xx to `invoice.created`.** Stripe holds an invoice in draft until all enabled endpoints accept
  it, for up to 72 hours. The sandbox has no deployed server, so its endpoint (`we_1UMEU073qxAZFIVoaBWUoq3o`, which pointed at
  production) is disabled since 2026-10-03 and sandbox invoices charge about an hour after month end. Test webhooks on the
  sandbox with `stripe listen` forwarding, as `scripts/e2e/real-stripe/billing.ts` does.
- **Key permissions** (checked 2026-10-03): read on Subscriptions, Invoices, Checkout Sessions, Customers; write on Customers,
  Checkout Sessions (create, expire), Subscriptions (cancel a duplicate), Customer portal, Billing Meter Events.
- **Secrets** on Worker `revenuedot`: `REVENUEDOT_BILLING_STRIPE_SECRET_KEY`, `REVENUEDOT_BILLING_STRIPE_WEBHOOK_SECRET`,
  `REVENUEDOT_BILLING_PRICE_PRO` (the metered price; the server falls back to the old name `REVENUEDOT_BILLING_PRICE_STANDARD`,
  so the existing secret keeps working until it is renamed), `REVENUEDOT_BILLING_LIVE`. Optional: `REVENUEDOT_BILLING_METER_EVENT`,
  `REVENUEDOT_BILLING_PLANS` (JSON plan table, replaces `apps/server/src/services/billing/plans.ts` without a deploy). Rotate
  by piping the new value into `cf workers secrets update --worker revenuedot`, never through a file.
- A live key (`sk_live_`, `rk_live_`) is refused unless `REVENUEDOT_BILLING_LIVE=true`, so no development machine can charge anyone.

### The go-live gate (operations)
The gate is on wherever billing is on: the Cloud edition with working Stripe secrets (`gateOn` in
`apps/server/src/services/billing/gate.ts`). A self-hosted server, or Cloud without Stripe set up, has no gate.
- **Live.** Each billing pass marks an owner live at its first live sale: a production `purchase`, `renewal` or `one_time`
  with `revenue_usd > 0`, not imported and not moved in. It sets `billing_accounts.live_at` and `grace_ends_at` (14 days
  later). Accounts already live when the gate shipped got their 14 days from the first pass.
- **Stages.** Building (no live sale), grace (live, no plan, before `grace_ends_at`), paused (live, no plan, after it) and
  active (Pro `active` or `past_due`, or Enterprise). Find paused accounts with
  `SELECT user_id, live_at, grace_ends_at FROM billing_accounts WHERE plan NOT IN ('pro','enterprise') AND grace_ends_at <= now()`.
- **What pauses.** API v2 and dashboard reads of live data answer `402 plan_required` (`routes/v2/live-gate.ts` lists the
  paths); paywall, experiment and targeting edits answer 402; production webhook and integration deliveries are set to
  `held`. Held deliveries go out oldest first on the first tick after the owner starts Pro; after 30 days they are marked
  failed.
- **What never pauses.** The SDK and every SDK endpoint, purchase verification, entitlements, store notifications, REST v1
  subscriber reads, REST v2 reads of one customer with a secret key, and every sandbox read.
- **Emails.** At most three per go-live, recorded in `billing_notices`: `live_grace` at the first live sale, `live_reminder`
  two days before `grace_ends_at`, `live_paused` when paused.
- **Give an account more time.** Move its date forward:
  `UPDATE billing_accounts SET grace_ends_at = now() + interval '14 days' WHERE user_id = '...'`. Held deliveries release on
  the next tick. Do this only on Kai's say-so.
- **Enterprise.** Set `plan = 'enterprise'` on the account's `billing_accounts` row when the contract is signed; the gate
  then never applies.

Prove a change before shipping it: `pnpm tsx scripts/e2e/real-stripe/billing.ts` (real sandbox Checkout, webhooks, meter,
test clock renewal, declined card, recovery, portal), plus `apps/server/test/billing.test.ts` and
`apps/dashboard/e2e/billing.spec.ts`.

## Onboarding and growth emails (off until `REVENUEDOT_JOURNEYS=on`)
Spec: `prd/onboarding-emails/PRD.md`. The cron tick picks at most one email per account every 5 minutes from 12 steps
(welcome to upgrade) and sends it from `RevenueDot <hello@mail.revenuedot.app>`, Reply-To `hello@revenuedot.app`.
- **Secrets** on Worker `revenuedot`: `REVENUEDOT_JOURNEYS` (`on` sends; anything else is off), `REVENUEDOT_JOURNEYS_SINCE`
  (ISO time; onboarding steps go only to accounts created after it), `REVENUEDOT_JOURNEYS_EXCLUDE` (comma list of domains
  and addresses never emailed, for example `circo.so,revenuedot.app`). Set with
  `printf %s on | cf workers secrets update REVENUEDOT_JOURNEYS --worker revenuedot`; turning it off takes effect on the next tick.
- **Preview every email** with real sample data: `ALL_VIDEOS=1 pnpm tsx scripts/journey-previews.ts /tmp/journeys`.
- **Video covers** (`apps/site/public/email/*.jpg`): `node apps/site/scripts/email-covers.mjs <posters-dir>`; a video shows in
  emails once `ready: true` in `apps/server/src/mail/journeys.ts` and its `/watch/<name>` page exists (`apps/site/src/lib/videos.mjs`).
- **What was sent:** `journey_sends` (one row per person and step). Unsubscribes set `users.product_emails = false`.

## Full-export archives in R2 (manual step, needs Kai's approval)

Exports and moves (`prd/moves-export/PRD.md`) work on Cloud today with the archive files in Postgres (`archive_blobs`,
deleted after 7 days). To keep them in R2 instead: create a bucket (for example `revenuedot-exports`) in the Circo
account (Cloudflare dashboard → R2 → Create bucket), then set `REVENUEDOT_EXPORTS_BUCKET=revenuedot-exports` in the
deploy environment (`.github/workflows/deploy.yml` and `scripts/deploy-cloud.sh`). `cloudflare.config.ts` then binds it
as `EXPORTS`.

## Workers differences from self-host

- Password hashing uses 100,000 PBKDF2 iterations (the Workers WebCrypto cap) on both builds. Hashes made with more
  iterations by older self-host builds cannot be verified on Workers.
- The Worker runs next to the database (`placement: { region: "gcp:us-west2" }` in `cloudflare.config.ts`), not in
  the caller's nearest location. A receipt or an App Store notification makes 30 to 150 queries one after another; from
  Tokyo or Virginia each took about 200 ms, so receipts took 25 s and Apple timed out notifications (issues
  [#209](https://github.com/revenuedot/revenuedot/issues/209), [#211](https://github.com/revenuedot/revenuedot/issues/211)).
  From gcp:us-west2 a query takes about 30 ms. If the Railway production Postgres moves region, move the placement too.
- Cloudflare does not place `scheduled()` handlers ([Placement](https://developers.cloudflare.com/workers/configuration/placement/)):
  the every-minute cron ran on any machine, where each query took 100 to 180 ms (seen 2026-12-20 during App Store history
  imports). So `scheduled()` sends a signed request to the Worker itself through the `SELF` service binding, and the
  placed `fetch()` handler accepts it at once (202) and runs the tick and the scheduled jobs while the response streams
  (`src/cron-relay.ts`). Only a relay that never started (a throw before an answer, or any answer but 202, such as an older
  version's 404 during a deploy) makes the cron run the work where it is. Cron logs appear under that `fetch` request.
- Hyperdrive query caching is off on the config `revenuedot` (`caching.disabled`, set 2026-12-14). Hyperdrive never
  invalidates a cached read after a write, so a cached read could show entitlements from before a purchase.
- Each request opens its own Postgres connection (Hyperdrive pools). Webhook deliveries kicked by a request run after
  the response on that request's connection; the every-minute cron runs expirations, voided purchases and deliveries.
- Email goes through the `EMAIL` `send_email` binding (Cloudflare Email Service, sender `no-reply@mail.revenuedot.app`)
  with the structured `send()`. Its `headers` field carries win-back and payment-recovery email's RFC 8058 one-click
  headers (`List-Unsubscribe`, `List-Unsubscribe-Post`); Cloudflare rejects the whole send if `List-Unsubscribe` is not
  angle-bracketed https or mailto, so the server sends them only when its public URL is https
  ([Email headers](https://developers.cloudflare.com/email-service/reference/headers/)). Self-host SMTP sends the same headers.
