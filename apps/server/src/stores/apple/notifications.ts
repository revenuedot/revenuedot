import { Hono, type Context } from "hono";
import { and, eq, inArray, sql } from "drizzle-orm";
import { newId, type Store } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import type { AppRecord, Deps } from "../../context.js";
import { RCError } from "../../errors.js";
import { applyFromStore, recordPastRefund, recordPastSale } from "../../services/purchases.js";
import { adoptImportedChain } from "../../services/imported-chains.js";
import { handleConsumptionRequest, noteAppleRefund, noteRefundDeclined } from "../../services/refunds.js";
import type { AppRow, VerifiedSubscription } from "../types.js";
import { appleStoreOf, expectedBundleId, verifyRenewalJws, verifyTransactionJws, xcodeRootsOf } from "./index.js";
import { JwsError, verifyAppleJws } from "./jws.js";
import { fromTransaction, type AppleTransaction, type MapOptions } from "./map.js";
import { logRejected, tooManyRejected } from "../rejected.js";
import { withStoreSecretsOrNone } from "../../services/store-secrets.js";
import { outboundUrlProblem } from "../../services/outbound.js";

const { apps, storeNotifications, subscriptions, nonSubscriptions, appleHistoryImports, refundRequests } = schema;

const FORWARD_TIMEOUT_MS = 10_000;

/** ResponseBodyV2DecodedPayload (the fields we use). */
export interface NotificationPayload {
  notificationType: string;
  subtype?: string;
  notificationUUID?: string;
  signedDate?: number;
  data?: { appAppleId?: number; bundleId?: string; environment?: string; signedTransactionInfo?: string; signedRenewalInfo?: string; status?: number; consumptionRequestReason?: string };
  summary?: { bundleId?: string; environment?: string };
}

/** The payload does not belong to this app or cannot be applied: 400, so it shows up as failed in App Store Connect. */
class NotificationError extends Error {}

/**
 * Apple did not send this to this app: no JSON, no signedPayload, a JWS that does not verify, or a payload Apple signed for
 * another app (anyone holding any signed App Store payload could post it). A rejected request.
 */
class UnsignedError extends Error {}

/** Notification types whose signed transaction and renewal info describe a new state for the purchase. */
const STATE_CHANGES = new Set([
  "SUBSCRIBED", "DID_RENEW", "DID_FAIL_TO_RENEW", "GRACE_PERIOD_EXPIRED", "DID_CHANGE_RENEWAL_STATUS", "DID_CHANGE_RENEWAL_PREF",
  "EXPIRED", "REFUND", "REFUND_REVERSED", "REVOKE", "RENEWAL_EXTENDED", "OFFER_REDEEMED", "ONE_TIME_CHARGE", "PRICE_INCREASE",
]);

/** What the notification type itself tells us, for when the renewal info is missing or lags behind. */
function overrides(type: string, subtype?: string): Pick<MapOptions, "autoRenew" | "billingIssue" | "priceIncrease" | "cancelReason"> {
  switch (type) {
    case "DID_FAIL_TO_RENEW":
    case "GRACE_PERIOD_EXPIRED": return { billingIssue: true };
    case "DID_RENEW": return { billingIssue: false };
    case "DID_CHANGE_RENEWAL_STATUS":
      if (subtype === "AUTO_RENEW_DISABLED") return { autoRenew: false };
      if (subtype === "AUTO_RENEW_ENABLED") return { autoRenew: true };
      return {};
    case "EXPIRED":
      if (subtype === "BILLING_RETRY") return { billingIssue: true };
      if (subtype === "VOLUNTARY") return { autoRenew: false, billingIssue: false };
      if (subtype === "PRICE_INCREASE") return { autoRenew: false, billingIssue: false, cancelReason: "PRICE_INCREASE" };
      return {};
    case "PRICE_INCREASE":
      if (subtype === "PENDING") return { priceIncrease: "pending" };
      if (subtype === "ACCEPTED") return { priceIncrease: "accepted" };
      return {};
    default: return {};
  }
}

/** Verifies Apple's signature over the payload; every failure here is an UnsignedError. */
async function verify(raw: string, app: AppRow, now: Date): Promise<NotificationPayload> {
  let body: { signedPayload?: unknown };
  try { body = JSON.parse(raw); } catch { throw new UnsignedError("The body is not JSON."); }
  if (typeof body?.signedPayload !== "string") throw new UnsignedError("signedPayload is missing.");
  try {
    return await verifyAppleJws<NotificationPayload>(body.signedPayload, { xcodeRoots: xcodeRootsOf(app), now });
  } catch (e) {
    if (e instanceof JwsError) throw new UnsignedError(`The signed payload is not valid: ${e.message}.`);
    throw e;
  }
}

