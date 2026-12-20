import { and, asc, desc, eq, inArray, isNull, lte, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { newId } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { Codes, RCError } from "../errors.js";
import { AppleApiClientError, AppleRateLimitError } from "../stores/apple/api.js";
import { appleApiFor, readAppleSubscription } from "../stores/apple/index.js";
import { NotificationError, replayAppleNotification, type Outcome } from "../stores/apple/notifications.js";
import { notMoving } from "./archive/moving.js";
import { refreshImportedChain } from "./apple-transactions.js";
import { applyFromStore } from "./purchases.js";
import { appleKeySet, withStoreSecrets } from "./store-secrets.js";
import { settleReplayedChains } from "./expiration.js";
import { recordDueExpirations } from "./tick.js";

/**
 * The App Store's own record of an app's subscribers, with no other system in between (prd/apple-history/PRD.md):
 *
 * - Import history: Apple keeps every Server Notification V2 it sent for 180 days (Get Notification History). A run asks
 *   for that window a page of 20 at a time, oldest first, and replays each notification through the notification
 *   handler (stores/apple/notifications.ts), quietly: unknown purchases are created, events are dated at Apple's
 *   signedDate and sent to no webhook or integration, sales are marked `store_history`. Replaying is idempotent: a
 *   notification older than the stored state changes nothing (subscriptions.store_version), so a run can stop and start
 *   anywhere, and running it twice changes nothing. The cron works on a run within a time budget and records the signed
 *   date it reached (`cursor`) and Apple's pagination token, and the next tick carries on with it.
 * - Reconcile: a production App Store chain whose period ended with no word from Apple since (a notification lost on
 *   the way) is read once from Get All Subscription Statuses and applied like a notification, with deliveries. One an
 *   import wrote after its period ended is read like an import by transaction id, quietly.
 */

const H = schema.appleHistoryImports;
const S = schema.subscriptions;
const DAY = 86_400_000;
/** Apple keeps 180 days; the window starts a little later so a run queued now is still inside it when it first asks. */
export const HISTORY_DAYS = 180;
const START_MARGIN_MS = 15 * 60_000;
/** A tick holds a run this long; one that dies leaves it for the next tick after this. */
const LEASE_MS = 3 * 60_000;
/** A fresh query (Apple refused the token) starts this long before the last applied notification: Apple orders by send time, not exactly by signed date. */
const OVERLAP_MS = 10 * 60_000;
/** Failed attempts (Apple or the database unavailable) before a run is given up. */
const MAX_ATTEMPTS = 8;
const ACTIVE = ["queued", "running"];
const APPLE_TYPES = ["app_store", "mac_app_store"];

export type HistoryImport = typeof H.$inferSelect;
/** A run's columns to write; counters may be SQL increments. */
type RunUpdate = { [K in keyof typeof H.$inferInsert]?: (typeof H.$inferInsert)[K] | SQL };
type AppRow = typeof schema.apps.$inferSelect;

/** The reconcile leaves an app alone while its history replays (the replay brings every chain up to Apple's state). */
export const notReplaying = (appId: AnyColumn | SQL): SQL =>
  sql`(${appId} IS NULL OR ${appId} NOT IN (SELECT "app_id" FROM "apple_history_imports" WHERE "status" IN ('queued', 'running')))`;

export class HistoryImportError extends Error {
  constructor(public kind: "unsupported" | "credentials" | "busy", message: string) { super(message); }
}

/**
 * Queues an import of the app's last 180 days, or returns the one already queued or running. `trigger`: key_saved (the
 * In-App Purchase key was first saved), dashboard or api.
 */
export async function queueAppleHistoryImport(deps: Pick<Deps, "db" | "now">, app: AppRow, trigger: string): Promise<{ run: HistoryImport; queued: boolean }> {
  if (!APPLE_TYPES.includes(app.type)) throw new HistoryImportError("unsupported", "Only App Store apps have a notification history to import.");
  if (!appleKeySet(app)) throw new HistoryImportError("credentials", "Save the app's In-App Purchase key first: Apple's notification history needs it.");
  const now = deps.now();
  const [open] = await deps.db.select().from(H).where(and(eq(H.appId, app.id), inArray(H.status, ACTIVE))).orderBy(desc(H.createdAt)).limit(1);
  if (open) return { run: open, queued: false };
  // What a failed run left pending is settled against that run's end date first: a new run would settle it against its own.
  const [last] = await deps.db.select().from(H).where(eq(H.appId, app.id)).orderBy(desc(H.createdAt)).limit(1);
  if (last?.status === "failed") {
    const started = Date.now();
    const left = await settleReplayedChains(deps.db, app.id, last.endDate, () => Date.now() - started < 10_000);
    if (!left.complete) throw new HistoryImportError("busy", "The last import is still settling the subscriptions it replayed. Try again in a minute.");
  }
  // Expirations already due are announced as usual first, so nothing the app owes a webhook waits behind the run.
  await recordDueExpirations(deps.db, now, { appId: app.id });
  const [run] = await deps.db.insert(H).values({
    id: newId("ahi_", 16), projectId: app.projectId, appId: app.id, trigger,
    startDate: new Date(now.getTime() - HISTORY_DAYS * DAY + START_MARGIN_MS), endDate: now, nextAttemptAt: now, createdAt: now,
  }).returning();
  return { run: run!, queued: true };
}

/** Whether the app ever had an import (the first saved key queues one; later key changes do not). */
export async function hasHistoryImport(db: DB, appId: string) {
  const [r] = await db.select({ id: H.id }).from(H).where(eq(H.appId, appId)).limit(1);
  return !!r;
}

export async function historyImportsOf(db: DB, appId: string, limit = 5) {
  return db.select().from(H).where(eq(H.appId, appId)).orderBy(desc(H.createdAt)).limit(limit);
}

/** The API shape of a run. `through` is the signed date of the last notification applied; `progress` the share of the window behind it. */
export function historyImportShape(r: HistoryImport) {
  const span = Math.max(1, r.endDate.getTime() - r.startDate.getTime());
  const through = r.cursor ? Math.min(r.cursor.getTime(), r.endDate.getTime()) : null;
  return {
    object: "apple_history_import", id: r.id, app_id: r.appId, status: r.status, trigger: r.trigger,
    start_date: r.startDate.getTime(), end_date: r.endDate.getTime(), through,
    progress: r.status === "done" ? 1 : through === null ? 0 : Math.max(0, Math.min(1, (through - r.startDate.getTime()) / span)),
    pages: r.pages, notifications: r.notifications, known: r.known, created: r.created, skipped: r.skipped, failed: r.failed,
    last_error: r.lastError, created_at: r.createdAt.getTime(), started_at: r.startedAt?.getTime() ?? null, finished_at: r.finishedAt?.getTime() ?? null,
  };
}

export interface HistoryWork { runs: number; pages: number; notifications: number; settled: number }

/** Works on due runs for up to `budgetMs` (the scheduled job: the Worker's cron, the Node server's interval). */
export async function processAppleHistoryImports(deps: Deps, now: Date, opts: { budgetMs?: number; limit?: number } = {}): Promise<HistoryWork> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20_000;
  const out: HistoryWork = { runs: 0, pages: 0, notifications: 0, settled: 0 };
  const due = await deps.db.select({ id: H.id, appId: H.appId }).from(H)
    .where(and(inArray(H.status, ACTIVE), lte(H.nextAttemptAt, now), notMoving(H.projectId))).orderBy(asc(H.nextAttemptAt)).limit(opts.limit ?? 3);
  // Runs of different apps go side by side, each within the budget; an app's own runs (two queued at once) one at a time.
  const perApp = [...new Map(due.map((r) => [r.appId, r] as const)).values()];
  await Promise.all(perApp.map(async (r) => {
    const left = budget - (Date.now() - started);
    if (left <= 1000) return;
    try {
      const w = await workRun(deps, r.id, now, left);
      if (w) { out.runs++; out.pages += w.pages; out.notifications += w.notifications; out.settled += w.settled; }
    } catch (e) {
      console.error(`apple history import ${r.id} failed`, e);
    }
  }));
  return out;
}

