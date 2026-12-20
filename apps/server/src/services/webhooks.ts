import { and, asc, desc, eq, inArray, lt, lte, ne, not, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { schema, type DB, type DeliveryAttempt } from "@revenuedot/db";
import { webhookStore, type Store } from "@revenuedot/core";
import { notMoving } from "./archive/moving.js";
import { outboundUrlProblem } from "./outbound.js";

const { webhookDeliveries, webhooks, events } = schema;

/**
 * Retry schedule after a failed attempt: 2.5, 5, 10, 20, 40 minutes (RevenueCat's, about 80 minutes in all:
 * https://www.revenuecat.com/docs/integrations/webhooks), then give up. Each retry is due at an absolute time and goes
 * out at the first job run after it: within 30 seconds on Node (REVENUEDOT_TICK_INTERVAL_MS), within a minute on the
 * Worker's cron, so the 2.5-minute retry leaves 2.5 to 3.5 minutes after the failure.
 */
export const RETRY_MINUTES = [2.5, 5, 10, 20, 40];

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The signature headers every delivery carries, with the same value: `X-RevenueDot-Webhook-Signature` (read this one) and
 * `X-RevenueCat-Webhook-Signature`, kept so handlers written before the RevenueDot name keep working.
 */
export const SIGNATURE_HEADER = "X-RevenueDot-Webhook-Signature";
export const LEGACY_SIGNATURE_HEADER = "X-RevenueCat-Webhook-Signature";

/** `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, re-signed on every attempt. */
export async function signatureHeader(secret: string, body: string, now: Date): Promise<string> {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${await hmacHex(secret, `${t}.${body}`)}`;
}

export async function verifySignature(secret: string, body: string, header: string, toleranceSec = 300, now = new Date()): Promise<boolean> {
  const m = /t=(\d+),v1=([0-9a-f]+)/.exec(header);
  if (!m) return false;
  if (Math.abs(now.getTime() / 1000 - Number(m[1])) > toleranceSec) return false;
  return (await hmacHex(secret, `${m[1]}.${body}`)) === m[2];
}

/** Attempts kept per delivery, and how much of each answer. */
export const ATTEMPT_LOG_MAX = 10, RESPONSE_LOG_CHARS = 4096;

// Names whose values are credentials: JSON fields and header-like "name: value" text end with one of these; query and
// form parameters also match `key`, `sig` and `signature` (Google API keys, signed URLs).
const SECRET_FIELD = "[A-Za-z0-9_-]*(?:token|secret|password|passwd|api_?key|apikey|api-key|authorization|private_key|credentials?)";
const SECRET_PARAM = `${SECRET_FIELD}|[A-Za-z0-9_-]*(?:key|sig|signature)|x-amz-credential`;
const SCRUB: [RegExp, string][] = [
  // https://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, "$1[redacted]@"],
  [new RegExp(`("${SECRET_FIELD}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, "gi"), '$1"[redacted]"'],
  [new RegExp(`(^|[?&;\\s"'])((?:${SECRET_PARAM})=)[^&#;\\s"'<>]+`, "gi"), "$1$2[redacted]"],
  // "X-Api-Key: 3f9a…" (a value long enough, with a digit, to be a credential rather than a word)
  [new RegExp(`(^|[\\s{,;])(${SECRET_FIELD}\\s*:\\s*)(?!Bearer\\b|Basic\\b)(?=[^\\s"',;}]*\\d)[^\\s"',;}]{12,}`, "gim"), "$1$2[redacted]"],
  [/\b(Bearer|Basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1$2[redacted]"],
  // Secret keys (sk_, rk_, whsec_), JWTs, Google API keys, Slack, GitHub and AWS access keys.
  [/\b(sk|rk|whsec)_[A-Za-z0-9_]{8,}/g, "$1_[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[redacted]"],
  [/\b(?:AIza[0-9A-Za-z_-]{30,}|xox[abposr]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted]"],
];

/**
 * Replaces the delivery's own secrets (an Authorization value also by its credential alone) and anything that looks
 * like one: bearer and basic credentials, URL passwords, secret-looking JSON fields, query and form parameters, secret
 * keys and well-known token formats. For logs and answers shown in the dashboard, never for what is sent.
 */
export function scrubSecrets(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  const all = secrets.flatMap((s) => (s ? [s, /^\w+\s+(\S.*)$/.exec(s.trim())?.[1] ?? ""] : []));
  for (const s of all.sort((a, b) => b.length - a.length)) if (s.length >= 4) out = out.split(s).join("[redacted]");
  for (const [re, to] of SCRUB) out = out.replace(re, to);
  return out;
}

/** The first `max` characters of a response body, without reading the rest of it. */
export async function readCapped(res: Response, max = RESPONSE_LOG_CHARS): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < max) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } finally { reader.cancel().catch(() => {}); }
  return out.slice(0, max);
}

/**
 * Why a webhook may not be sent to this URL, or null. Plain http to a public host stays allowed, also on Cloud (the
 * dashboard offers it for testing, and saved webhooks use it): only the host decides, as in outboundUrlProblem().
 */
export function webhookUrlProblem(raw: string, strictUrls: boolean): string | null {
  const problem = outboundUrlProblem(raw, strictUrls);
  return problem && strictUrls && /^http:/i.test(raw) ? outboundUrlProblem(raw.replace(/^http:/i, "https:"), strictUrls) : problem;
}

/**
 * Sends one delivery attempt. Only HTTP 200 counts as delivered. The URL is checked before every attempt (rows saved
 * before the check existed, `strictUrls` on Cloud) and redirects are not followed: a 3xx is a failed attempt whose body is
 * not kept, so an endpoint cannot bounce the request to the server's own network and have the answer shown.
 */
export async function attempt(db: DB, deliveryId: string, fetchImpl: typeof fetch, now: Date, timeoutMs = 60_000, strictUrls = false) {
  const [row] = await db.select({ d: webhookDeliveries, h: webhooks, e: events }).from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId)).innerJoin(events, eq(events.id, webhookDeliveries.eventId))
    .where(eq(webhookDeliveries.id, deliveryId));
  if (!row) return;
  const body = JSON.stringify(row.e.payload);
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "RevenueDot-Webhooks/1.0" };
  if (row.h.authorizationHeader) headers.authorization = row.h.authorizationHeader;
  const signature = await signatureHeader(row.h.signingSecret, body, now);
  headers[SIGNATURE_HEADER] = signature;
  headers[LEGACY_SIGNATURE_HEADER] = signature;
  const started = Date.now();
  let status: number | null = null;
  let error: string | null = null;
  let responseBody: string | null = null;
  const refused = webhookUrlProblem(row.h.url, strictUrls);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    if (refused) {
      error = `The webhook URL ${refused}. Change it in the webhook's settings.`;
    } else {
      // "manual" rather than "error": Workers do not accept redirect: "error".
      const res = await fetchImpl(row.h.url, { method: "POST", headers, body, signal: ctrl.signal, redirect: "manual" });
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        status = res.status || null;
        error = `The endpoint answered with a redirect${res.status ? ` (HTTP ${res.status})` : ""}, which is not followed. Use the final URL.`;
        res.body?.cancel().catch(() => {});
      } else {
        status = res.status;
        if (res.status !== 200) error = `HTTP ${res.status}`;
        // The answer is kept for the delivery details (first 4 KB); a body that fails to arrive does not change the outcome.
        responseBody = await readCapped(res).catch(() => null);
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
  }
  const ms = Date.now() - started;
  // Errors are shown to every role in the delivery log, answers to Admins and Developers: neither may carry a secret.
  const secrets = [row.h.authorizationHeader, row.h.signingSecret];
  if (error) error = scrubSecrets(error, secrets);
  const entry: DeliveryAttempt = {
    at: now.getTime(), status, ms, error: error?.slice(0, 500) ?? null,
    response_body: responseBody === null ? null : scrubSecrets(responseBody, secrets), signature,
  };
  const attempts = row.d.attempts + 1;
  const ok = status === 200;
  // A refused URL fails at once: retrying it cannot succeed until the URL is changed.
  const retryIn = refused ? undefined : RETRY_MINUTES[attempts - 1];
  await db.update(webhookDeliveries).set({
    attempts, responseStatus: status, responseMs: ms, lastError: ok ? null : error, attemptLog: [...(row.d.attemptLog ?? []), entry].slice(-ATTEMPT_LOG_MAX),
    status: ok ? "delivered" : retryIn === undefined ? "failed" : "pending",
    nextAttemptAt: ok || retryIn === undefined ? now : new Date(now.getTime() + retryIn * 60_000),
  }).where(eq(webhookDeliveries.id, deliveryId));
  // Attempts in a row that failed, per webhook: 5 or more opens the "webhook failing" alert (services/alerts.ts).
  await db.update(webhooks).set(ok ? { consecutiveFailures: 0, lastError: null } : { consecutiveFailures: sql`${webhooks.consecutiveFailures} + 1`, lastError: error?.slice(0, 500) ?? null })
    .where(eq(webhooks.id, row.h.id));
}

