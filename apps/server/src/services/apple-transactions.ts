import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { Codes, RCError } from "../errors.js";
import { AppleApiClientError, AppleRateLimitError, type AppleEnv } from "../stores/apple/api.js";
import { appleApiFor, applePurchaseForTransaction, appleStoreOf } from "../stores/apple/index.js";
import { fromTransaction } from "../stores/apple/map.js";
import type { VerifiedPurchase, VerifiedSubscription } from "../stores/types.js";
import { IMPORT_PENDING, settlePendingChain, settleReplayedChains } from "./expiration.js";
import { applyFromStore, recordPastRefund, recordPastSale } from "./purchases.js";
import { appUserIdForToken } from "../repo/customers.js";
import { recordSubscriberAlias } from "./events.js";

/** What the ledger holds for a store transaction: a sale of it, and its refunds less reversals. */
async function bookedFor(db: Deps["db"], projectId: string, store: string, storeTransactionId: string) {
  const rows = await db.select({ kind: schema.transactions.kind }).from(schema.transactions)
    .where(and(eq(schema.transactions.projectId, projectId), eq(schema.transactions.store, store), eq(schema.transactions.storeTransactionId, storeTransactionId)));
  return {
    sold: rows.some((r) => r.kind === "purchase" || r.kind === "renewal" || r.kind === "trial" || r.kind === "one_time"),
    refunds: rows.filter((r) => r.kind === "refund").length - rows.filter((r) => r.kind === "refund_reversal").length,
  };
}

/**
 * Import by transaction id (prd/apple-history/PRD.md): App Store purchases another system knows by id (a RevenueCat
 * export, an app's own database) are read from Apple, the source of truth, and created or brought up to Apple's state on
 * the customer the caller names. It closes what Apple's notification history cannot: subscribers last billed more than
 * 180 days ago with no notification since.
 *
 * - Each id may be any transaction of the purchase: the chain's latest period and renewal state come from Get Transaction
 *   History and Get All Subscription Statuses; the chain's earlier periods go into the sales ledger once.
 * - History is quiet, like the history replay: no webhooks, integrations or first-sale emails; events are dated at
 *   Apple's dates and sales are marked `store_history`. A chain that has ended by now gets its EXPIRATION, delivered
 *   nowhere; one still running is left to the expiry sweep, which announces its end when it comes. News, applied live
 *   as the notification would be, is only a period RevenueDot lacked (by its start) and has not booked, billed within
 *   Apple's 7-day retry window, or a refund in that window neither the chain nor the ledger has (applied alone, after
 *   the rest of the correction quietly). A correction to the period RevenueDot already has (an import's view of
 *   auto-renew, a billing issue, a refund long ago) is history: delivered nowhere.
 * - The customer: the chain's current owner stays, unless it is an anonymous customer no app ever used (the history
 *   replay made it), which is merged into `app_user_id`. An unknown purchase is created on `app_user_id` (created if
 *   new), else on the transaction's appAccountToken, else on a new anonymous customer.
 * - Idempotent: Apple's current state is newer than anything stored, and running it twice changes nothing.
 */

export const MAX_ITEMS = 25;
const CONCURRENCY = 4;
const S = schema.subscriptions;
const N = schema.nonSubscriptions;

export interface TransactionItem { transaction_id: string; app_user_id?: string | null }
export type ItemStatus = "created" | "updated" | "unchanged" | "not_found" | "failed";
export interface ItemResult {
  transaction_id: string; status: ItemStatus; original_transaction_id: string | null; product_identifier: string | null;
  customer_id: string | null; app_user_id: string | null; expires_at: number | null; active: boolean | null; sales_added: number;
  /** For `failed`: why, and whether trying again later can help (Apple's rate limit or an outage). */
  error: string | null; retryable: boolean;
}

export class TransactionImportError extends Error {
  constructor(public kind: "unsupported" | "credentials" | "busy", message: string) { super(message); }
}

const blank = (id: string): ItemResult => ({
  transaction_id: id, status: "failed", original_transaction_id: null, product_identifier: null, customer_id: null, app_user_id: null,
  expires_at: null, active: null, sales_added: 0, error: null, retryable: false,
});