/** Checks a verified payload is a notification for this app. */
function checkApp(n: NotificationPayload, app: AppRow) {
  if (typeof n?.notificationType !== "string") throw new UnsignedError("The signed payload is not an App Store notification.");
  const bundleId = n.data?.bundleId ?? n.summary?.bundleId;
  const expected = expectedBundleId(app);
  if (!bundleId) throw new UnsignedError("The notification names no bundle id.");
  if (expected && bundleId !== expected) throw new UnsignedError(`The notification is for bundle id ${bundleId}, not ${expected}.`);
  const appAppleId = app.credentials?.app_apple_id;
  if (appAppleId && n.data?.environment === "Production" && n.data.appAppleId && String(n.data.appAppleId) !== String(appAppleId)) {
    throw new UnsignedError(`The notification is for Apple app id ${n.data.appAppleId}, not ${appAppleId}.`);
  }
}

async function existingFor(db: DB, projectId: string, store: Store, tx: AppleTransaction) {
  if (tx.type === "Auto-Renewable Subscription") {
    const [row] = await db.select().from(subscriptions)
      .where(and(eq(subscriptions.projectId, projectId), eq(subscriptions.store, store), eq(subscriptions.storeKey, tx.originalTransactionId))).limit(1);
    return row ? { kind: "subscription" as const, row } : null;
  }
  const [row] = await db.select().from(nonSubscriptions)
    .where(and(eq(nonSubscriptions.projectId, projectId), eq(nonSubscriptions.store, store), eq(nonSubscriptions.storeTransactionId, tx.transactionId))).limit(1);
  return row ? { kind: "non_subscription" as const, row } : null;
}

/**
 * A notification from Apple's notification history (services/apple-history.ts), applied as if it had just arrived but
 * quietly: unknown purchases are always created, events are dated at Apple's signedDate and delivered nowhere, and refund
 * requests are not answered again.
 */
export interface Replay { at: Date }

/**
 * `replay`: a quiet replay of history. `createIfUnknown`: create purchases RevenueDot does not know even with "Track new
 * purchases" off (a history import applying a notification Apple has not delivered yet, with deliveries as usual).
 */
interface ProcessOptions { replay?: Replay; createIfUnknown?: boolean; historyApplied?: boolean }

/**
 * While an app's history import is open, live notifications for purchases RevenueDot does not know yet create them, as
 * "Track new purchases" would: otherwise a renewal arriving now is dropped and the import later creates the chain at an
 * older period it then expires.
 */
async function historyImportOpen(db: DB, appId: string) {
  const [r] = await db.select({ id: appleHistoryImports.id }).from(appleHistoryImports)
    .where(and(eq(appleHistoryImports.appId, appId), inArray(appleHistoryImports.status, ["queued", "running"]))).limit(1);
  return !!r;
}

/** What applying one notification did: it changed or confirmed a known purchase, created one, or concerned none. */
export type Outcome = "known" | "created" | "unknown" | "skipped";

/**
 * Applies one verified notification. "known" or "created" is what moves the app's "last received" time.
 */