/** How long a claimed delivery is held by the job that claimed it: longer than one attempt's 60-second timeout. */
export const DELIVERY_LEASE_MS = 2 * 60_000;

/** Timeout for a single inline test delivery attempt so POST .../test answers promptly. */
export const INLINE_TEST_TIMEOUT_MS = 10_000;

/** Webhooks sent to at once by one job run (deliveries to the same webhook stay one at a time). */
const WEBHOOK_CONCURRENCY = 8;

const D = webhookDeliveries;
/** "sending": claimed by a job run, its lease in next_attempt_at; once the lease lapses (the run died) it is due again. */
const sendable = inArray(D.status, ["pending", "sending"]);
/** No other delivery to the same webhook is being sent under a live lease (by any run, on any replica). */
const webhookIdle = (now: Date) =>
  sql`not exists (select 1 from ${D} s where s.webhook_id = ${D.webhookId} and s.status = 'sending' and s.next_attempt_at > ${now.toISOString()}::timestamptz)`;

/**
 * Sends every due delivery, in batches of `limit`, claiming no more after `budgetMs`. Retries for a disabled webhook
 * wait until it is enabled again. Deliveries to one webhook go out one at a time, oldest first, even across job runs
 * (several self-hosted replicas, or the Worker's cron and request-kicked runs): a delivery is claimed (status "sending",
 * its lease 2 minutes past the claim) only while it is due and no other delivery to its webhook is being sent, so it is
 * never sent twice and never overtakes an earlier one in flight. Different webhooks are sent to in parallel. A run that
 * dies mid-attempt leaves the claim to lapse, and the delivery is sent again after it (at least once, as RevenueCat
 * does). `signal` (a replica draining on SIGTERM) stops it after the attempts in flight. `skip`: deliveries left in the
 * queue (Cloud's go-live gate, services/billing/gate.ts). `strictUrls` (Cloud): also refuse private and loopback URLs.
 */
