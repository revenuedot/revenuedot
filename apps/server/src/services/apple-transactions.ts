import { and, eq, inArray, or, sql } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { Codes, RCError } from "../errors.js";
import { AppleApiClientError, AppleRateLimitError, type AppleEnv } from "../stores/apple/api.js";
import { appleApiFor, applePurchaseForTransaction, appleStoreOf } from "../stores/apple/index.js";
import { fromTransaction } from "../stores/apple/map.js";
import type { VerifiedPurchase, VerifiedSubscription } from "../stores/types.js";
import { settlePendingChain } from "./expiration.js";
import { applyFromStore, recordPastRefund, recordPastSale } from "./purchases.js";

/**
 * Import by transaction id (prd/apple-history/PRD.md): App Store purchases another system knows by id (a RevenueCat
 * export, an app's own database) are read from Apple, the source of truth, and created or brought up to Apple's state on
 * the customer the caller names. It closes what Apple's notification history cannot: subscribers last billed more than
 * 180 days ago with no notification since.
 *
 * - Each id may be any transaction of the purchase: the chain's latest period and renewal state come from Get Transaction
 *   History and Get All Subscription Statuses; the chain's earlier periods go into the sales ledger once.
 * - Quiet, like the history replay: no webhooks, integrations or first-sale emails; events are dated at Apple's dates and
 *   sales are marked `store_history`. A chain that has ended by now gets its EXPIRATION, delivered nowhere; one still
 *   running is left to the expiry sweep, which announces its end when it comes.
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
      results.set(it.transaction_id, await importOne(deps, app, client, it, env));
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

async function importOne(deps: Deps, app: AppRecord, api: NonNullable<ReturnType<typeof appleApiFor>>, it: TransactionItem, env: AppleEnv): Promise<ItemResult> {
  const { db } = deps;
  const now = deps.now();
  const found = await applePurchaseForTransaction(api, app, it.transaction_id, env, now);
  if (!found) return { ...blank(it.transaction_id), status: "not_found", error: `The App Store (${env}) has no transaction ${it.transaction_id}.` };
  const p = found.purchase;
  const before = await stored(db, app.projectId, p);
  await applyFromStore(db, {
    projectId: app.projectId, appId: app.id, purchase: p, now, createIfUnknown: true, quiet: true, at: p.purchaseDate,
    appUserIdHint: it.app_user_id || found.appAccountToken || null, adoptUnusedOwner: !!it.app_user_id, fetch: deps.fetch,
  });
  const after = await stored(db, app.projectId, p);
  if (!after) return { ...blank(it.transaction_id), status: "failed", error: "The purchase could not be saved." };
  let sales = 0;
  if (p.kind === "subscription" && found.earlier.length) {
    const store = appleStoreOf(app);
    const ids = found.earlier.map((t) => t.transactionId);
    const have = new Set((await db.select({ id: schema.transactions.storeTransactionId }).from(schema.transactions).where(and(
      eq(schema.transactions.projectId, app.projectId), eq(schema.transactions.store, store), inArray(schema.transactions.storeTransactionId, ids),
      inArray(schema.transactions.kind, ["purchase", "renewal", "trial"]),
    ))).map((r) => r.id));
    for (const t of found.earlier) {
      if (!have.has(t.transactionId)) {
        const past = fromTransaction(t, { store, detectedAt: now }) as VerifiedSubscription;
        if (await recordPastSale(db, { projectId: app.projectId, customerId: after.customerId, appId: app.id, purchase: past, now, fetch: deps.fetch })) sales++;
      }
      // An upgrade ends the old period early with a prorated refund Apple does not itemize: only a real refund leaves revenue.
      if (t.revocationDate && !t.isUpgraded) await recordPastRefund(db, { projectId: app.projectId, store, storeTransactionId: t.transactionId, at: new Date(t.revocationDate), now, notCurrent: true });
    }
  }
  if (p.kind === "subscription") await settlePendingChain(db, after.id, now);
  const final = (await stored(db, app.projectId, p))!;
  const [owner] = await db.select({ id: schema.customers.id, original: schema.customers.originalAppUserId }).from(schema.customers).where(eq(schema.customers.id, final.customerId));
  const aliases = await db.select({ a: schema.customerAliases.appUserId }).from(schema.customerAliases).where(eq(schema.customerAliases.customerId, final.customerId));
  const appUserId = it.app_user_id && aliases.some((a) => a.a === it.app_user_id) ? it.app_user_id : aliases.find((a) => !a.a.startsWith("$RCAnonymousID:"))?.a ?? owner?.original ?? null;
  const end = final.end;
  return {
    transaction_id: it.transaction_id,
    status: !before ? "created" : before.updatedAt.getTime() !== final.updatedAt.getTime() || before.customerId !== final.customerId || sales > 0 ? "updated" : "unchanged",
    original_transaction_id: p.kind === "subscription" ? p.storeKey : null, product_identifier: p.productIdentifier,
    customer_id: final.customerId, app_user_id: appUserId, expires_at: end?.getTime() ?? null,
    active: p.kind === "subscription" ? !final.refunded && (!end || end > now) : !final.refunded,
    sales_added: sales, error: null, retryable: false,
  };
}

/** The stored row of the purchase (a chain by any of its ids), with what the result reports. */
async function stored(db: Deps["db"], projectId: string, p: VerifiedPurchase) {
  if (p.kind === "subscription") {
    const ids = p.chainTransactionIds?.length ? p.chainTransactionIds : [p.storeTransactionId];
    const [row] = await db.select({ id: S.id, customerId: S.customerId, updatedAt: S.updatedAt, expires: S.expiresDate, grace: S.gracePeriodExpiresDate, refundedAt: S.refundedAt })
      .from(S).where(and(eq(S.projectId, projectId), eq(S.store, p.store), or(eq(S.storeKey, p.storeKey), eq(S.originalTransactionId, p.storeKey), inArray(S.storeTransactionId, ids))))
      .orderBy(sql`(${S.storeKey} = ${p.storeKey}) desc`).limit(1);
    if (!row) return null;
    const end = row.grace && row.expires && row.grace > row.expires ? row.grace : row.expires;
    return { id: row.id, customerId: row.customerId, updatedAt: row.updatedAt, end, refunded: !!row.refundedAt };
  }
  // One-time purchases have no updated_at: the store version Apple signed (and the refund) say whether it changed.
  const [row] = await db.select({ id: N.id, customerId: N.customerId, version: N.storeVersion, refundedAt: N.refundedAt }).from(N)
    .where(and(eq(N.projectId, projectId), eq(N.store, p.store), eq(N.storeTransactionId, p.storeTransactionId))).limit(1);
  return row ? { id: row.id, customerId: row.customerId, updatedAt: new Date((row.version?.getTime() ?? 0) + (row.refundedAt ? 1 : 0)), end: null as Date | null, refunded: !!row.refundedAt } : null;
}
