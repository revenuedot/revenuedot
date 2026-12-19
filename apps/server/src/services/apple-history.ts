import { and, asc, desc, eq, inArray, isNull, lte, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { newId } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { Codes, RCError } from "../errors.js";
import { AppleApiClientError, AppleRateLimitError } from "../stores/apple/api.js";
import { appleApiFor, readAppleSubscription } from "../stores/apple/index.js";
import { NotificationError, replayAppleNotification, type Outcome } from "../stores/apple/notifications.js";
import { notMoving } from "./archive/moving.js";
import { HISTORY_SOURCE, applyFromStore } from "./purchases.js";
import { appleKeySet, withStoreSecrets } from "./store-secrets.js";
import { recordExpiration } from "./expiration.js";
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
 *   the way) is read once from Get All Subscription Statuses and applied like a notification, with deliveries.
 */

const H = schema.appleHistoryImports;
const S = schema.subscriptions;
const T = schema.transactions;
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

/** The reconcile leaves an app alone while its history replays (the expiry sweep does too: services/tick.ts). */
const notReplaying = (appId: AnyColumn | SQL): SQL =>
  sql`(${appId} IS NULL OR ${appId} NOT IN (SELECT "app_id" FROM "apple_history_imports" WHERE "status" IN ('queued', 'running')))`;

export class HistoryImportError extends Error {
  constructor(public kind: "unsupported" | "credentials", message: string) { super(message); }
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
  // Expirations already due are announced as usual first: once the run is open the sweep skips the app, and the run
  // settles quietly only what is still unmarked when it ends (periods it replayed).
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
  const due = await deps.db.select({ id: H.id }).from(H)
    .where(and(inArray(H.status, ACTIVE), lte(H.nextAttemptAt, now), notMoving(H.projectId))).orderBy(asc(H.nextAttemptAt)).limit(opts.limit ?? 3);
  for (const r of due) {
    const left = budget - (Date.now() - started);
    if (left <= 1000) break;
    try {
      const w = await workRun(deps, r.id, now, left);
      if (w) { out.runs++; out.pages += w.pages; out.notifications += w.notifications; out.settled += w.settled; }
    } catch (e) {
      console.error(`apple history import ${r.id} failed`, e);
    }
  }
  return out;
}

/**
 * Claims one run and replays pages until Apple has no more or the budget is spent, then settles the periods the replay
 * left ended. Returns null when another tick holds the run.
 */