export async function deliverDue(db: DB, fetchImpl: typeof fetch, now: Date, limit = 50, budgetMs = 20_000, signal?: AbortSignal, skip?: (eventId: SQLWrapper) => SQL, strictUrls = false) {
  const started = Date.now();
  const stop = () => signal?.aborted === true || Date.now() - started >= budgetMs;
  // `now` is when the job run started, possibly a while ago; a lease counts from the claim itself.
  const lease = () => new Date(Math.max(now.getTime(), Date.now()) + DELIVERY_LEASE_MS);
  // A webhook whose send broke off with an error (not an HTTP failure, which schedules a retry) gets nothing more in this
  // run, so its later deliveries do not overtake the one whose result is unknown.
  const broken = new Set<string>();
  let sent = 0;
  for (;;) {
    const due = await db.select({ id: D.id, webhookId: D.webhookId }).from(D)
      .innerJoin(webhooks, eq(webhooks.id, D.webhookId)).innerJoin(events, eq(events.id, D.eventId))
      .where(and(sendable, lte(D.nextAttemptAt, now), eq(webhooks.enabled, true), notMoving(webhooks.projectId), webhookIdle(now), skip ? not(skip(D.eventId)) : undefined))
      // A claim whose run died goes first: its lease moved its next attempt behind newer deliveries to the same webhook.
      // Events recorded at the same instant (one store notification can make two) keep the order they were recorded in.
      .orderBy(desc(sql`${D.status} = 'sending'`), asc(D.nextAttemptAt), asc(events.createdAt)).limit(limit);
    const byHook = new Map<string, string[]>();
    for (const d of due) if (!broken.has(d.webhookId)) byHook.set(d.webhookId, [...(byHook.get(d.webhookId) ?? []), d.id]);
    let claimedAny = false;
    const queues = [...byHook];
    const worker = async () => {
      for (let q = queues.shift(); q; q = queues.shift()) {
        const [webhookId, ids] = q;
        for (const id of ids) {
          // A replica that is shutting down, or a run out of time, finishes the attempts in flight and claims no more.
          if (stop()) return;
          try {
            const [claimed] = await db.update(D).set({ status: "sending", nextAttemptAt: lease() })
              .where(and(eq(D.id, id), sendable, lte(D.nextAttemptAt, now), webhookIdle(now))).returning({ id: D.id });
            // Sent or being sent by another run, or its webhook is busy: the rest of this webhook waits for a later run.
            if (!claimed) break;
            claimedAny = true;
            await attempt(db, id, fetchImpl, now, undefined, strictUrls);
            sent++;
          } catch (e) {
            // The claim stays and lapses, so the delivery is tried again later.
            console.error(`webhook delivery ${id} failed`, e);
            broken.add(webhookId);
            break;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WEBHOOK_CONCURRENCY, queues.length) }, worker));
    // Another full batch may be waiting (a burst of purchases); stop when the batch was short, nothing could be claimed
    // (another run holds them), or the time is up.
    if (due.length < limit || !claimedAny || stop()) return sent;
  }
}