async function processNotification(deps: Deps, app: AppRecord, n: NotificationPayload, o: ProcessOptions = {}): Promise<Outcome> {
  const replay = o.replay;
  if (n.notificationType === "TEST" || n.summary) return replay ? "skipped" : "known";
  const d = n.data;
  if (!d?.signedTransactionInfo) return "unknown";
  // Replays never answer a refund request: Apple's 12-hour window is long gone.
  if (replay && n.notificationType === "CONSUMPTION_REQUEST") return "skipped";
  const now = deps.now();
  const opts = { bundleId: expectedBundleId(app), xcodeRoots: xcodeRootsOf(app), now, source: "device" as const };
  let tx: AppleTransaction;
  let renewal = null;
  try {
    tx = await verifyTransactionJws(d.signedTransactionInfo, opts);
    if (d.signedRenewalInfo) renewal = await verifyRenewalJws(d.signedRenewalInfo, opts);
  } catch (e) {
    if (e instanceof RCError && e.status === 400) throw new NotificationError(e.message);
    throw e;
  }
  // Refund Control: answer Apple's refund request, or record that Apple declined one (services/refunds.ts).
  if (n.notificationType === "CONSUMPTION_REQUEST") {
    await handleConsumptionRequest(deps, app, tx, { signedDate: n.signedDate, reason: d.consumptionRequestReason ?? null });
    return "known";
  }
  if (n.notificationType === "REFUND_DECLINED") {
    // A replay records a decline Refund Control never saw, and never overwrites an outcome it has (a later one included).
    if (replay) {
      const [rr] = await deps.db.select({ outcome: refundRequests.outcome }).from(refundRequests)
        .where(and(eq(refundRequests.projectId, app.projectId), eq(refundRequests.store, appleStoreOf(app)), eq(refundRequests.transactionId, tx.transactionId))).limit(1);
      if (rr && (rr.outcome === "approved" || rr.outcome === "declined")) return "skipped";
    }
    await noteRefundDeclined(deps, app, tx, n.signedDate ? new Date(n.signedDate) : now);
    return "known";
  }
  const store = appleStoreOf(app);
  if (tx.type === "Auto-Renewable Subscription") {
    // A chain imported under a guessed key takes Apple's original_transaction_id now.
    await adoptImportedChain(deps.db, app.projectId, { store, storeKey: tx.originalTransactionId, storeTransactionId: tx.transactionId, originalTransactionId: tx.originalTransactionId });
  }
  const existing = await existingFor(deps.db, app.projectId, store, tx);
  if (!STATE_CHANGES.has(n.notificationType)) return existing ? "known" : "unknown";
  // An older period (e.g. a refund of a past renewal) never rolls the chain back; RevenueCat reports only the latest period.
  if (existing?.kind === "subscription" && existing.row.purchaseDate.getTime() > tx.purchaseDate && existing.row.storeTransactionId !== tx.transactionId) {
    // A replay fills in the older period's sale first (once), so a refund of it below has a sale to reverse.
    if (replay) await recordPastSale(deps.db, { projectId: app.projectId, customerId: existing.row.customerId, appId: app.id, purchase: fromTransaction(tx, { store, detectedAt: now }) as VerifiedSubscription, now, fetch: deps.fetch });
    if (n.notificationType === "REFUND") {
      const at = tx.revocationDate ? new Date(tx.revocationDate) : now;
      await recordPastRefund(deps.db, { projectId: app.projectId, store, storeTransactionId: tx.transactionId, at, now });
      await noteAppleRefund(deps.db, app.projectId, store, tx.transactionId, at);
    }
    return "known";
  }
  const purchase = fromTransaction(tx, {
    store, renewal, detectedAt: n.signedDate ? new Date(n.signedDate) : now,
    previous: existing?.kind === "subscription" ? { unsubscribeDetectedAt: existing.row.unsubscribeDetectedAt, billingIssuesDetectedAt: existing.row.billingIssuesDetectedAt } : null,
    ...overrides(n.notificationType, n.subtype),
  });
  // The notification is Apple's newest word on this purchase: its signedDate versions the state it carries, for a
  // subscription chain and a one-time purchase alike (a late ONE_TIME_CHARGE must not undo a REFUND applied before it).
  if (typeof n.signedDate === "number" && n.signedDate > (purchase.storeVersion?.getTime() ?? 0)) purchase.storeVersion = new Date(n.signedDate);
  // A refund of an older period does not change the chain, but it still answers a refund request for that transaction.
  if (n.notificationType === "REFUND") await noteAppleRefund(deps.db, app.projectId, store, tx.transactionId, tx.revocationDate ? new Date(tx.revocationDate) : now);
  // A live notification for a period the replay left pending knows a gap is a real lapse only once the replay has
  // applied everything signed before that period ended.
  let historyApplied = o.historyApplied;
  if (!replay && historyApplied === undefined && existing?.kind === "subscription" && existing.row.expiredEventAt?.getTime() === 0) {
    const [run] = await deps.db.select({ cursor: appleHistoryImports.cursor }).from(appleHistoryImports)
      .where(and(eq(appleHistoryImports.appId, app.id), inArray(appleHistoryImports.status, ["queued", "running"]))).limit(1);
    // The replay has applied everything signed up to the end of the pending period: no renewal of it is still to come.
    const r = existing.row;
    const end = r.gracePeriodExpiresDate && r.expiresDate && r.gracePeriodExpiresDate > r.expiresDate ? r.gracePeriodExpiresDate : r.expiresDate;
    historyApplied = !!run?.cursor && !!end && run.cursor.getTime() >= end.getTime();
  }
  const applied = await applyFromStore(deps.db, {
    projectId: app.projectId, appId: app.id, purchase, now, historyApplied,
    createIfUnknown: replay || o.createIfUnknown ? true : app.credentials?.track_new_purchases === true
      || (!existing && tx.environment === "Production" && await historyImportOpen(deps.db, app.id)),
    appUserIdHint: tx.appAccountToken ?? null, fetch: deps.fetch,
    ...(replay ? { quiet: true, at: replay.at } : {}),
  });
  return existing ? "known" : applied ? "created" : "unknown";
}