export async function workRun(deps: Deps, runId: string, now: Date, budgetMs: number) {
  const started = Date.now();
  const { db } = deps;
  const [run] = await db.update(H).set({ status: "running", nextAttemptAt: new Date(now.getTime() + LEASE_MS), startedAt: sql`coalesce(${H.startedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(H.id, runId), inArray(H.status, ACTIVE), lte(H.nextAttemptAt, now))).returning();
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
        const decoded = items.map((it) => ({ jws: it.signedPayload, signed: signedDateOf(it.signedPayload), retrying: stillRetrying(it.sendAttempts, realNow) })).sort((a, b) => a.signed - b.signed);
        for (const it of decoded) {
          try {
            // One Apple has not delivered yet (still retrying) is news: applied as if it had just arrived, announced as usual.
            // Apple's own retry then finds it applied and announces nothing twice.
            count(await replayAppleNotification(deps, app, it.jws, it.retrying ? { live: true } : {}));
          } catch (e) {
            if (!(e instanceof NotificationError)) throw e;
            counts.failed++;
            lastError = e.message;
          }
          if (it.signed > maxSigned) maxSigned = it.signed;
        }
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
    const settled = await settleReplayedChains(db, run.appId, run.createdAt, () => timeLeft() > 1000);
    work.settled = settled.count;
    await save(settled.complete ? { status: "done", finishedAt: deps.now(), nextAttemptAt: deps.now() } : { nextAttemptAt: deps.now() });
    return work;
  } catch (e) {
    await failed(db, run, e, deps.now());
    return work;
  }
}

/** Decides what an error means for the run: wait for Apple's rate limit, retry later, or give up. */
async function failed(db: DB, started: HistoryImport, e: unknown, now: Date) {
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
    // A failed run still settles what it replayed, so the expiry sweep never announces those periods late.
    await settleReplayedChains(db, run.appId, run.createdAt, () => true).catch((x) => console.error(`apple history import ${run.id}: settling failed`, x));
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

const signedDateOf = (jws: string): number => {
  try {
    const part = jws.split(".")[1] ?? "";
    const n = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as { signedDate?: unknown };
    return typeof n.signedDate === "number" ? n.signedDate : 0;
  } catch { return 0; }
};

/**
 * The replay dates events at Apple's time, so a period it applied that has since ended has no EXPIRATION yet, and the
 * expiry sweep (which skips the app while the run is open) would announce it months late. Each period the replay wrote
 * (its sale is `store_history`) that ended before the run was queued gets its EXPIRATION now, dated at its end and
 * delivered nowhere. Everything else (periods ending later, chains a live request wrote meanwhile) is left to the sweep,
 * which announces it as usual.
 */
export async function settleReplayedChains(db: DB, appId: string, before: Date, more: () => boolean): Promise<{ count: number; complete: boolean }> {
  let count = 0;
  const end = sql`coalesce(${S.gracePeriodExpiresDate}, ${S.expiresDate})`;
  while (more()) {
    // Only chains whose current period the replay wrote (its sale is `store_history`): one a live request created while
    // the run was open is left to the sweep, which announces it as usual once the run ends.
    const replayed = sql`exists (select 1 from ${T} where ${T.projectId} = ${S.projectId} and ${T.store} = ${S.store} and ${T.storeTransactionId} = ${S.storeTransactionId} and ${T.source} = ${HISTORY_SOURCE})`;
    const batch = await db.select().from(S).where(and(eq(S.appId, appId), isNull(S.expiredEventAt), sql`${S.expiresDate} IS NOT NULL`, sql`${end} <= ${before.toISOString()}::timestamptz`, replayed)).limit(200);
    if (!batch.length) return { count, complete: true };
    for (const s of batch) {
      const at = s.gracePeriodExpiresDate && s.expiresDate && s.gracePeriodExpiresDate > s.expiresDate ? s.gracePeriodExpiresDate : s.expiresDate!;
      await db.transaction(async (tx) => {
        const [claimed] = await tx.update(S).set({ expiredEventAt: at }).where(and(eq(S.id, s.id), isNull(S.expiredEventAt))).returning({ id: S.id });
        if (claimed) { await recordExpiration(tx as unknown as DB, s, new Date(), { deliver: false, at }); count++; }
      });
    }
  }
  return { count, complete: false };
}

export interface ReconcileResult { checked: number; changed: number }

/**
 * Reads from Apple the production App Store chains whose period (or grace period) ended at least `settleMs` ago and that
 * nothing has written since: a renewal, expiry or billing failure Apple sent did not reach us. Each is read once per
 * period (subscriptions.store_checked_at) with Get All Subscription Statuses and applied like a notification, so a
 * renewal found this way is announced as usual. Chains that ended more than `lookbackMs` ago are left alone.
 */
export async function reconcileAppleSubscriptions(deps: Deps, now: Date, opts: { limit?: number; budgetMs?: number; settleMs?: number; lookbackMs?: number } = {}): Promise<ReconcileResult> {
  const started = Date.now();
  const { db } = deps;
  const settle = new Date(now.getTime() - (opts.settleMs ?? 30 * 60_000));
  const since = new Date(now.getTime() - (opts.lookbackMs ?? 35 * DAY));
  const end = sql`coalesce(${S.gracePeriodExpiresDate}, ${S.expiresDate})`;
  const A = schema.apps;
  const due = await db.select({ id: S.id, appId: S.appId, projectId: S.projectId, storeKey: S.storeKey, updatedAt: S.updatedAt }).from(S).innerJoin(A, eq(A.id, S.appId)).where(and(
    inArray(S.store, APPLE_TYPES), eq(S.isSandbox, false),
    sql`${S.expiresDate} > ${since.toISOString()}::timestamptz`, sql`${S.expiresDate} <= ${settle.toISOString()}::timestamptz`, sql`${end} <= ${settle.toISOString()}::timestamptz`,
    isNull(S.refundedAt), sql`${S.updatedAt} < ${end}`, sql`(${S.storeCheckedAt} IS NULL OR ${S.storeCheckedAt} < ${end})`,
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
    try {
      const purchase = await readAppleSubscription(entry.api, entry.app, s.storeKey, "production", deps.now());
      if (purchase) await applyFromStore(db, { projectId: s.projectId, appId: s.appId!, purchase, now: deps.now(), fetch: deps.fetch });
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
    if (after && after.updatedAt.getTime() !== s.updatedAt.getTime()) out.changed++;
  }
  return out;
}