/** Imports up to MAX_ITEMS purchases by transaction id. Throws TransactionImportError when the app cannot import at all. */
export async function importAppleTransactions(deps: Deps, app: AppRecord, items: TransactionItem[], o: { environment?: AppleEnv } = {}): Promise<ItemResult[]> {
  if (app.type !== "app_store" && app.type !== "mac_app_store") throw new TransactionImportError("unsupported", "Only App Store apps can import purchases by transaction id.");
  const env = o.environment ?? "production";
  let api: ReturnType<typeof appleApiFor>;
  try {
    api = appleApiFor(deps.stores, app, deps.fetch, deps.now);
  } catch (e) {
    if (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY) throw new TransactionImportError("credentials", e.message);
    throw e;
  }
  if (!api) throw new TransactionImportError("credentials", "Save the app's In-App Purchase key first: reading purchases from Apple needs it.");
  const client = api;
  // The history replay settles what it marks pending when its run ends; a write beside it would settle the replay's marks early.
  const [open] = await deps.db.select({ id: schema.appleHistoryImports.id }).from(schema.appleHistoryImports)
    .where(and(eq(schema.appleHistoryImports.appId, app.id), inArray(schema.appleHistoryImports.status, ["queued", "running"]))).limit(1);
  if (open) throw new TransactionImportError("busy", "An import of Apple's notification history is running for this app. Try again when it is done.");
  // What an earlier replay left pending (it failed, or its settle ran out of time) is settled against that run's end date
  // first, as a new history import does: a live write here would hand such a long-ended chain to the sweep, which would
  // announce its EXPIRATION now.
  const [last] = await deps.db.select({ endDate: schema.appleHistoryImports.endDate }).from(schema.appleHistoryImports)
    .where(eq(schema.appleHistoryImports.appId, app.id)).orderBy(desc(schema.appleHistoryImports.createdAt)).limit(1);
  const started = Date.now();
  const left = await settleReplayedChains(deps.db, app.id, last?.endDate ?? null, () => Date.now() - started < 10_000);
  if (!left.complete) throw new TransactionImportError("busy", "The last import of Apple's notification history is still settling the subscriptions it replayed. Try again in a minute.");

  const seen = new Map<string, TransactionItem>();
  for (const it of items) if (!seen.has(it.transaction_id)) seen.set(it.transaction_id, it);
  const results = new Map<string, ItemResult>();
  let stopped: string | null = null;
  // One customer's purchases one after another (a merge moves their rows); different customers side by side.
  const lanes = new Map<string, TransactionItem[]>();
  for (const it of seen.values()) {
    const k = it.app_user_id ? `u:${it.app_user_id}` : `t:${it.transaction_id}`;
    lanes.set(k, [...(lanes.get(k) ?? []), it]);
  }
  const queue = [...lanes.values()];
  const retry: TransactionItem[] = [];
  const run = async (it: TransactionItem, last: boolean) => {
    if (stopped) { results.set(it.transaction_id, { ...blank(it.transaction_id), error: stopped, retryable: true }); return; }
    try {
      results.set(it.transaction_id, await importOne(deps, app, client, it, env, { newsOnly: true }));
    } catch (e) {
      if (e instanceof AppleRateLimitError) {
        stopped = "Apple's rate limit was reached. Try these again in a minute.";
        results.set(it.transaction_id, { ...blank(it.transaction_id), error: stopped, retryable: true });
      } else if (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY) {
        throw new TransactionImportError("credentials", e.message);
      } else if (e instanceof RCError && e.status === 503) {
        results.set(it.transaction_id, { ...blank(it.transaction_id), error: e.message, retryable: true });
      } else if (e instanceof AppleApiClientError) {
        results.set(it.transaction_id, { ...blank(it.transaction_id), status: e.status === 400 ? "not_found" : "failed", error: e.message });
      } else if (!last) {
        // Most likely a race with a concurrent write to the same chain: once more, alone, after the rest.
        retry.push(it);
      } else {
        console.error(`apple transaction import ${it.transaction_id} failed`, e);
        results.set(it.transaction_id, { ...blank(it.transaction_id), error: "The purchase could not be saved. Try again.", retryable: true });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    for (let lane = queue.shift(); lane; lane = queue.shift()) for (const it of lane) await run(it, false);
  }));
  for (const it of retry) await run(it, true);
  return [...seen.keys()].map((id) => results.get(id) ?? blank(id));
}

/**
 * Apple retries an undelivered notification for about 6.5 days (1, 12, 24, 48 and 72 hours apart), so a period billed
 * more recently may still be announced by one.
 */
const LIVE_WINDOW_MS = 7 * 86_400_000;

/**
 * The App Store reconcile's read of a chain an import wrote after its period had ended, with no word from Apple since
 * (services/apple-history.ts): brought up to Apple's state from Get Transaction History and Get All Subscription
 * Statuses, as an import by transaction id, with its missing earlier periods in the sales ledger. A change to the
 * stored period is history too (Apple made it before the import wrote the chain), so it reaches no webhook or
 * integration. News is decided as for every import by transaction id (importOne `newsOnly`). Production only, like
 * the reconcile.
 */