/**
 * Attempts one queued delivery immediately under the same per-webhook lease `deliverDue` uses so a concurrent tick
 * never sends it twice or breaks ordering. If another delivery to the same webhook is already in flight, leaves the
 * row pending and returns it unchanged so the tick delivers it next.
 */
export async function deliverOneNow(
  db: DB,
  deliveryId: string,
  fetchImpl: typeof fetch,
  now: Date,
  timeoutMs = INLINE_TEST_TIMEOUT_MS,
  strictUrls = false,
): Promise<typeof webhookDeliveries.$inferSelect | null> {
  const lease = new Date(Math.max(now.getTime(), Date.now()) + DELIVERY_LEASE_MS);
  const [claimed] = await db.update(D).set({ status: "sending", nextAttemptAt: lease })
    .where(and(eq(D.id, deliveryId), eq(D.status, "pending"), lte(D.nextAttemptAt, now), webhookIdle(now)))
    .returning({ id: D.id });
  if (claimed) await attempt(db, deliveryId, fetchImpl, now, timeoutMs, strictUrls);
  const [updated] = await db.select().from(D).where(eq(D.id, deliveryId)).limit(1);
  return updated ?? null;
}

/**
 * Manual retry from the dashboard or API: queue it now, also when it waits for a scheduled retry. False while a job run
 * is sending it (its lease is live).
 */
export async function retryDelivery(db: DB, deliveryId: string, now: Date): Promise<boolean> {
  const rows = await db.update(D).set({ status: "pending", nextAttemptAt: now })
    .where(and(eq(D.id, deliveryId), or(ne(D.status, "sending"), lte(D.nextAttemptAt, now)))).returning({ id: D.id });
  return rows.length > 0;
}

const DAY = 86400_000;
/** How long attempt details (answers, signatures) are kept after each attempt. Delivery rows and events stay. */
export const ATTEMPT_LOG_DAYS = 30;

/**
 * Removes attempt details older than 30 days from webhook and integration deliveries; the deliveries keep their status,
 * attempt count and last answer status. A partial index on created_at finds rows that still hold details, so a run with
 * nothing to do costs one index probe a table. Works in batches until done or `budgetMs` is spent (the rest waits for the
 * next tick), so a backlog never grows faster than it is cleared. Returns how many deliveries changed.
 */
export async function pruneAttemptLogs(db: DB, now: Date, { batch = 1000, budgetMs = 3000 } = {}) {
  const started = Date.now();
  const cutoff = new Date(now.getTime() - ATTEMPT_LOG_DAYS * DAY);
  const cutoffMs = cutoff.getTime();
  let n = 0;
  for (const T of [webhookDeliveries, schema.integrationDeliveries]) {
    for (;;) {
      // Attempts are kept oldest first, so a row is due when its first attempt is older than the cutoff.
      const due = db.select({ id: T.id }).from(T)
        .where(and(lt(T.createdAt, cutoff), sql`${T.attemptLog} <> '[]'::jsonb`, sql`(${T.attemptLog}->0->>'at')::bigint < ${cutoffMs}`)).limit(batch);
      const done = await db.update(T).set({
        attemptLog: sql`coalesce((select jsonb_agg(a.x order by a.i) from jsonb_array_elements(${T.attemptLog}) with ordinality as a(x, i) where (a.x->>'at')::bigint >= ${cutoffMs}), '[]'::jsonb)`,
      }).where(inArray(T.id, due)).returning({ id: T.id });
      n += done.length;
      if (done.length < batch || Date.now() - started > budgetMs) break;
    }
  }
  return n;
}