/**
 * Verifies one signed payload from Apple's notification history and applies it quietly (see Replay), or with `live`
 * (one Apple has not delivered yet) as if it had just arrived, creating an unknown purchase and announcing it. Throws
 * NotificationError when the payload is not for this app or cannot be applied: the caller counts it as failed.
 */
export async function replayAppleNotification(deps: Deps, app: AppRecord, signedPayload: string, o: { live?: boolean } = {}): Promise<Outcome> {
  let n: NotificationPayload;
  try {
    n = await verifyAppleJws<NotificationPayload>(signedPayload, { xcodeRoots: xcodeRootsOf(app), now: deps.now() });
    checkApp(n, app);
  } catch (e) {
    if (e instanceof JwsError || e instanceof UnsignedError) throw new NotificationError(e.message);
    throw e;
  }
  try {
    return await processNotification(deps, app, n, o.live ? { createIfUnknown: true, historyApplied: true } : { replay: { at: new Date(n.signedDate ?? deps.now().getTime()) } });
  } catch (e) {
    if (e instanceof RCError && e.status === 400) throw new NotificationError(e.message);
    throw e;
  }
}

export { NotificationError };

/** Sends the exact body Apple sent to the app's forwarding URL (e.g. RevenueCat during a dual run) without delaying Apple. */
function forward(c: Context, db: DB, url: string, raw: string, contentType: string, notificationId: string) {
  const task = (async () => {
    let status = 0; // 0 = no response (network error or timeout)
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": contentType }, body: raw, signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS) });
      status = res.status;
    } catch { /* recorded as 0 */ }
    await db.update(storeNotifications).set({ forwardStatus: status }).where(eq(storeNotifications.id, notificationId));
  })().catch((e) => console.error("Recording an Apple notification forward failed", e));
  try { c.executionCtx.waitUntil(task); } catch { /* Node has no execution context; the promise runs on its own. */ }
}

/** A forward with no answer (0, also what a forward cancelled before its answer leaves) is tried once more after this long... */
export const FORWARD_RETRY_AFTER_MS = 2 * 60_000;
/** ...and not after this long, so a target that stays down is not sent a backlog later. */
export const FORWARD_RETRY_WITHIN_MS = 6 * 3_600_000;
/** A row claimed by a retry, and what stays when the retry got no answer either: never retried again. */
export const FORWARD_RETRY_FAILED = -1;

/**
 * The Worker cron's second try for Apple notifications whose forward got no answer, so a dual run's other server
 * (RevenueCat) still gets the event: Apple was already answered 200 and will not resend it. Rows are claimed (-1) before
 * sending, so overlapping cron runs never send one twice; the batch goes out in parallel, so a target that is down holds
 * the tick for one timeout at most. Rejected requests are not retried.
 */