export async function refreshImportedChain(deps: Deps, app: AppRecord, api: NonNullable<ReturnType<typeof appleApiFor>>, originalTransactionId: string): Promise<ItemResult> {
  return importOne(deps, app, api, { transaction_id: originalTransactionId }, "production", { quietChanges: true, newsOnly: true });
}

/**
 * The daily App Store audit's heal (services/apple-audit.ts): a stored chain that differs from Apple is brought up to
 * Apple's state like refreshImportedChain, with its missing earlier periods and refunds in the sales ledger, quietly. A
 * correction to the period RevenueDot already has is history, however recent; news (delivered as the notification would
 * be) is only a period RevenueDot lacked that Apple billed within its retry window, or a refund within it that ended
 * access early. An unknown chain (`app_user_id` null) is created like an import by transaction id.
 */
export function healAppleChain(deps: Deps, app: AppRecord, api: NonNullable<ReturnType<typeof appleApiFor>>, transactionId: string): Promise<ItemResult> {
  return importOne(deps, app, api, { transaction_id: transactionId }, "production", { quietChanges: true, newsOnly: true });
}

async function importOne(deps: Deps, app: AppRecord, api: NonNullable<ReturnType<typeof appleApiFor>>, it: TransactionItem, env: AppleEnv, o: { quietChanges?: boolean; newsOnly?: boolean } = {}): Promise<ItemResult> {
  const { db } = deps;
  const now = deps.now();
  const store = appleStoreOf(app);
  // A status read keeps the stored detection times (the SDK's unsubscribeDetectedAt), as a notification does.
  // Matched like stored(): a chain imported under a later transaction id is the same chain.
  const previousOf = async (original: string, ids: string[]) => {
    const [row] = await db.select({ u: S.unsubscribeDetectedAt, b: S.billingIssuesDetectedAt, r: S.billingRetryEndedAt }).from(S)
      .where(and(eq(S.projectId, app.projectId), eq(S.store, store), chainMatch(original, ids)))
      .orderBy(sql`(${S.storeKey} = ${original}) desc`).limit(1);
    return row ? { unsubscribeDetectedAt: row.u, billingIssuesDetectedAt: row.b, billingRetryEndedAt: row.r } : null;
  };
  const found = await applePurchaseForTransaction(api, app, it.transaction_id, env, now, previousOf);
  if (!found) return { ...blank(it.transaction_id), status: "not_found", error: `The App Store (${env}) has no transaction ${it.transaction_id}.` };
  const p = found.purchase;
  const before = await stored(db, app.projectId, p);
  // History only for what Apple can no longer announce, and a correction of what RevenueDot holds is never news: with
  // `newsOnly` (every caller) only a period RevenueDot lacked, billed within Apple's retry window, or a refund in it the
  // ledger lacks is applied live, as its notification would be (below). Without it (kept for the rules' history): a
  // period billed within the window, or any change to the stored period, live.
  const recent = (d: Date | null | undefined) => !!d && d.getTime() > now.getTime() - LIVE_WINDOW_MS;
  // A refund is news (money back), but Apple also revokes a family member's $0 copy when they leave the family or the
  // organizer stops sharing, long after its period ended: that is news only when it ended the member's access early.
  const cutShort = p.kind === "subscription" && !!p.refundedAt && (!p.expiresDate || p.refundedAt < (p.gracePeriodExpiresDate && p.gracePeriodExpiresDate > p.expiresDate ? p.gracePeriodExpiresDate : p.expiresDate));
  const refundNews = recent(p.refundedAt) && (p.ownershipType !== "FAMILY_SHARED" || cutShort);
  const samePeriod = !!before && before.transactionId === p.storeTransactionId;
  let live = o.quietChanges ? recent(p.purchaseDate) || refundNews : recent(p.purchaseDate) || samePeriod;
  // The daily audit's heal (`newsOnly`): corrections are history, however recent. News is only a period RevenueDot lacked
  // (by its start, not its transaction id) and has not booked, billed within Apple's retry window; or, alone, a refund in
  // the window the chain and the ledger do not have yet: the rest of the heal is applied quietly first, so only the refund
  // is announced.
  let refundAlone = false;
  // A period RevenueDot lacked: the stored one is first brought to Apple's own record of it (its signed transaction, which
  // renewed, so it was renewing with no billing issue), quietly, so the renewal's events compare with the right period
  // (a trial's conversion; no false uncancellation from an import's view of it).
  let storedPeriod: VerifiedPurchase | null = null;
  if (o.newsOnly) {
    const ledger = await bookedFor(db, app.projectId, store, p.storeTransactionId);
    // A one-time purchase is news only when RevenueDot never had it (its lost notification would have announced it).
    const newPeriod = p.kind === "subscription" ? !before || p.purchaseDate.getTime() > before.purchaseDate.getTime() + 60_000 : !before;
    const periodNews = newPeriod && recent(p.purchaseDate) && !ledger.sold;
    const refundNow = refundNews && !before?.refunded && ledger.refunds <= 0;
    live = periodNews || refundNow;
    refundAlone = !periodNews && refundNow && !!before;
    if (periodNews && before && p.kind === "subscription") {
      const prev = found.earlier.filter((t) => t.purchaseDate <= before.purchaseDate.getTime() + 60_000).sort((a, b) => b.purchaseDate - a.purchaseDate)[0];
      if (prev) {
        const v = fromTransaction(prev, { store, detectedAt: now }) as VerifiedSubscription;
        // Unversioned: Apple signed this copy before the import wrote the row, and it only corrects that same period. The
        // product change RevenueDot knew of stays as it is (one it announced is not announced again; one it never knew is
        // announced with the renewal), and an upgrade's prorated end is no refund.
        storedPeriod = { ...v, storeVersion: undefined, chainTransactionIds: p.chainTransactionIds, autoRenewProductId: before.autoRenewProductId,
          ...(prev.isUpgraded ? { refundedAt: null } : {}) };
      }
    }
  }
  let sales = 0;
  // The chain's earlier periods into the sales ledger, and Apple's refunds of them, once each (a merge of the owner later
  // carries them along). `leaving`: the stored period the write is about to move the chain past; its refund is recorded
  // here too, although the chain still has it as current (otherwise a refund of a current period is the write's to record).
  const recordEarlier = async (customerId: string, leaving: string | null) => {
    if (p.kind !== "subscription" || !found.earlier.length) return;
    const ids = found.earlier.map((t) => t.transactionId);
    const have = new Set((await db.select({ id: schema.transactions.storeTransactionId }).from(schema.transactions).where(and(
      eq(schema.transactions.projectId, app.projectId), eq(schema.transactions.store, store), inArray(schema.transactions.storeTransactionId, ids),
      inArray(schema.transactions.kind, ["purchase", "renewal", "trial"]),
    ))).map((r) => r.id));
    for (const t of found.earlier) {
      if (!have.has(t.transactionId)) {
        const past = fromTransaction(t, { store, detectedAt: now }) as VerifiedSubscription;
        if (await recordPastSale(db, { projectId: app.projectId, customerId, appId: app.id, purchase: past, now, fetch: deps.fetch })) { sales++; have.add(t.transactionId); }
      }
      // An upgrade ends the old period early with a prorated refund Apple does not itemize: only a real refund leaves revenue.
      if (t.revocationDate && !t.isUpgraded) await recordPastRefund(db, { projectId: app.projectId, store, storeTransactionId: t.transactionId, at: new Date(t.revocationDate), now, notCurrent: t.transactionId !== leaving });
    }
  };
  try {
    // A known chain gets its earlier periods before the write: the write takes Apple's new signed date as the chain's
    // version, after which the reconcile no longer picks it, so a failure in between must leave the chain as it was.
    // (The stored period is among them only when Apple has a newer one, so the write moves the chain past it.)
    if (before) await recordEarlier(before.customerId, before.transactionId);
    const appUserIdHint = it.app_user_id || (found.appAccountToken ? await appUserIdForToken(db, app.projectId, found.appAccountToken, {
      onMerge: (into) => recordSubscriberAlias(db, { projectId: app.projectId, appId: app.id, customerId: into, appUserId: found.appAccountToken!, sandbox: env !== "production", now, deliver: false }),
    }) : null);
    const write = (purchase: VerifiedPurchase, quietly: boolean) => applyFromStore(db, {
      projectId: app.projectId, appId: app.id, purchase, now, createIfUnknown: true, fetch: deps.fetch,
      appUserIdHint, adoptUnusedOwner: !!it.app_user_id, customerSince: p.purchaseDate,
      ...(quietly ? { quiet: true, at: p.purchaseDate, pendingMark: IMPORT_PENDING } : {}),
    });
    if (storedPeriod) await write(storedPeriod, true);
    if (refundAlone) {
      // Everything but the refund as history (its mark settled: an ended period gets its quiet EXPIRATION), then the refund.
      await write({ ...p, refundedAt: null } as VerifiedPurchase, true);
      const row = await stored(db, app.projectId, p);
      if (row && p.kind === "subscription") await settlePendingChain(db, row.id, now, IMPORT_PENDING);
    }
    await write(p, !live);
    const owner = await stored(db, app.projectId, p);
    if (!owner) return { ...blank(it.transaction_id), status: "failed", error: "The purchase could not be saved." };
    // A new chain's earlier periods; for a known one only what the first pass could not add (each row is added once).
    await recordEarlier(owner.customerId, null);
  } finally {
    // The import's own mark is settled at once, also when a step after the write failed: an ended chain gets its quiet
    // EXPIRATION, a running one goes back to the expiry sweep.
    if (!live && p.kind === "subscription") {
      try {
        const row = await stored(db, app.projectId, p);
        if (row) await settlePendingChain(db, row.id, now, IMPORT_PENDING);
      } catch (e) { console.error(`apple transaction import ${it.transaction_id}: settling its mark failed`, e); }
    }
  }
  const final = (await stored(db, app.projectId, p))!;
  const aliases = await db.select({ a: schema.customerAliases.appUserId }).from(schema.customerAliases).where(eq(schema.customerAliases.customerId, final.customerId));
  const [owner] = await db.select({ original: schema.customers.originalAppUserId }).from(schema.customers).where(eq(schema.customers.id, final.customerId));
  const appUserId = it.app_user_id && aliases.some((a) => a.a === it.app_user_id) ? it.app_user_id : aliases.find((a) => !a.a.startsWith("$RCAnonymousID:"))?.a ?? owner?.original ?? null;
  return {
    transaction_id: it.transaction_id,
    // Apple signs every status read anew, so a write always happens: what changed is the stored state, not updated_at.
    status: !before ? "created" : before.state !== final.state || sales > 0 ? "updated" : "unchanged",
    original_transaction_id: p.kind === "subscription" ? p.storeKey : null, product_identifier: p.productIdentifier,
    customer_id: final.customerId, app_user_id: appUserId, expires_at: final.end?.getTime() ?? null,
    active: p.kind === "subscription" ? !final.refunded && (!final.end || final.end > now) : !final.refunded,
    sales_added: sales, error: null, retryable: false,
  };
}