/** "Bearer ••••••••": the scheme stays, the credential never leaves the server. */
export function maskAuthorization(v: string): string {
  const m = /^(\w+)\s+\S/.exec(v);
  return m ? `${m[1]} ••••••••` : "••••••••";
}
const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** A cURL command that repeats a request, with credentials left as placeholders (the caller's header values). */
export function curlFor(method: string, url: string, headers: { name: string; value: string }[], body: string | null): string {
  const lines = [`curl -X ${method} ${shq(url)}`, ...headers.map((h) => `-H ${shq(`${h.name}: ${h.value}`)}`)];
  if (body !== null) lines.push("--data-binary @- <<'BODY'");
  return lines.join(" \\\n  ") + (body !== null ? `\n${body}\nBODY` : "");
}

/** What a webhook delivery sends: method, URL, headers (Authorization masked) and the exact body. */
export function webhookRequest(w: { url: string; authorizationHeader: string | null }, payload: unknown, lastSignature: string | null) {
  const body = JSON.stringify(payload);
  const headers = [
    { name: "Content-Type", value: "application/json" }, { name: "User-Agent", value: "RevenueDot-Webhooks/1.0" },
    ...(w.authorizationHeader ? [{ name: "Authorization", value: maskAuthorization(w.authorizationHeader) }] : []),
    { name: SIGNATURE_HEADER, value: lastSignature ?? "t=<unix seconds>,v1=<HMAC-SHA256 of t.body>" },
    { name: LEGACY_SIGNATURE_HEADER, value: lastSignature ?? "t=<unix seconds>,v1=<HMAC-SHA256 of t.body>" },
  ];
  const curlHeaders = headers.map((h) => (h.name === "Authorization" ? { name: h.name, value: "<your Authorization header value>" } : h));
  return { method: "POST", url: w.url, headers, body, curl: curlFor("POST", w.url, curlHeaders, body) };
}

/** The status the API shows: a delivery being sent is still pending. */
export const apiDeliveryStatus = (status: string) => (status === "sending" ? "pending" : status);

/**
 * Queues a TEST event to one webhook, signed and logged like any delivery: the dashboard's "Send test", and the probe that
 * lets a "webhook failing" alert resolve once the endpoint works again (services/alerts.ts). Returns the delivery row.
 */
export async function queueTestDelivery(db: DB, w: typeof webhooks.$inferSelect, now: Date) {
  const apps = await db.select().from(schema.apps).where(eq(schema.apps.projectId, w.projectId));
  const app = (w.appId ? apps.find((x) => x.id === w.appId) : apps.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime())[0]) ?? null;
  const environment = w.environment === "production" ? "PRODUCTION" : "SANDBOX";
  const id = crypto.randomUUID().toUpperCase();
  const user = `$RCAnonymousID:${crypto.randomUUID().replace(/-/g, "")}`;
  const event = {
    id, type: "TEST", event_timestamp_ms: now.getTime(), app_id: app?.id ?? null, app_user_id: user, original_app_user_id: user, aliases: [user],
    product_id: "test_product", period_type: "NORMAL", purchased_at_ms: now.getTime(), expiration_at_ms: now.getTime() + 30 * 86400_000, environment,
    entitlement_id: null, entitlement_ids: null, presented_offering_id: null, transaction_id: "test_transaction_id", original_transaction_id: "test_original_transaction_id",
    is_family_share: false, country_code: "US", currency: "USD", price: 0, price_in_purchased_currency: 0, subscriber_attributes: {},
    store: webhookStore((app?.type ?? "app_store") as Store), takehome_percentage: 1, tax_percentage: 0, commission_percentage: 0, offer_code: null,
  };
  await db.insert(events).values({ id, projectId: w.projectId, customerId: null, type: "TEST", environment: environment.toLowerCase(), appId: app?.id ?? null, payload: { api_version: "1.0", event }, eventTimestampMs: now.getTime() });
  const [d] = await db.insert(webhookDeliveries).values({ id: crypto.randomUUID(), webhookId: w.id, eventId: id, nextAttemptAt: now, createdAt: now }).returning();
  return { delivery: d!, eventId: id };
}