/**
 * Claims one run and replays pages until Apple has no more or the budget is spent, then settles the periods the replay
 * left ended. Returns null when another tick holds the run.
 */
export async function workRun(deps: Deps, runId: string, now: Date, budgetMs: number) {
  const started = Date.now();
  const { db } = deps;
  // Never beside another run of the same app that a tick holds (overlapping cron runs, two queued at once).
  const sibling = sql`NOT EXISTS (SELECT 1 FROM "apple_history_imports" o WHERE o."app_id" = ${H.appId} AND o."id" <> ${H.id} AND o."status" = 'running' AND o."next_attempt_at" > ${now.toISOString()}::timestamptz)`;
  const [run] = await db.update(H).set({ status: "running", nextAttemptAt: new Date(now.getTime() + LEASE_MS), startedAt: sql`coalesce(${H.startedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(H.id, runId), inArray(H.status, ACTIVE), lte(H.nextAttemptAt, now), sibling)).returning();
  if (!run) return null;
  const work = { pages: 0, notifications: 0, settled: 0 };
  const save = (set: RunUpdate) => db.update(H).set(set).where(eq(H.id, run.id));
  const timeLeft = () => budgetMs - (Date.now() - started);
  let cursor = run.cursor;
  try {
    // A key that cannot be used (removed, incomplete, unopenable) ends the run like any other failure: it settles what it replayed.
    const [row] = await db.select().from(schema.apps).where(eq(schema.apps.id, run.appId));
    if (!row) throw new RCError(500, Codes.INVALID_APPLE_SUBSCRIPTION_KEY, "The app was deleted.");
    const app = await withStoreSecrets(deps, row) as AppRecord;
    const api = appleApiFor(deps.stores, app, deps.fetch, deps.now);
    if (!api) throw new RCError(500, Codes.INVALID_APPLE_SUBSCRIPTION_KEY, "The app has no In-App Purchase key.");
    const endMs = run.endDate.getTime();
    if (!cursor || cursor.getTime() < endMs) {
      // Carry on with the query Apple is paging through (its token), or start one from a little before the cursor.
      const floor = now.getTime() - HISTORY_DAYS * DAY + START_MARGIN_MS;
      // Apple's own limit decides whether the stored query is still valid (the margin is only for starting new ones).
      const resume = run.paginationToken && run.queryStart && run.queryStart.getTime() > now.getTime() - HISTORY_DAYS * DAY + 60_000;
      const startMs = resume ? run.queryStart!.getTime() : Math.max(run.startDate.getTime(), floor, cursor ? cursor.getTime() - OVERLAP_MS : 0);
      let token: string | null = resume ? run.paginationToken : null;
      let done = false;
      while (timeLeft() > 2000) {
        const body = await api.notificationHistory("production", { startDate: startMs, endDate: endMs }, token);
        const items = body?.notificationHistory ?? [];
        const realNow = deps.now().getTime();
        const counts = { known: 0, created: 0, skipped: 0, failed: 0 };
        const count = (o: Outcome) => { counts[o === "unknown" ? "skipped" : o]++; };
        let lastError: string | null = null;
        let maxSigned = cursor?.getTime() ?? 0;
        // Oldest first within the page too: Apple sorts by send time, which a retried notification can put out of order.
        const decoded = items.map((it) => ({ jws: it.signedPayload, signed: signedDateOf(it.signedPayload), keys: laneKeysOf(it.signedPayload), retrying: stillRetrying(it.sendAttempts, realNow) })).sort((a, b) => a.signed - b.signed);
        // Different subscription chains are independent: they replay side by side (each query waits on a round trip to
        // Postgres), while notifications of one chain, or of one customer (appAccountToken), stay in order in one lane.
        await pool(lanes(decoded), deps.appleHistoryConcurrency ?? CONCURRENCY, async (chain) => {
          for (const it of chain) {
            try {
              // One Apple has not delivered yet (still retrying) is news: applied as if it had just arrived, announced as usual.
              // Apple's own retry then finds it applied and announces nothing twice.
              count(await replayAppleNotification(deps, app, it.jws, it.retrying ? { live: true } : {}));
            } catch (e) {
              if (!(e instanceof NotificationError)) throw e;
              counts.failed++;
              lastError = e.message;
            }
          }
        });
        for (const it of decoded) if (it.signed > maxSigned) maxSigned = it.signed;
        work.pages++;
        work.notifications += items.length;
        cursor = maxSigned ? new Date(Math.min(maxSigned, endMs)) : cursor;
        done = !body?.hasMore || !body.paginationToken;
        if (done) cursor = run.endDate;
        await save({
          pages: sql`${H.pages} + 1`, notifications: sql`${H.notifications} + ${items.length}`,
          known: sql`${H.known} + ${counts.known}`, created: sql`${H.created} + ${counts.created}`, skipped: sql`${H.skipped} + ${counts.skipped}`, failed: sql`${H.failed} + ${counts.failed}`,
          // The page's own problem, or none: an earlier wait or failure no longer shows once a page goes through.
          cursor, attempts: 0, queryStart: done ? null : new Date(startMs), paginationToken: done ? null : body!.paginationToken!, lastError,
        });
        if (done) break;
        token = body!.paginationToken!;
      }
      if (!done) { await save({ nextAttemptAt: deps.now() }); return work; }
    }
    // Every page is applied: settle what the replay left ended, then the run is done.
    const settled = await settleReplayedChains(db, run.appId, run.endDate, () => timeLeft() > 1000);
    work.settled = settled.count;
    await save(settled.complete ? { status: "done", finishedAt: deps.now(), nextAttemptAt: deps.now() } : { nextAttemptAt: deps.now() });
    return work;
  } catch (e) {
    await failed(db, run, e, deps.now(), () => timeLeft() > 1000);
    return work;
  }
}

/** Decides what an error means for the run: wait for Apple's rate limit, retry later, or give up. */
async function failed(db: DB, started: HistoryImport, e: unknown, now: Date, more: () => boolean = () => true) {
  const save = (set: RunUpdate) => db.update(H).set(set).where(eq(H.id, started.id));
  // The row as this tick left it (pages it applied reset `attempts`; it may hold a newer pagination token).
  const [run] = await db.select().from(H).where(eq(H.id, started.id));
  if (!run) return;
  if (e instanceof AppleRateLimitError) {
    await save({ lastError: e.message, nextAttemptAt: new Date(now.getTime() + Math.max(60_000, e.retryAfterMs ?? 0)) });
    return;
  }
  const message = e instanceof Error ? e.message : String(e);
  // Apple refused the pagination token (expired, or its query fell out of the 180 days): a fresh query from the cursor.
  if (e instanceof AppleApiClientError && e.status === 400 && run.paginationToken) {
    await save({ paginationToken: null, queryStart: null, lastError: message, nextAttemptAt: now });
    return;
  }
  const final = (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY) || e instanceof AppleApiClientError || run.attempts + 1 >= MAX_ATTEMPTS;
  if (!(e instanceof RCError) && !(e instanceof AppleApiClientError)) console.error(`apple history import ${run.id}`, e);
  if (final) {
    // A failed run still settles what it replayed, within the tick's budget; what is left the tick settles as orphans
    // (services/expiration.ts settleOrphanedPending) once the run is no longer open.
    await settleReplayedChains(db, run.appId, run.endDate, more).catch((x) => console.error(`apple history import ${run.id}: settling failed`, x));
    await save({ status: "failed", lastError: message, finishedAt: now });
    return;
  }
  await save({ attempts: sql`${H.attempts} + 1`, lastError: message, nextAttemptAt: new Date(now.getTime() + Math.min(3_600_000, 60_000 * 2 ** run.attempts)) });
}

/**
 * Apple retries a notification it could not deliver up to five times, 1, 12, 24, 48 and 72 hours after the previous try
 * (production): https://developer.apple.com/documentation/appstoreservernotifications/responding-to-app-store-server-notifications
 */
const RETRY_AFTER_H = [1, 12, 24, 48, 72];
/** Slack for Apple's retry landing a little after its schedule, and for the history lagging behind it. */
const RETRY_SLACK_MS = 2 * 3_600_000;

/** Whether Apple will try to deliver this notification again: none of its tries succeeded and a retry is still due. */
export function stillRetrying(attempts: { attemptDate?: number; sendAttemptResult?: string }[] | undefined, nowMs: number): boolean {
  if (!attempts?.length) return false;
  if (attempts.some((a) => a.sendAttemptResult === "SUCCESS")) return false;
  const next = RETRY_AFTER_H[attempts.length - 1];
  if (next === undefined) return false;
  const last = Math.max(...attempts.map((a) => a.attemptDate ?? 0));
  return last > 0 && nowMs < last + next * 3_600_000 + RETRY_SLACK_MS;
}

/** Chains of a page replayed at once (the cron's Postgres client has a pool to match: entry.worker.ts). */
const CONCURRENCY = 6;

/** Runs `work` over `items`, at most `limit` at a time; the first error stops new work and is thrown once all settle. */
async function pool<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  let failure: unknown = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const item = items[next++]!;
      try { await work(item); } catch (e) { failure ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  if (failure !== null) throw failure;
}

const payloadOf = (jws: string | undefined): Record<string, unknown> | null => {
  try {
    const part = (jws ?? "").split(".")[1] ?? "";
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  } catch { return null; }
};

/**
 * What a notification must not race with, read without verifying (grouping only): its subscription chain (the
 * transaction's original id) and, when set, the customer its appAccountToken names.
 */
function laneKeysOf(jws: string): string[] {
  const data = (payloadOf(jws)?.data ?? null) as { signedTransactionInfo?: string } | null;
  const tx = payloadOf(data?.signedTransactionInfo);
  const id = tx?.originalTransactionId ?? tx?.transactionId;
  const keys = [typeof id === "string" && id ? `tx:${id}` : `jws:${jws}`];
  if (typeof tx?.appAccountToken === "string" && tx.appAccountToken) keys.push(`token:${tx.appAccountToken}`);
  return keys;
}

/** Splits a page (oldest first) into lanes: items sharing any key share a lane, in page order. */
function lanes<T extends { keys: string[] }>(items: T[]): T[][] {
  const parent = new Map<string, string>();
  const find = (k: string): string => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r; };
  for (const it of items) for (const k of it.keys) if (!parent.has(k)) parent.set(k, k);
  for (const it of items) for (const k of it.keys.slice(1)) parent.set(find(k), find(it.keys[0]!));
  const out = new Map<string, T[]>();
  for (const it of items) { const r = find(it.keys[0]!); out.set(r, [...(out.get(r) ?? []), it]); }
  return [...out.values()];
}

const signedDateOf = (jws: string): number => {
  try {
    const part = jws.split(".")[1] ?? "";
    const n = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { signedDate?: unknown };
    return typeof n.signedDate === "number" ? n.signedDate : 0;
  } catch { return 0; }
};

export interface ReconcileResult { checked: number; changed: number }

/**
 * Reads from Apple the production App Store chains whose period (or grace period) ended at least `settleMs` ago with no
 * word from Apple since. Each is read once per period (subscriptions.store_checked_at). Chains that ended more than
 * `lookbackMs` ago are left alone.
 *
 * - Nothing has written the chain since its period ended: a renewal, expiry or billing failure Apple sent did not reach
 *   us. It is read with Get All Subscription Statuses and applied like a notification, so a renewal found this way is
 *   announced as usual.
 * - An import wrote it after its period had ended (a migration import, a history replay whose last notification predates
 *   the end): its store version (Apple's signed date) is older than the end, or it has none. It is brought up to Apple's
 *   state like an import by transaction id (services/apple-transactions.ts refreshImportedChain), quietly: what Apple
 *   changed before the import is history, delivered nowhere.
 */
export async function reconcileAppleSubscriptions(deps: Deps, now: Date, opts: { limit?: number; budgetMs?: number; settleMs?: number; lookbackMs?: number } = {}): Promise<ReconcileResult> {
  const started = Date.now();
  const { db } = deps;
  const settle = new Date(now.getTime() - (opts.settleMs ?? 30 * 60_000));
  const since = new Date(now.getTime() - (opts.lookbackMs ?? 35 * DAY));
  const end = sql`coalesce(${S.gracePeriodExpiresDate}, ${S.expiresDate})`;
  const A = schema.apps;
  const due = await db.select({ id: S.id, appId: S.appId, projectId: S.projectId, storeKey: S.storeKey, updatedAt: S.updatedAt, writtenAfterEnd: sql<boolean>`${S.updatedAt} >= ${end}` }).from(S).innerJoin(A, eq(A.id, S.appId)).where(and(
    inArray(S.store, APPLE_TYPES), eq(S.isSandbox, false),
    sql`${S.expiresDate} > ${since.toISOString()}::timestamptz`, sql`${S.expiresDate} <= ${settle.toISOString()}::timestamptz`, sql`${end} <= ${settle.toISOString()}::timestamptz`,
    isNull(S.refundedAt), sql`(${S.updatedAt} < ${end} OR ${S.storeVersion} IS NULL OR ${S.storeVersion} < ${end})`, sql`(${S.storeCheckedAt} IS NULL OR ${S.storeCheckedAt} < ${end})`,
    inArray(A.type, APPLE_TYPES), sql`(${A.credentials} ? 'subscription_key_id' OR ${A.credentials} ? 'key_id')`,
    notMoving(S.projectId), notReplaying(S.appId),
  )).orderBy(desc(S.expiresDate)).limit(opts.limit ?? 40);
  const out: ReconcileResult = { checked: 0, changed: 0 };
  const apis = new Map<string, { app: AppRecord; api: NonNullable<ReturnType<typeof appleApiFor>> } | null>();
  for (const s of due) {
    if (Date.now() - started > (opts.budgetMs ?? 10_000)) break;
    if (!apis.has(s.appId!)) {
      const [row] = await db.select().from(A).where(eq(A.id, s.appId!));
      let entry: { app: AppRecord; api: NonNullable<ReturnType<typeof appleApiFor>> } | null = null;
      try {
        const app = row ? await withStoreSecrets(deps, row) as AppRecord : null;
        const api = app ? appleApiFor(deps.stores, app, deps.fetch, deps.now) : null;
        entry = app && api ? { app, api } : null;
      } catch (e) { console.warn(`reconcile: app ${s.appId} has unusable store credentials`, e instanceof Error ? e.message : e); }
      apis.set(s.appId!, entry);
    }
    const entry = apis.get(s.appId!);
    // No usable key: marked as read for this period, so these chains never crowd out other apps' (the next period is read again).
    if (!entry) { await db.update(S).set({ storeCheckedAt: deps.now() }).where(eq(S.id, s.id)); continue; }
    let refreshed: Awaited<ReturnType<typeof refreshImportedChain>> | null = null;
    try {
      if (s.writtenAfterEnd) refreshed = await refreshImportedChain(deps, entry.app, entry.api, s.storeKey);
      else {
        const purchase = await readAppleSubscription(entry.api, entry.app, s.storeKey, "production", deps.now());
        if (purchase) await applyFromStore(db, { projectId: s.projectId, appId: s.appId!, purchase, now: deps.now(), fetch: deps.fetch });
      }
    } catch (e) {
      // Apple's limit or an outage: stop and try the rest on the next run. A key Apple refuses: skip the app's chains this run.
      if (e instanceof AppleRateLimitError || (e instanceof RCError && e.status === 503)) break;
      if (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY) {
        apis.set(s.appId!, null);
        await db.update(S).set({ storeCheckedAt: deps.now() }).where(eq(S.id, s.id));
        continue;
      }
      if (!(e instanceof AppleApiClientError) && !(e instanceof RCError)) throw e;
    }
    const [after] = await db.update(S).set({ storeCheckedAt: deps.now() }).where(eq(S.id, s.id)).returning({ updatedAt: S.updatedAt });
    out.checked++;
    // An import-written chain's read always writes it (Apple signs each read anew): what counts is whether its state changed.
    if (refreshed ? refreshed.status === "updated" || refreshed.status === "created" : after && after.updatedAt.getTime() !== s.updatedAt.getTime()) out.changed++;
  }
  return out;
}

export { settleReplayedChains, settleOrphanedPending } from "./expiration.js";