const t = (d: Date | null | undefined) => d?.getTime() ?? null;

/** A stored chain by its original transaction id, or any of its transaction ids (a migration import keys some by a later one). */
const chainMatch = (original: string, ids: string[]) => or(eq(S.storeKey, original), eq(S.originalTransactionId, original), ...(ids.length ? [inArray(S.storeTransactionId, ids), inArray(S.storeKey, ids)] : []));

/** The stored row of the purchase (a chain by any of its ids): its owner, access end and a digest of its state. */
async function stored(db: Deps["db"], projectId: string, p: VerifiedPurchase) {
  if (p.kind === "subscription") {
    const ids = p.chainTransactionIds?.length ? p.chainTransactionIds : [p.storeTransactionId];
    const [row] = await db.select().from(S)
      .where(and(eq(S.projectId, projectId), eq(S.store, p.store), chainMatch(p.storeKey, ids)))
      .orderBy(sql`(${S.storeKey} = ${p.storeKey}) desc`).limit(1);
    if (!row) return null;
    const end = row.gracePeriodExpiresDate && row.expiresDate && row.gracePeriodExpiresDate > row.expiresDate ? row.gracePeriodExpiresDate : row.expiresDate;
    const state = JSON.stringify([row.customerId, row.storeKey, row.storeTransactionId, row.productIdentifier, row.periodType, row.ownershipType, row.autoRenewProductId,
      t(row.expiresDate), t(row.gracePeriodExpiresDate), t(row.refundedAt), t(row.unsubscribeDetectedAt), t(row.billingIssuesDetectedAt), t(row.expiredEventAt),
      t(row.billingRetryEndedAt), row.periodType, row.offerType, row.priceAmount, row.priceCurrency, row.originalTransactionId]);
    return { id: row.id, customerId: row.customerId, transactionId: row.storeTransactionId, purchaseDate: row.purchaseDate, autoRenewProductId: row.autoRenewProductId, end, refunded: !!row.refundedAt, state };
  }
  const [row] = await db.select().from(N).where(and(eq(N.projectId, projectId), eq(N.store, p.store), eq(N.storeTransactionId, p.storeTransactionId))).limit(1);
  if (!row) return null;
  return { id: row.id, customerId: row.customerId, transactionId: row.storeTransactionId, purchaseDate: row.purchaseDate, autoRenewProductId: null as string | null, end: null as Date | null, refunded: !!row.refundedAt, state: JSON.stringify([row.customerId, row.productIdentifier, t(row.refundedAt)]) };
}