export async function retryAppleForwards(db: DB, now: Date, fetchImpl: typeof fetch = fetch, opts: { strict?: boolean; limit?: number } = {}) {
  const res = await db.execute(sql`UPDATE store_notifications SET forward_status = ${FORWARD_RETRY_FAILED}
    WHERE id IN (
      SELECT n.id FROM store_notifications n JOIN apps a ON a.id = n.app_id
      WHERE a.notification_forward_url IS NOT NULL AND a.type IN ('app_store', 'mac_app_store') AND n.rejected = false
        AND n.forward_status = 0
        AND n.created_at BETWEEN ${new Date(now.getTime() - FORWARD_RETRY_WITHIN_MS).toISOString()} AND ${new Date(now.getTime() - FORWARD_RETRY_AFTER_MS).toISOString()}
      ORDER BY n.created_at LIMIT ${opts.limit ?? 20} FOR UPDATE OF n SKIP LOCKED)
    RETURNING id, body, app_id`);
  const claimed = (res as unknown as { rows?: { id: string; body: string; app_id: string }[] }).rows ?? (res as unknown as { id: string; body: string; app_id: string }[]);
  if (!claimed.length) return 0;
  const urls = new Map((await db.select({ id: apps.id, url: apps.notificationForwardUrl }).from(apps).where(inArray(apps.id, [...new Set(claimed.map((n) => n.app_id))]))).map((a) => [a.id, a.url]));
  const results = await Promise.all(claimed.map(async (n) => {
    const url = urls.get(n.app_id);
    if (!url || outboundUrlProblem(url, !!opts.strict)) return false;
    try {
      const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: n.body, redirect: "manual", signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS) });
      await db.update(storeNotifications).set({ forwardStatus: r.status }).where(eq(storeNotifications.id, n.id));
      return true;
    } catch { return false; }
  }));
  return results.filter(Boolean).length;
}

/**
 * App Store Server Notifications V2: POST /v1/notifications/apple/{appId} with `{ signedPayload }`.
 * Apple retries anything but 2xx, so valid payloads get 200 even when the purchase is unknown; 400 means the payload
 * cannot be verified (a rejected request, stores/rejected.ts) or does not belong to this app; 500 only for our own failures.
 */
export function appleNotificationRoutes(deps: Deps) {
  const r = new Hono();
  r.post("/:appId", async (c) => {
    const { db } = deps;
    const [app] = await db.select().from(apps).where(eq(apps.id, c.req.param("appId"))).limit(1);
    if (!app || (app.type !== "app_store" && app.type !== "mac_app_store")) return c.json({ error: "Unknown App Store app." }, 404);
    const raw = await c.req.text();
    const store = appleStoreOf(app);
    const contentType = c.req.header("content-type") ?? "application/json";
    // Apple's signature and this app first: anything else is a rejected request, which never changes the app's status.
    // It is still forwarded (within the rejected-request limit), so a dual run's other server decides for itself.
    let n: NotificationPayload | null = null;
    let verifyError: unknown = null;
    try { n = await verify(raw, app, deps.now()); checkApp(n, app); } catch (e) {
      if (!(e instanceof UnsignedError)) verifyError = e;
      else {
        const rejectedId = await logRejected(deps, c, app, { store, raw, error: `rejected: ${e.message}` });
        if (!rejectedId) return tooManyRejected(c);
        if (app.notificationForwardUrl) forward(c, db, app.notificationForwardUrl, raw, contentType, rejectedId);
        return c.json({ error: e.message }, 400);
      }
    }
    const id = newId("ntf_", 16);
    // 0 until the forward's answer is recorded: one the Worker cancels stays 0, and the cron retries it.
    await db.insert(storeNotifications).values({ id, projectId: app.projectId, appId: app.id, store, body: raw, receivedAt: deps.now(), forwardStatus: app.notificationForwardUrl ? 0 : null });
    if (app.notificationForwardUrl) forward(c, db, app.notificationForwardUrl, raw, contentType, id);
    const fail = async (status: 400 | 500, message: string) => {
      await db.update(storeNotifications).set({ error: message }).where(eq(storeNotifications.id, id));
      return c.json({ error: message }, status);
    };
    try {
      if (!n) throw verifyError;
      const env = n.data?.environment ?? n.summary?.environment;
      await db.update(storeNotifications).set({ type: n.notificationType, subtype: n.subtype ?? null, environment: env ? env.toLowerCase() : null })
        .where(eq(storeNotifications.id, id));
      // Only a request Apple signed gets the app's sealed In-App Purchase key (refund answers, re-reads), in memory only.
      const outcome = await processNotification(deps, await withStoreSecretsOrNone(deps, app), n);
      await db.update(storeNotifications).set({ processedAt: deps.now() }).where(eq(storeNotifications.id, id));
      if (outcome === "known" || outcome === "created") await db.update(apps).set({ lastNotificationAt: deps.now() }).where(eq(apps.id, app.id));
    } catch (e) {
      if (e instanceof NotificationError) return fail(400, e.message);
      console.error("Processing an Apple notification failed", e);
      return fail(500, "The notification could not be processed.");
    }
    deps.kick?.();
    return c.json({ ok: true });
  });
  return r;
}
