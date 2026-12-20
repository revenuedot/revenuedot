import { and, desc, eq, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { expirationReasonOf } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import { subRowToDomain } from "../repo/customers.js";
import { recordEvent } from "./events.js";
import { notMoving } from "./archive/moving.js";

const { subscriptions, customers, customerAliases } = schema;
const S = subscriptions;

/**
 * `subscriptions.expired_event_at` of a period a replay of store history wrote: not null, so the expiry sweep leaves it
 * alone while the replay may still reach its renewal; the run settles it when it ends (services/apple-history.ts).
 */
export const REPLAY_PENDING = new Date(0);
export const isPending = (d: Date | null | undefined) => !!d && d.getTime() === REPLAY_PENDING.getTime();
/**
 * The mark an import by transaction id (services/apple-transactions.ts) gives a period it writes quietly, until it settles
 * it right after: unlike REPLAY_PENDING, a tick's settle of a replay's leftovers leaves it alone, except one an import
 * left behind (it failed mid-way) for over 10 minutes.
 */
export const IMPORT_PENDING = new Date(1);
const IMPORT_STALE_MS = 10 * 60_000;

/** No open import of notification history for the app. */
const notReplaying = (appId: AnyColumn | SQL): SQL =>
  sql`(${appId} IS NULL OR ${appId} NOT IN (SELECT "app_id" FROM "apple_history_imports" WHERE "status" IN ('queued', 'running')))`;

/**
 * Records EXPIRATION for an ended subscription. `deliver: false` (a replay of store history) keeps it out of webhooks and
 * integrations; `at` dates the event when the period ended (the row is written `now`).
 */
export async function recordExpiration(db: DB, s: typeof subscriptions.$inferSelect, now: Date, opts: { deliver?: boolean; at?: Date } = {}) {
  // The chain's owner as stored now: a receipt post may have merged the owner the caller read into another customer.
  const [current] = await db.select({ customerId: subscriptions.customerId }).from(subscriptions).where(eq(subscriptions.id, s.id));
  const [customer] = await db.select().from(customers).where(eq(customers.id, current?.customerId ?? s.customerId));
  if (!customer) return;
  const aliases = await db.select({ a: customerAliases.appUserId }).from(customerAliases).where(eq(customerAliases.customerId, customer.id));
  const appUserId = aliases.find((a) => !a.a.startsWith("$RCAnonymousID:"))?.a ?? customer.originalAppUserId;
  const d = subRowToDomain(s);
  if (!s.refundedAt) {
    await recordEvent(db, {
      projectId: s.projectId, appId: s.appId, customer, appUserId,
      derived: { type: "EXPIRATION", expirationReason: expirationReasonOf(d) },
      subject: {
        store: d.store, productId: d.productIdentifier, productPlanId: d.productPlanIdentifier, periodType: d.periodType,
        purchasedAt: d.purchaseDate, expiresAt: d.expiresDate, transactionId: d.storeTransactionId ?? null,
        originalTransactionId: d.originalTransactionId ?? s.storeKey, isSandbox: d.isSandbox, isFamilyShare: d.ownershipType === "FAMILY_SHARED",
        countryCode: s.countryCode, price: d.price, priceUsd: s.priceUsd, presentedOfferingId: s.presentedOfferingId,
      },
      now, deliver: opts.deliver, at: opts.at,
    });
  }
}

/**
 * Every period the replay writes is marked pending (services/purchases.ts REPLAY_PENDING), so the expiry sweep never
 * announces an old period's end while the replay has yet to reach its renewal. When the run ends (done or failed), each
 * chain still pending is settled: a period that ended before the run was queued (`before`) gets its EXPIRATION, dated at
 * its end and delivered nowhere; any other goes back to the sweep, which announces its end as usual. Without a run
 * (`before` null: the app or its run is gone), an ended period is settled quietly.
 */
export async function settleReplayedChains(db: DB, appId: string | null, before: Date | null, more: () => boolean): Promise<{ count: number; complete: boolean }> {
  let count = 0;
  const now = new Date();
  while (more()) {
    const batch = await db.select().from(S).where(and(appId ? eq(S.appId, appId) : sql`true`, eq(S.expiredEventAt, REPLAY_PENDING))).limit(200);
    if (!batch.length) return { count, complete: true };
    for (const s of batch) {
      if (!more()) return { count, complete: false };
      const end = s.gracePeriodExpiresDate && s.expiresDate && s.gracePeriodExpiresDate > s.expiresDate ? s.gracePeriodExpiresDate : s.expiresDate;
      const history = !!end && !s.refundedAt && end <= (before ?? now);
      await db.transaction(async (tx) => {
        const [claimed] = await tx.update(S).set({ expiredEventAt: history ? end : null }).where(and(eq(S.id, s.id), eq(S.expiredEventAt, REPLAY_PENDING))).returning({ id: S.id });
        if (claimed && history) { await recordExpiration(tx as unknown as DB, s, now, { deliver: false, at: end! }); count++; }
      });
    }
  }
  return { count, complete: false };
}

/**
 * Settles one chain a quiet write left pending, at once (an import that read the chain's current state from the store,
 * so no later notification of it is coming): a period that ended by `before` gets its EXPIRATION, dated at its end and
 * delivered nowhere; any other goes back to the sweep. Returns whether an EXPIRATION was recorded.
 */
export async function settlePendingChain(db: DB, subscriptionId: string, before: Date, mark: Date = IMPORT_PENDING): Promise<boolean> {
  const [s] = await db.select().from(S).where(and(eq(S.id, subscriptionId), eq(S.expiredEventAt, mark)));
  if (!s) return false;
  const end = s.gracePeriodExpiresDate && s.expiresDate && s.gracePeriodExpiresDate > s.expiresDate ? s.gracePeriodExpiresDate : s.expiresDate;
  const history = !!end && !s.refundedAt && end <= before;
  let recorded = false;
  await db.transaction(async (tx) => {
    const [claimed] = await tx.update(S).set({ expiredEventAt: history ? end : null }).where(and(eq(S.id, s.id), eq(S.expiredEventAt, mark))).returning({ id: S.id });
    if (claimed && history) { await recordExpiration(tx as unknown as DB, s, before, { deliver: false, at: end! }); recorded = true; }
  });
  return recorded;
}

/** Import marks a failed import left behind: settled as of the import's write (`updated_at`). */
async function settleStaleImportMarks(db: DB, limit: number): Promise<number> {
  const stale = await db.select({ id: S.id, at: S.updatedAt }).from(S)
    .where(and(eq(S.expiredEventAt, IMPORT_PENDING), sql`${S.updatedAt} < ${new Date(Date.now() - IMPORT_STALE_MS).toISOString()}::timestamptz`, notMoving(S.projectId))).limit(limit);
  for (const s of stale) await settlePendingChain(db, s.id, s.at, IMPORT_PENDING);
  return stale.length;
}

/**
 * Pending marks no run will settle (a failed run's settle ran out of time or threw, the app was deleted or the project
 * moved mid-run): settled by the tick once no import of that app is open, by the same rule as the run's own settle,
 * against the app's last run's end date (now when the app has none): a period that ended before it is settled quietly,
 * any other goes back to the sweep.
 */
export async function settleOrphanedPending(db: DB, limit = 100): Promise<number> {
  const imports = await settleStaleImportMarks(db, limit);
  const orphans = await db.select({ id: S.id }).from(S).where(and(eq(S.expiredEventAt, REPLAY_PENDING), notReplaying(S.appId), notMoving(S.projectId))).limit(limit);
  if (!orphans.length) return imports;
  let n = 0;
  const H = schema.appleHistoryImports;
  const cutoffs = new Map<string, Date | null>();
  for (const o of orphans) {
    const [s] = await db.select().from(S).where(and(eq(S.id, o.id), eq(S.expiredEventAt, REPLAY_PENDING)));
    if (!s) continue;
    const end = s.gracePeriodExpiresDate && s.expiresDate && s.gracePeriodExpiresDate > s.expiresDate ? s.gracePeriodExpiresDate : s.expiresDate;
    const now = new Date();
    if (s.appId && !cutoffs.has(s.appId)) {
      const [last] = await db.select({ endDate: H.endDate }).from(H).where(eq(H.appId, s.appId)).orderBy(desc(H.createdAt)).limit(1);
      cutoffs.set(s.appId, last?.endDate ?? null);
    }
    const before = (s.appId ? cutoffs.get(s.appId) : null) ?? now;
    const history = !!end && !s.refundedAt && end <= before;
    await db.transaction(async (tx) => {
      const [claimed] = await tx.update(S).set({ expiredEventAt: history ? end : null }).where(and(eq(S.id, s.id), eq(S.expiredEventAt, REPLAY_PENDING))).returning({ id: S.id });
      if (claimed && history) await recordExpiration(tx as unknown as DB, s, now, { deliver: false, at: end! });
    });
    n++;
  }
  return n + imports;
}
