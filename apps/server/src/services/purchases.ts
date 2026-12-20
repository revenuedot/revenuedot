import { and, eq, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { diffNonSubscription, diffSubscription, isAnonymous, newId, webhookStore, type DerivedEvent, type Subscription } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import { Codes, RCError } from "../errors.js";
import { backdateFirstSeen, findCustomer, isOnlyAnonymous, mergeCustomers, nonSubRowToDomain, subRowToDomain, type CustomerRow } from "../repo/customers.js";
import type { VerifiedPurchase, VerifiedSubscription } from "../stores/types.js";
import { recordEvent, recordSubscriberAlias, repriceZeroSaleEvent, type EventSubject } from "./events.js";
import { trackRecovery } from "./payment-recovery.js";
import { grantForPurchase } from "./virtual-currencies.js";
import { adoptImportedChain } from "./imported-chains.js";
import { usdValue, type FxFetch } from "./fx.js";
import { noteRefund } from "./refunds.js";
import { accessOf } from "../repo/access.js";
import { REPLAY_PENDING, isPending, recordExpiration } from "./expiration.js";

const { subscriptions, nonSubscriptions, transactions, projects, customers } = schema;

/**
 * `transactions.source` of sales a replay of store history recorded (services/apple-history.ts). Like imported history
 * ("import"), they count in charts but not toward Cloud billing or first-sale emails, which only count `source IS NULL`.
 */
export const HISTORY_SOURCE = "store_history";

/**
 * How long after it was bought an App Store subscription period or one-time purchase may first reach us and still be
 * news. One first seen later than this (an app restoring purchases from years ago, an annual subscriber whose purchase
 * predates the switch to RevenueDot) is history: its events go into the customer's timeline without webhook or
 * integration deliveries, so no analytics or ad partner counts an old sale as a new one. A refund made within the window
 * is still news. Seven days covers Apple's notification retries (about six and a half days in all).
 *
 * Only the App Store: there an app restores old purchases from its receipt, and the purchase date is when Apple charged.
 * Elsewhere a first sighting can come late for a current sale (a Stripe Checkout paid by bank debit days after the
 * session began, a promotional grant dated back), so those stay news. Family Sharing is left out too: its date is the
 * organizer's purchase, while the family member may have just gained access.
 */
export const FIRST_SEEN_HISTORY_MS = 7 * 86_400_000;

const firstSeenLate = (p: VerifiedPurchase, at: Date, ctx: ApplyContext) =>
  !ctx.announceHistory && (p.store === "app_store" || p.store === "mac_app_store")
  && (p.kind !== "subscription" || p.ownershipType !== "FAMILY_SHARED") && at.getTime() - p.purchaseDate.getTime() > FIRST_SEEN_HISTORY_MS;
/**
 * Whether an event derived from a first sighting that came late (firstSeenLate) is news. The sale is history. A refund
 * is news when made in the window, an end of access when it ended in the window. Any other change (auto-renew turned
 * off or on, a billing issue, a plan change) is news when a store notification reports it now, and history when an
 * app's receipt merely shows the state it reached long ago.
 */
function lateNews(d: DerivedEvent, p: VerifiedPurchase, at: Date, ctx: ApplyContext, end: Date | null): boolean {
  const within = (t: Date | null | undefined) => !!t && at.getTime() - t.getTime() <= FIRST_SEEN_HISTORY_MS;
  if (d.type === "INITIAL_PURCHASE" || d.type === "RENEWAL" || d.type === "NON_RENEWING_PURCHASE") return false;
  if (d.type === "CANCELLATION" && d.isRefund) return within(p.refundedAt);
  if (d.type === "EXPIRATION") return within(end);
  return !ctx.fromDevice;
}

/** No EXPIRATION recorded for the chain's current period yet (none, or one a replay left pending). */
const unmarked = or(isNull(subscriptions.expiredEventAt), eq(subscriptions.expiredEventAt, REPLAY_PENDING));

export interface ApplyContext {
  projectId: string;
  appId: string | null;
  appUserId: string;
  now: Date;
  presentedOfferingId?: string | null;
  /** Receipt posts transfer ownership; store notifications never do. */
  fromDevice: boolean;
  /** The customer was created for these purchases: its first-seen date moves back to the earliest purchase. */
  customerCreated?: boolean;
  /** HTTP client for exchange rates (Deps.fetch); null uses cached and bundled rates only. */
  fetch?: FxFetch | null;
  /**
   * A replay of history (services/apple-history.ts): events go into the customers' history without webhook or integration
   * deliveries, and no payment recovery case opens (those emails would be months late).
   */
  quiet?: boolean;
  /** With `quiet`: when the store reported this state (Apple's signedDate). Events are dated then; rows are still written now. */
  at?: Date;
  /**
   * With `quiet`: the mark a written period gets instead of REPLAY_PENDING. An import by transaction id uses IMPORT_PENDING
   * and settles it itself right after the write, so a tick's settle of a replay's leftovers never takes it first.
   */
  pendingMark?: Date;
  /**
   * Every earlier notification of this chain has been applied (a history replay in order, or a live notification the
   * replay has already caught up past), so a gap before this period is a real lapse.
   */
  historyApplied?: boolean;
  /**
   * Deliver the events of purchases first seen long after they were made, as if they had just arrived (an import with
   * `emit_events: true`). Otherwise those are history (FIRST_SEEN_HISTORY_MS).
   */
  announceHistory?: boolean;
}

/**
 * Saves verified purchases for a customer, resolving ownership, and records lifecycle events and revenue transactions.
 * Returns the customer that owns the purchases afterwards (it may change after a merge).
 */
export async function applyPurchases(db: DB, customer: CustomerRow, purchases: VerifiedPurchase[], ctx: ApplyContext): Promise<CustomerRow> {
  let owner = customer;
  for (const p of purchases) {
    if (p.kind === "subscription") owner = await applySubscription(db, owner, p, ctx);
    else owner = await applyOneTime(db, owner, p, ctx);
  }
  if (ctx.customerCreated && purchases.length) {
    const earliest = new Date(Math.min(...purchases.map((p) => (p.kind === "subscription" ? p.originalPurchaseDate : p.purchaseDate).getTime())));
    await backdateFirstSeen(db, owner.id, earliest);
    [owner] = await db.select().from(customers).where(eq(customers.id, owner.id)) as [CustomerRow];
  }
  return owner;
}

async function resolveOwnership(db: DB, current: CustomerRow, existingOwnerId: string, ctx: ApplyContext, sandbox: boolean): Promise<{ owner: CustomerRow; transferFrom?: CustomerRow }> {
  if (existingOwnerId === current.id || !ctx.fromDevice) {
    const [o] = await db.select().from(customers).where(eq(customers.id, existingOwnerId));
    return { owner: o ?? current };
  }
  const [prevOwner] = await db.select().from(customers).where(eq(customers.id, existingOwnerId));
  if (!prevOwner) return { owner: current };
  // Every merge gives the surviving customer new app user ids: SUBSCRIBER_ALIAS (delivered only where asked for).
  const aliased = (customerId: string) => recordSubscriberAlias(db, { projectId: ctx.projectId, appId: ctx.appId, customerId, appUserId: ctx.appUserId, sandbox, now: ctx.now, deliver: !ctx.quiet });
  // An anonymous owner is always merged into the customer posting the receipt.
  if (await isOnlyAnonymous(db, prevOwner.id)) {
    await mergeCustomers(db, prevOwner.id, current.id);
    await aliased(current.id);
    return { owner: current };
  }
  if (isAnonymous(ctx.appUserId) && (await isOnlyAnonymous(db, current.id))) {
    // The poster is anonymous and the receipt belongs to a known user: RevenueCat aliases the anonymous id into the owner.
    await mergeCustomers(db, current.id, prevOwner.id);
    await aliased(prevOwner.id);
    const [o] = await db.select().from(customers).where(eq(customers.id, prevOwner.id));
    return { owner: o! };
  }
  const [project] = await db.select().from(projects).where(eq(projects.id, ctx.projectId));
  const behavior = (sandbox ? project?.sandboxTransferBehavior : null) ?? project?.transferBehavior ?? "transfer";
  // A blocked customer's purchases never move to another app user id (prd/project-settings §3): restoring them on a fresh
  // id would hand the blocked customer's access straight back. Sharing (below) keeps them blocked, so it may go ahead.
  if (behavior === "keep" || (behavior !== "share" && (await accessOf(db, prevOwner)).blocked)) {
    throw new RCError(400, Codes.RECEIPT_ALREADY_IN_USE, "The receipt is already in use by another subscriber.");
  }
  if (behavior === "share") {
    await mergeCustomers(db, current.id, prevOwner.id);
    await aliased(prevOwner.id);
    const [o] = await db.select().from(customers).where(eq(customers.id, prevOwner.id));
    return { owner: o! };
  }
  if (behavior === "transfer_if_no_active") {
    const active = await db.select().from(subscriptions).where(eq(subscriptions.customerId, prevOwner.id));
    if (active.some((s) => s.expiresDate === null || s.expiresDate > ctx.now)) {
      throw new RCError(400, Codes.RECEIPT_ALREADY_IN_USE, "The receipt is already in use by another subscriber with an active subscription.");
    }
  }
  return { owner: current, transferFrom: prevOwner };
}

/** Refunds booked for a store transaction less their reversals: above 0 when the ledger has the transaction refunded. */
export async function netRefunds(db: DB, projectId: string, store: string, storeTransactionId: string): Promise<number> {
  const [r] = await db.select({ n: sql<number>`count(*) filter (where ${transactions.kind} = 'refund') - count(*) filter (where ${transactions.kind} = 'refund_reversal')` })
    .from(transactions).where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId),
      inArray(transactions.kind, ["refund", "refund_reversal"])));
  return Number(r?.n ?? 0);
}

/** An App Store period after the chain's first one: its transaction is not the original and it starts after the original purchase. */
const laterApplePeriod = (p: Extract<VerifiedPurchase, { kind: "subscription" }>) =>
  (p.store === "app_store" || p.store === "mac_app_store") && !!p.originalTransactionId && p.storeTransactionId !== p.originalTransactionId
  && p.purchaseDate.getTime() > p.originalPurchaseDate.getTime();

async function applySubscription(db: DB, poster: CustomerRow, p: Extract<VerifiedPurchase, { kind: "subscription" }>, ctx: ApplyContext, known?: typeof subscriptions.$inferSelect) {
  let customer = poster;
  // The time this state is from: now, or Apple's signed date when replaying history (the events derived and their dates).
  const at = ctx.at ?? ctx.now;
  // A chain imported before its real store key was known takes that key now (instead of a second row and a false INITIAL_PURCHASE).
  if (!known) {
    await adoptImportedChain(db, ctx.projectId, p, customer.id);
    // Folding an imported row can merge an anonymous poster into the imported row's customer: carry on as that customer.
    const [still] = await db.select({ id: customers.id }).from(customers).where(eq(customers.id, customer.id));
    if (!still) customer = (await findCustomer(db, ctx.projectId, ctx.appUserId)) ?? customer;
  }
  const [existing] = known ? [known] : await db.select().from(subscriptions)
    .where(and(eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey))).limit(1);
  let owner = customer;
  let transferFrom: CustomerRow | undefined;
  if (existing) ({ owner, transferFrom } = await resolveOwnership(db, customer, existing.customerId, ctx, p.isSandbox));
  const prev: Subscription | null = existing ? subRowToDomain(existing) : null;
  // A chain first seen well after its current period began (FIRST_SEEN_HISTORY_MS): its sale is history, recorded and
  // delivered nowhere; each other event is decided by lateNews.
  const late = !ctx.quiet && !existing && firstSeenLate(p, at, ctx);
  const deliver = !ctx.quiet && !late;
  const end = p.expiresDate && p.gracePeriodExpiresDate && p.gracePeriodExpiresDate > p.expiresDate ? p.gracePeriodExpiresDate : p.expiresDate;
  // USD at the rate of this period's purchase date.
  let priceUsd = await usdValue(db, p.price, p.purchaseDate, ctx.fetch);
  // A family member's copy of the organizer's purchase carries the organizer's price, but nobody paid for it: its sales,
  // events, refund bookkeeping and recovery figures are $0, as RevenueCat counts it, so revenue is never counted once per
  // family member. The subscription row keeps the price Apple reported.
  const familyShare = p.ownershipType === "FAMILY_SHARED";
  // The chain's EXPIRATION mark (`expired_event_at`). Access that runs past now opens it for a future EXPIRATION (null).
  // Every period a replay writes is marked REPLAY_PENDING, ended or not: the expiry sweep leaves it alone (its renewal may
  // be further on in the history), and the run settles it when it ends (services/apple-history.ts). A later period the
  // replay writes takes the mark over (a comeback after a lapse records the lapse below first). A live write that finds a
  // pending mark hands the chain back to the sweep (null), as for any chain it writes.
  const runsPast = (t: Date) => p.expiresDate === null || p.expiresDate > t || (!!p.gracePeriodExpiresDate && p.gracePeriodExpiresDate > t);
  const active = runsPast(ctx.now);
  const newPeriod = !!existing && p.purchaseDate > existing.purchaseDate;
  const pending = ctx.pendingMark ?? REPLAY_PENDING;
  const mark = ctx.quiet ? (newPeriod || !existing?.expiredEventAt ? pending : existing.expiredEventAt)
    : active || isPending(existing?.expiredEventAt) ? null : existing?.expiredEventAt ?? null;
  const values = {
    projectId: ctx.projectId, customerId: owner.id, appId: ctx.appId, store: p.store, storeKey: p.storeKey,
    productIdentifier: p.productIdentifier,
    // `undefined` (e.g. an unsigned StoreKit 1 receipt, which carries no billing plan) keeps the plan we know for the same product.
    productPlanIdentifier: p.productPlanIdentifier !== undefined ? p.productPlanIdentifier
      : existing?.productIdentifier === p.productIdentifier ? existing.productPlanIdentifier ?? null : null,
    isSandbox: p.isSandbox,
    purchaseDate: p.purchaseDate, originalPurchaseDate: p.originalPurchaseDate, expiresDate: p.expiresDate, periodType: p.periodType,
    ownershipType: p.ownershipType ?? "PURCHASED", unsubscribeDetectedAt: p.unsubscribeDetectedAt ?? null,
    billingIssuesDetectedAt: p.billingIssuesDetectedAt ?? null, gracePeriodExpiresDate: p.gracePeriodExpiresDate ?? null,
    // Only with a billing issue; `undefined` (the store did not say) keeps the stored value for the same period. The first
    // time Apple was seen to give up stays put while it still says so.
    billingRetryEndedAt: !p.billingIssuesDetectedAt ? null
      : p.billingRetryEndedAt === undefined ? (newPeriod ? null : existing?.billingRetryEndedAt ?? null)
      : p.billingRetryEndedAt && !newPeriod && existing?.billingRetryEndedAt ? existing.billingRetryEndedAt : p.billingRetryEndedAt,
    refundedAt: p.refundedAt ?? null, autoResumeDate: p.autoResumeDate ?? null, storeTransactionId: p.storeTransactionId,
    originalTransactionId: p.originalTransactionId ?? null, priceAmount: p.price?.amount ?? null, priceCurrency: p.price?.currency ?? null,
    priceUsd, priceTax: storeTax(p.price), countryCode: p.countryCode ?? null, autoRenewProductId: p.autoRenewProductId ?? null, updatedAt: ctx.now,
    // `undefined` means the store did not say; keep what we know. A cancel reason only lives while auto-renew is off.
    cancelReason: !p.unsubscribeDetectedAt ? null : p.cancelReason === undefined ? existing?.cancelReason ?? null : p.cancelReason,
    priceIncreaseStatus: p.priceIncreaseStatus === undefined ? existing?.priceIncreaseStatus ?? null : p.priceIncreaseStatus,
    cancelSurveyReason: p.cancelSurveyReason === undefined ? existing?.cancelSurveyReason ?? null : p.cancelSurveyReason,
    // Access that runs past now reopens the chain for a future EXPIRATION; an EXPIRATION derived below sets it again.
    presentedOfferingId: existing?.presentedOfferingId ?? ctx.presentedOfferingId ?? null,
    expiredEventAt: mark,
    // Each store read states the current period's offer; a source that knows nothing of offers (Test Store, imports) keeps the stored one.
    offerType: p.offerType === undefined ? existing?.offerType ?? null : p.offerType,
    offerId: p.offerId === undefined ? existing?.offerId ?? null : p.offerId,
    ...(p.eligibleWinBackOfferIds === undefined ? {} : { eligibleWinBackOfferIds: p.eligibleWinBackOfferIds, winBackOffersAt: ctx.now }),
  };
  // A placeholder price of 0 never replaces the paid amount of the same period: a request that read the invoice while it
  // was open can finish after the one that saw it paid (two webhooks, or a webhook and the app's receipt, at once).
  // A 0 the store says is final (a paid Stripe invoice that totals 0: a 100% coupon) is a real $0 sale, not a placeholder.
  const placeholder = p.price?.amount === 0 && p.periodType !== "trial" && !p.priceFinal;
  if (placeholder && existing && existing.storeTransactionId === p.storeTransactionId && (existing.priceAmount ?? 0) > 0 && existing.periodType !== "trial") {
    Object.assign(values, { priceAmount: existing.priceAmount, priceCurrency: existing.priceCurrency, priceUsd: existing.priceUsd, priceTax: existing.priceTax });
  }
  // A comeback after a lapse in a period a replay wrote (pending, or unmarked in the replay itself) records the lapse
  // first: that period's EXPIRATION, dated at its end (a renewal starts when the period ends, so only a gap of more than
  // an hour is a lapse). In a replay, and for a notification it applies live, it is history: delivered nowhere. A live
  // request on a pending period asks the app's open run: a period that ended after the run was queued is news the
  // replay never covers (delivered, as the sweep would have); one the replay is already past is history (quiet); one
  // the replay has not reached yet is left alone, since it cannot tell a lapse from periods still to come.
  const pendingEnd = existing && !existing.refundedAt && newPeriod && (isPending(existing.expiredEventAt) || (ctx.quiet && !existing.expiredEventAt))
    ? (existing.gracePeriodExpiresDate && existing.expiresDate && existing.gracePeriodExpiresDate > existing.expiresDate ? existing.gracePeriodExpiresDate : existing.expiresDate)
    : null;
  if (existing && pendingEnd && p.purchaseDate.getTime() - pendingEnd.getTime() > 3_600_000) {
    let deliver: boolean | null = ctx.quiet || ctx.historyApplied ? false : null;
    if (deliver === null) {
      const H = schema.appleHistoryImports;
      const [run] = existing.appId ? await db.select({ cursor: H.cursor, endDate: H.endDate }).from(H)
        .where(and(eq(H.appId, existing.appId), inArray(H.status, ["queued", "running"]))).limit(1) : [];
      deliver = !run ? false : pendingEnd > run.endDate ? true : run.cursor && run.cursor >= pendingEnd ? false : null;
    }
    if (deliver !== null) {
      // One request records it: the claim needs the period it read to still be stored (a receipt and Apple's notification
      // for the same comeback can run at once), and the mark and the event commit together.
      const lapsed = { ...existing, customerId: owner.id };
      await db.transaction(async (tx) => {
        const [claimed] = await tx.update(subscriptions).set({ expiredEventAt: pendingEnd })
          .where(and(eq(subscriptions.id, existing.id), eq(subscriptions.purchaseDate, existing.purchaseDate), unmarked)).returning({ id: subscriptions.id });
        // Recorded for the chain's owner now: a receipt post may just have merged the replay's anonymous owner away.
        if (claimed) await recordExpiration(tx as unknown as DB, lapsed, ctx.now, { deliver, at: pendingEnd });
      });
    }
  }
  const subId = existing?.id ?? newId("sub_", 16);
  // The store's own time for this state (Stripe invoice, Apple signedDate, Google read time), compared with the stored one below.
  const version = p.storeVersion ?? null;
  const versionSql = version ? sql`${version.toISOString()}::timestamptz` : sql`NULL::timestamptz`;
  // An older period than the stored one (a late webhook, or a request built from a read Hyperdrive cached) never replaces
  // the newer period's transaction, dates and price: the write itself compares periods, against the stored row.
  let older = false;
  // The flip counts after this request's write: the last part of each derived event's dedup key.
  let flips: Flips = initialFlips(values);
  if (existing) {
    // The same rule in the write itself, against the stored row rather than a read that Hyperdrive may have cached.
    const keepPaid = sql`(${subscriptions.storeTransactionId} = ${p.storeTransactionId} AND ${subscriptions.priceAmount} > 0 AND ${subscriptions.periodType} <> 'trial')`;
    // A later read of the same period that states no tax (a snapshot merged from the stored row) keeps the tax Stripe
    // reported for that amount.
    const keepTax = values.priceTax !== null ? {} : {
      priceTax: sql`CASE WHEN ${subscriptions.storeTransactionId} = ${p.storeTransactionId} AND ${subscriptions.priceAmount} IS NOT DISTINCT FROM ${values.priceAmount}::double precision THEN ${subscriptions.priceTax} ELSE NULL END`,
    };
    const always = {
      ...flipUpdates(values),
      storeVersion: sql`GREATEST(${subscriptions.storeVersion}, ${versionSql})`,
      // An ended chain keeps the stored EXPIRATION mark (a request that read the chain before it was set must not clear it);
      // a replay marks it pending when it has none, and a live write hands a pending one back to the sweep.
      ...(ctx.quiet ? (newPeriod ? {} : { expiredEventAt: sql`coalesce(${subscriptions.expiredEventAt}, ${pending.toISOString()}::timestamptz)` })
        : active ? {} : { expiredEventAt: sql`CASE WHEN ${subscriptions.expiredEventAt} = ${REPLAY_PENDING.toISOString()}::timestamptz THEN NULL ELSE ${subscriptions.expiredEventAt} END` }),
    };
    // Which stored state this request may replace: a newer period always; the same period (same transaction, or the
    // same start with a new transaction id, e.g. Stripe's next invoice for it) only when the store's version of it is
    // not older than the stored one. Without a version on either side the same transaction applies, as before.
    const sameTx = eq(subscriptions.storeTransactionId, p.storeTransactionId);
    // A replay of store history also takes an unversioned row's last write as its version: a migration import (which has
    // no store version) holds state as of its run, so a notification for the same period signed before it is older. One
    // exception: the import carries no refunds of subscriptions, so Apple's refund of that period still applies.
    const refundTheImportLacks = p.refundedAt ? sql` OR (${subscriptions.storeVersion} IS NULL AND ${subscriptions.refundedAt} IS NULL)` : sql``;
    const notOlder = ctx.quiet && version
      ? sql`(coalesce(${subscriptions.storeVersion}, ${subscriptions.updatedAt}) <= ${versionSql}${refundTheImportLacks})`
      : sql`(${subscriptions.storeVersion} IS NULL OR ${versionSql} IS NULL OR ${subscriptions.storeVersion} <= ${versionSql})`;
    const newTxNotOlder = ctx.quiet && version
      ? sql`(coalesce(${subscriptions.storeVersion}, ${subscriptions.updatedAt}) <= ${versionSql}${refundTheImportLacks})`
      : sql`(${subscriptions.storeVersion} IS NULL OR ${subscriptions.storeVersion} <= ${versionSql})`;
    // A request without a version (a StoreKit 1 receipt) for a stored period that has one: a different transaction for the
    // same start applies only when it carries strictly newer data: a later end, or the same end with a later App Store
    // transaction id (Apple numbers them in increasing order). A stale duplicate of an older read stays refused.
    const unversionedNewer = version ? sql`false` : sql`(${subscriptions.expiresDate} < ${p.expiresDate ? sql`${p.expiresDate.toISOString()}::timestamptz` : sql`NULL::timestamptz`}
      OR (${subscriptions.expiresDate} IS NOT DISTINCT FROM ${p.expiresDate ? sql`${p.expiresDate.toISOString()}::timestamptz` : sql`NULL::timestamptz`}
        AND ${laterTransactionId(p.store, p.storeTransactionId)}))`;
    const [updated] = await db.update(subscriptions).set(!placeholder ? { ...values, ...keepTax, ...always } : {
      ...values,
      priceAmount: sql`CASE WHEN ${keepPaid} THEN ${subscriptions.priceAmount} ELSE ${values.priceAmount}::double precision END`,
      priceCurrency: sql`CASE WHEN ${keepPaid} THEN ${subscriptions.priceCurrency} ELSE ${values.priceCurrency}::text END`,
      priceUsd: sql`CASE WHEN ${keepPaid} THEN ${subscriptions.priceUsd} ELSE ${values.priceUsd}::double precision END`,
      priceTax: sql`CASE WHEN ${keepPaid} THEN ${subscriptions.priceTax} ELSE ${values.priceTax}::double precision END`,
      ...always,
    }).where(and(eq(subscriptions.id, existing.id), or(
      lt(subscriptions.purchaseDate, p.purchaseDate),
      and(sameTx, notOlder),
      and(eq(subscriptions.purchaseDate, p.purchaseDate), newTxNotOlder),
      and(eq(subscriptions.purchaseDate, p.purchaseDate), unversionedNewer),
    ))).returning(FLIPS);
    older = !updated;
    if (updated) flips = updated;
    // The chain still moves to the customer who posted it.
    if (older && transferFrom) {
      const [moved] = await db.update(subscriptions).set({ customerId: owner.id, updatedAt: ctx.now, ownerFlips: flipUpdates(values).ownerFlips })
        .where(eq(subscriptions.id, existing.id)).returning(FLIPS);
      if (moved) flips = moved;
    }
    // A refund of that older period still takes its sale out of revenue (Roku names the refunded renewal itself).
    // Never for the stored period itself (a same-period request refused for an older version): its own state records that refund.
    if (older && p.refundedAt) await recordPastRefund(db, { projectId: ctx.projectId, store: p.store, storeTransactionId: p.storeTransactionId, at: p.refundedAt, now: ctx.now, notCurrent: true });
  }
  else {
    // Another request stored this chain between the read and the insert (a web checkout's success page and Stripe's
    // webhook at once, two receipt posts): this write hands back its row (a no-op update, never a read that Hyperdrive
    // could answer from its cache) and the purchase is applied over it, so it is recorded and announced once. At most
    // one more pass: that pass starts from the row and never inserts.
    const [row] = await db.insert(subscriptions).values({ id: subId, ...values, storeVersion: version, ...flips })
      .onConflictDoUpdate({ target: [subscriptions.projectId, subscriptions.store, subscriptions.storeKey], set: { id: sql`${subscriptions.id}` } })
      .returning();
    if (!row) throw new Error(`Saving subscription ${p.store}/${p.storeKey} returned no row`);
    if (row.id !== subId) return applySubscription(db, customer, p, ctx, row);
  }
  // A family member's $0 copy (below) is not a placeholder waiting for the paid amount.
  const paid = (p.price?.amount ?? 0) > 0 && p.periodType !== "trial" && p.ownershipType !== "FAMILY_SHARED";
  let corrected: { kind: string }[] = [];
  if (paid) {
    // The period may have been recorded at a placeholder price of 0 (a Stripe invoice counted while still open), by an
    // earlier request or one running now: its revenue is what was finally paid. Decided by the write, not by `existing`,
    // which can be an older period (both requests read it before either wrote) or a cached read.
    // The placeholder's tax (0) is not the paid amount's: without a reported one, readers estimate it from the country.
    corrected = await db.update(transactions).set({ revenueUsd: priceUsd ?? 0, priceAmount: p.price!.amount, priceCurrency: p.price!.currency, ...(storeTax(p.price) === null ? { taxAmount: null, taxSource: null } : taxColumns(p.price)) })
      .where(and(eq(transactions.projectId, ctx.projectId), eq(transactions.store, p.store), eq(transactions.storeTransactionId, p.storeTransactionId),
        inArray(transactions.kind, ["purchase", "renewal"]), eq(transactions.revenueUsd, 0)))
      .returning({ kind: transactions.kind });
  }
  const next = subRowToDomain({ ...(existing ?? ({} as typeof subscriptions.$inferSelect)), ...values, id: existing?.id ?? "" } as typeof subscriptions.$inferSelect);

  if (!older) {
    await db.update(customers).set({
      originalPurchaseDate: owner.originalPurchaseDate && owner.originalPurchaseDate < p.originalPurchaseDate ? owner.originalPurchaseDate : p.originalPurchaseDate,
    }).where(eq(customers.id, owner.id));
  }

  const subject: EventSubject = {
    store: p.store, productId: p.productIdentifier, productPlanId: values.productPlanIdentifier, periodType: p.periodType,
    purchasedAt: p.purchaseDate, expiresAt: p.expiresDate, gracePeriodExpiresAt: p.gracePeriodExpiresDate, autoResumeAt: p.autoResumeDate,
    transactionId: p.storeTransactionId, originalTransactionId: p.originalTransactionId ?? p.storeKey, isSandbox: p.isSandbox,
    // A refund or reversal of a family sale recorded at a price (before family copies were $0) announces what the ledger
    // reversed: settleRefund/storedRow below replace these zeros with the ledger row's amount.
    isFamilyShare: familyShare, countryCode: p.countryCode, price: familyShare && p.price ? { amount: 0, currency: p.price.currency } : p.price, priceUsd: familyShare ? 0 : priceUsd,
    // Store notifications carry no offering: renewals and cancellations report the one saved with the purchase.
    presentedOfferingId: ctx.presentedOfferingId ?? values.presentedOfferingId,
    offerId: values.offerId,
  };
  const scope = `${webhookStore(p.store)}:${p.storeKey}`;
  if (transferFrom) await recordTransfer(db, ctx, transferFrom, owner, subject, `TRANSFER:${scope}:${flips.ownerFlips}`);
  // An older period changes nothing stored, so it announces nothing.
  const derived = older ? [] : diffSubscription(prev, next, at);
  for (const d of derived) {
    // EXPIRATION is announced by whoever marks the chain ended first: this request, another one, or the expiry sweep.
    if (d.type === "EXPIRATION") {
      const [claimed] = await db.update(subscriptions).set({ expiredEventAt: ctx.now })
        .where(and(eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey), unmarked))
        .returning({ id: subscriptions.id });
      if (!claimed) continue;
    }
    const refund = d.type === "CANCELLATION" && d.isRefund;
    const sale = d.type === "INITIAL_PURCHASE" || d.type === "RENEWAL";
    let eventSubject = subject;
    // A chain first seen at a later period (an App Store notification or replay for a subscriber we never saw buy) is billed
    // as a renewal in the ledger, so a backfill never counts years-old subscribers as new purchases.
    const kind = refund ? "refund" : d.type === "REFUND_REVERSED" ? "refund_reversal" : d.type === "RENEWAL" ? "renewal" : p.periodType === "trial" ? "trial"
      : d.type === "INITIAL_PURCHASE" && laterApplePeriod(p) ? "renewal" : "purchase";
    // The sale is recorded and settled before it is announced, so the event carries the amount the sale ended with.
    let inserted: { id: string }[] = [];
    // A period first seen here but billed earlier may already have its sale under another kind (imported as the purchase
    // of a chain the source split after a lapse): it is not recorded twice.
    const soldAlready = kind === "renewal" && d.type === "INITIAL_PURCHASE" && (await db.select({ id: transactions.id }).from(transactions).where(and(
      eq(transactions.projectId, ctx.projectId), eq(transactions.store, p.store), eq(transactions.storeTransactionId, p.storeTransactionId),
      inArray(transactions.kind, ["purchase", "renewal", "trial"]))).limit(1)).length > 0;
    // The ledger already in that state (a refund booked when the chain's own refund was overwritten since, e.g. by an
    // import, then restored from the store): the flip is not booked twice. Refund, reversal, refund still books two refunds.
    const bookedRefunds = refund || d.type === "REFUND_REVERSED" ? await netRefunds(db, ctx.projectId, p.store, p.storeTransactionId) : 0;
    const alreadyBooked = (refund && bookedRefunds > 0) || (d.type === "REFUND_REVERSED" && bookedRefunds <= 0);
    if (((sale && !soldAlready) || refund || d.type === "REFUND_REVERSED") && !alreadyBooked) {
      inserted = await db.insert(transactions).values({
        id: newId("txn_", 16), projectId: ctx.projectId, customerId: owner.id, appId: ctx.appId, store: p.store,
        storeTransactionId: p.storeTransactionId, productIdentifier: p.productIdentifier, kind, isSandbox: p.isSandbox,
        // Each refund and reversal of the sale is its own row (refund → reversal → refund records two refunds).
        occurrence: refund || d.type === "REFUND_REVERSED" ? occurrenceOf(flips.refundFlips) : 0,
        purchasedAt: refund ? p.refundedAt ?? at : d.type === "REFUND_REVERSED" ? at : p.purchaseDate, expiresAt: p.expiresDate,
        revenueUsd: kind === "trial" || familyShare ? 0 : (refund ? -1 : 1) * (priceUsd ?? 0),
        priceAmount: familyShare && p.price ? 0 : p.price?.amount ?? null, priceCurrency: p.price?.currency ?? null, countryCode: p.countryCode ?? null, createdAt: ctx.now, ...(ctx.quiet ? { source: HISTORY_SOURCE } : {}),
        offerType: values.offerType, offerId: values.offerId, ...(kind === "trial" || familyShare ? {} : await rowTax(db, ctx.projectId, p.store, p.storeTransactionId, kind, p.price)),
      }).onConflictDoNothing().returning({ id: transactions.id });
      if ((kind === "purchase" || kind === "renewal") && placeholder && inserted[0]) {
        // The request carrying the paid amount may have replaced this period's placeholder price before this row existed
        // (its correction above then found nothing to correct): take the paid amount, and the tax Stripe reported in it,
        // from the stored period. In every order one of the two writes sees the other's, so the sale is never left at 0.
        await db.update(transactions).set({
          revenueUsd: sql`coalesce(${subscriptions.priceUsd}, 0)`, priceAmount: sql`${subscriptions.priceAmount}`, priceCurrency: sql`${subscriptions.priceCurrency}`,
          // The placeholder's tax (0) is not the paid amount's; with none stored, readers estimate it from the country.
          taxAmount: sql`${subscriptions.priceTax}`, taxSource: sql`CASE WHEN ${subscriptions.priceTax} IS NULL THEN NULL ELSE 'store' END`,
        }).from(subscriptions).where(and(eq(transactions.id, inserted[0].id), eq(transactions.revenueUsd, 0),
          eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey),
          eq(subscriptions.storeTransactionId, p.storeTransactionId), sql`${subscriptions.priceAmount} > 0`, sql`${subscriptions.periodType} <> 'trial'`));
      }
      if ((kind === "purchase" || kind === "renewal") && placeholder) {
        // Settled by the paid request (or by the copy above): announce what was paid. A write that returns the row.
        const settled = await settledSale(db, ctx.projectId, p.store, p.storeTransactionId, kind);
        if (settled) { eventSubject = { ...subject, ...settled }; priceUsd = settled.priceUsd ?? null; }
      }
      if (refund || kind === "refund_reversal") {
        // Ours, or (when another request recorded it first) the stored one: the event says what the ledger reversed.
        // Either request settles the row (the other's write then finds it settled and reads it), so the one event says it.
        const occ = occurrenceOf(flips.refundFlips);
        const settled = (await settleRefund(db, kind, occ, refund ? -1 : 1, ctx.projectId, p.store, p.storeTransactionId))
          ?? await storedRow(db, ctx.projectId, p.store, p.storeTransactionId, kind, occ);
        if (settled) eventSubject = { ...subject, ...settled };
      }
    }
    let recorded: Awaited<ReturnType<typeof recordEvent>>;
    try {
      recorded = await recordEvent(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, derived: d, subject: eventSubject, now: ctx.now, at, dedupKey: lifecycleKey(scope, d, flips, p), priceFinal: p.priceFinal === true, deliver: late ? lateNews(d, p, at, ctx, end) : deliver });
    } catch (e) {
      // An EXPIRATION that could not be recorded is left to the next request or the expiry sweep.
      if (d.type === "EXPIRATION") await db.update(subscriptions).set({ expiredEventAt: null }).where(and(eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey), eq(subscriptions.expiredEventAt, ctx.now)));
      throw e;
    }
    if (sale && placeholder && kind !== "trial" && recorded && !eventSubject.price?.amount) {
      // Announced at 0: the paid request may have settled the sale since this one read it, and announce nothing itself
      // (it found this period stored). Read the sale again, by a write, and give the event the paid amount.
      const settled = await settledSale(db, ctx.projectId, p.store, p.storeTransactionId, kind);
      if (settled) await repriceZeroSaleEvent(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, derived: d, subject: { ...subject, ...settled }, now: ctx.now, deliver });
    }
    if (refund && inserted.length) {
      await refundSeen(db, { projectId: ctx.projectId, appId: ctx.appId, customerId: owner.id, store: p.store, transactionId: p.storeTransactionId, originalTransactionId: p.originalTransactionId ?? p.storeKey, productId: p.productIdentifier, sandbox: p.isSandbox, amountUsd: eventSubject.priceUsd ?? null, at: p.refundedAt ?? ctx.now, now: ctx.now });
    }
    // Virtual currency is granted for sales made now, never for history a replay fills in (the customer had it then).
    if (sale && !ctx.quiet && !soldAlready) {
      await grantForPurchase(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, store: p.store, sandbox: p.isSandbox, productIdentifier: p.productIdentifier, productPlanIdentifier: values.productPlanIdentifier, trial: kind === "trial", transactionId: p.storeTransactionId, now: ctx.now });
    }
  }
  // A late first sighting whose access ended long ago: its EXPIRATION is history too, dated when access ended, instead of
  // news from the expiry sweep. A recent end is still news, left to the sweep. Claimed like every EXPIRATION, so it is
  // recorded once.
  if (late && !older && !active && end && ctx.now.getTime() - end.getTime() > FIRST_SEEN_HISTORY_MS) {
    await db.transaction(async (tx) => {
      const [claimed] = await tx.update(subscriptions).set({ expiredEventAt: end })
        .where(and(eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey), unmarked)).returning();
      if (claimed) await recordExpiration(tx as unknown as DB, claimed, ctx.now, { deliver: false, at: end });
    });
  }
  // This request settled a sale recorded at 0 by another one (which announced it, or will): its event gets the paid amount.
  for (const c of corrected) {
    if (c.kind !== "purchase" && c.kind !== "renewal") continue;
    await repriceZeroSaleEvent(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, derived: { type: c.kind === "renewal" ? "RENEWAL" : "INITIAL_PURCHASE" }, subject, now: ctx.now });
  }
  // Payment recovery: a billing issue opens a case, a renewal recovers it (prd/payment-recovery/PRD.md). Not for a replay of history.
  if (!ctx.quiet && (derived.length || (existing && existing.customerId !== owner.id))) {
    await trackRecovery(db, {
      projectId: ctx.projectId, customerId: owner.id, subscriptionId: subId, appId: ctx.appId, store: p.store, storeKey: p.storeKey, productId: p.productIdentifier,
      isSandbox: p.isSandbox, derived, billingIssuesDetectedAt: p.billingIssuesDetectedAt ?? null, gracePeriodExpiresAt: p.gracePeriodExpiresDate ?? null,
      priceUsd: familyShare ? 0 : priceUsd ?? null, transactionId: p.storeTransactionId, now: ctx.now,
    });
  }
  if (p.replacesStoreKey && p.replacesStoreKey !== p.storeKey) await applyReplacement(db, ctx, p);
  const [o] = await db.select().from(customers).where(eq(customers.id, owner.id));
  return o!;
}

/** TRANSFER: the purchase moved from one customer to another; the event lists both customers' app user ids. */
async function recordTransfer(db: DB, ctx: ApplyContext, from: CustomerRow, to: CustomerRow, subject: EventSubject, dedupKey: string) {
  const fromAliases = await db.select({ a: schema.customerAliases.appUserId }).from(schema.customerAliases).where(eq(schema.customerAliases.customerId, from.id));
  const toAliases = await db.select({ a: schema.customerAliases.appUserId }).from(schema.customerAliases).where(eq(schema.customerAliases.customerId, to.id));
  await recordEvent(db, { projectId: ctx.projectId, appId: ctx.appId, customer: to, appUserId: ctx.appUserId, derived: { type: "TRANSFER" }, subject, now: ctx.now, at: ctx.at, dedupKey, deliver: !ctx.quiet,
    extra: { transferred_from: fromAliases.map((r) => r.a), transferred_to: toAliases.map((r) => r.a) } });
}

async function applyOneTime(db: DB, customer: CustomerRow, p: Extract<VerifiedPurchase, { kind: "non_subscription" }>, ctx: ApplyContext, known?: typeof nonSubscriptions.$inferSelect) {
  const at = ctx.at ?? ctx.now;
  const [existing] = known ? [known] : await db.select().from(nonSubscriptions)
    .where(and(eq(nonSubscriptions.projectId, ctx.projectId), eq(nonSubscriptions.store, p.store), eq(nonSubscriptions.storeTransactionId, p.storeTransactionId))).limit(1);
  let owner = customer;
  let transferFrom: CustomerRow | undefined;
  if (existing) ({ owner, transferFrom } = await resolveOwnership(db, customer, existing.customerId, ctx, p.isSandbox));
  // A purchase first seen well after it was made (FIRST_SEEN_HISTORY_MS): its sale is history; a recent refund is news (lateNews).
  const late = !ctx.quiet && !existing && firstSeenLate(p, at, ctx);
  const deliver = !ctx.quiet && !late;
  const priceUsd = await usdValue(db, p.price, p.purchaseDate, ctx.fetch);
  // A family member's copy of a non-consumable is a $0 sale, as for subscriptions (applySubscription). What the store said,
  // else what is stored (a StoreKit 1 receipt, an import or another store says nothing about it).
  // A family copy stays one (Apple never turns a member's transaction into a purchase).
  const ownershipType = existing?.ownershipType === "FAMILY_SHARED" ? "FAMILY_SHARED" : p.ownershipType ?? existing?.ownershipType ?? "PURCHASED";
  const familyShare = ownershipType === "FAMILY_SHARED";
  const values = {
    projectId: ctx.projectId, customerId: owner.id, appId: ctx.appId, store: p.store, productIdentifier: p.productIdentifier,
    storeTransactionId: p.storeTransactionId, isSandbox: p.isSandbox, isConsumable: p.isConsumable, purchaseDate: p.purchaseDate,
    refundedAt: p.refundedAt ?? null, priceAmount: p.price?.amount ?? null, priceCurrency: p.price?.currency ?? null,
    priceUsd, countryCode: p.countryCode ?? null,
    presentedOfferingId: existing?.presentedOfferingId ?? ctx.presentedOfferingId ?? null,
    ownershipType,
  };
  const prev = existing ? nonSubRowToDomain(existing) : null;
  let id = existing?.id;
  // Refund and owner flips after this write (the last part of the refund, reversal and transfer events' dedup keys).
  let oneFlips = { refundFlips: values.refundedAt ? 1 : 0, ownerFlips: 0 };
  // The store's time for this state (App Store signedDate). An older copy than the stored one (a ONE_TIME_CHARGE
  // notification delivered after the REFUND, a stale device JWS) changes nothing and announces nothing, decided by the
  // write against the stored row. Without a version on either side the state applies, as before.
  const version = p.storeVersion ?? null;
  const versionSql = version ? sql`${version.toISOString()}::timestamptz` : sql`NULL::timestamptz`;
  let older = false;
  if (existing) {
    const ownerFlip = sql`${nonSubscriptions.ownerFlips} + CASE WHEN ${nonSubscriptions.customerId} <> ${values.customerId}::text THEN 1 ELSE 0 END`;
    const [u] = await db.update(nonSubscriptions).set({
      ...values,
      refundFlips: sql`${nonSubscriptions.refundFlips} + ${nullFlip(nonSubscriptions.refundedAt, values.refundedAt)}`,
      ownerFlips: ownerFlip,
      storeVersion: sql`GREATEST(${nonSubscriptions.storeVersion}, ${versionSql})`,
    }).where(and(eq(nonSubscriptions.id, existing.id),
      sql`(${nonSubscriptions.storeVersion} IS NULL OR ${versionSql} IS NULL OR ${nonSubscriptions.storeVersion} <= ${versionSql})`))
      .returning({ refundFlips: nonSubscriptions.refundFlips, ownerFlips: nonSubscriptions.ownerFlips });
    older = !u;
    if (u) oneFlips = u;
    // The purchase still moves to the customer who posted it.
    if (older && transferFrom) {
      const [moved] = await db.update(nonSubscriptions).set({ customerId: owner.id, ownerFlips: ownerFlip })
        .where(eq(nonSubscriptions.id, existing.id)).returning({ refundFlips: nonSubscriptions.refundFlips, ownerFlips: nonSubscriptions.ownerFlips });
      if (moved) oneFlips = moved;
    }
  } else {
    id = newId("", 10);
    // A store webhook and the app's receipt for the same purchase can arrive together: whichever inserts second gets the
    // stored row back from this write (a no-op update; never a cached read) and applies the purchase as an existing one,
    // instead of failing with a 500 on POST /v1/receipts. Once, since the row is passed in.
    const [row] = await db.insert(nonSubscriptions).values({ id, ...values, ...oneFlips, storeVersion: version })
      .onConflictDoUpdate({ target: [nonSubscriptions.projectId, nonSubscriptions.store, nonSubscriptions.storeTransactionId], set: { id: sql`${nonSubscriptions.id}` } })
      .returning();
    if (row && row.id !== id) return applyOneTime(db, customer, p, ctx, row);
  }
  // A stored purchase the store now names a family member's copy: what was booked for it at a price becomes $0, before a
  // refund below copies the sale's amount.
  if (existing && !older && familyShare && existing.ownershipType !== "FAMILY_SHARED") await zeroOneTimeLedger(db, ctx.projectId, p.store, p.storeTransactionId);
  const next = nonSubRowToDomain({ id: id!, ...values } as typeof nonSubscriptions.$inferSelect);
  const subject: EventSubject = {
    store: p.store, productId: p.productIdentifier, periodType: "normal", purchasedAt: p.purchaseDate, expiresAt: null,
    transactionId: p.storeTransactionId, originalTransactionId: p.storeTransactionId, isSandbox: p.isSandbox, isFamilyShare: familyShare,
    countryCode: p.countryCode, price: familyShare && p.price ? { amount: 0, currency: p.price.currency } : p.price, priceUsd: familyShare ? 0 : priceUsd,
    presentedOfferingId: ctx.presentedOfferingId ?? values.presentedOfferingId,
  };
  const scope = `ONCE:${webhookStore(p.store)}:${p.storeTransactionId}`;
  if (transferFrom) await recordTransfer(db, ctx, transferFrom, owner, subject, `TRANSFER:${scope}:${oneFlips.ownerFlips}`);
  // An older copy changes nothing stored, so it announces nothing.
  for (const d of older ? [] : diffNonSubscription(prev, next)) {
    const kind = d.isRefund ? "refund" : d.type === "REFUND_REVERSED" ? "refund_reversal" : "one_time";
    const inserted = await db.insert(transactions).values({
      id: newId("txn_", 16), projectId: ctx.projectId, customerId: owner.id, appId: ctx.appId, store: p.store,
      storeTransactionId: p.storeTransactionId, productIdentifier: p.productIdentifier, kind, occurrence: kind === "one_time" ? 0 : occurrenceOf(oneFlips.refundFlips),
      isSandbox: p.isSandbox, purchasedAt: kind === "refund" ? p.refundedAt ?? at : kind === "refund_reversal" ? at : p.purchaseDate,
      revenueUsd: familyShare ? 0 : (d.isRefund ? -1 : 1) * (priceUsd ?? 0),
      priceAmount: familyShare && p.price ? 0 : p.price?.amount ?? null, priceCurrency: p.price?.currency ?? null, countryCode: p.countryCode ?? null, createdAt: ctx.now, ...(ctx.quiet ? { source: HISTORY_SOURCE } : {}),
      ...(familyShare ? {} : await rowTax(db, ctx.projectId, p.store, p.storeTransactionId, kind, p.price)),
    }).onConflictDoNothing().returning({ id: transactions.id });
    let eventSubject: EventSubject = subject;
    if (kind !== "one_time") {
      const occ = occurrenceOf(oneFlips.refundFlips);
      const settled = (await settleRefund(db, kind, occ, kind === "refund" ? -1 : 1, ctx.projectId, p.store, p.storeTransactionId))
        ?? await storedRow(db, ctx.projectId, p.store, p.storeTransactionId, kind, occ);
      if (settled) eventSubject = { ...subject, ...settled };
    }
    await recordEvent(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, derived: d, subject: eventSubject, now: ctx.now, at,
      priceFinal: p.priceFinal === true, deliver: late ? lateNews(d, p, at, ctx, null) : deliver, dedupKey: kind === "one_time" ? null : `${kind === "refund" ? "REFUND" : "REFUND_REVERSED"}:${scope}:${oneFlips.refundFlips}` });
    if (kind === "refund" && inserted.length) {
      await refundSeen(db, { projectId: ctx.projectId, appId: ctx.appId, customerId: owner.id, store: p.store, transactionId: p.storeTransactionId, productId: p.productIdentifier, sandbox: p.isSandbox, amountUsd: eventSubject.priceUsd ?? null, at: p.refundedAt ?? ctx.now, now: ctx.now });
    }
    if (kind === "one_time" && !ctx.quiet) {
      await grantForPurchase(db, { projectId: ctx.projectId, appId: ctx.appId, customer: owner, appUserId: ctx.appUserId, store: p.store, sandbox: p.isSandbox, productIdentifier: p.productIdentifier, trial: false, transactionId: p.storeTransactionId, now: ctx.now });
    }
  }
  const [o] = await db.select().from(customers).where(eq(customers.id, owner.id));
  return o!;
}

/** The tax the store reported inside a price, or null (readers then estimate it from the country). */
function storeTax(price: { tax?: number | null } | null | undefined): number | null {
  const tax = price?.tax;
  return typeof tax === "number" && Number.isFinite(tax) && tax >= 0 ? tax : null;
}

/**
 * A sale's stored amount when it is more than 0, read by a write that returns the row (Hyperdrive caches reads): what
 * its event announces.
 */
async function settledSale(db: DB, projectId: string, store: string, storeTransactionId: string, kind: string): Promise<Pick<EventSubject, "price" | "priceUsd"> | null> {
  const [row] = await db.update(transactions).set({ id: sql`${transactions.id}` })
    .where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId), eq(transactions.kind, kind), sql`${transactions.priceAmount} > 0`))
    .returning({ amount: transactions.priceAmount, currency: transactions.priceCurrency, usd: transactions.revenueUsd, tax: transactions.taxAmount, taxSource: transactions.taxSource });
  if (!row?.amount || !row.currency) return null;
  return { price: { amount: row.amount, currency: row.currency, ...(row.taxSource === "store" && row.tax !== null ? { tax: row.tax } : {}) }, priceUsd: row.usd };
}

/**
 * A refund (or its reversal) whose notification carried no amount, or 0, reverses what the sale was recorded at: the new
 * ledger row takes the sale's amount, currency and tax in one write. A sale at 0 (a trial) leaves it at 0. Returns what
 * the refund event announces, or null when the row kept its own amount.
 */
async function settleRefund(db: DB, kind: string, occurrence: number, sign: 1 | -1, projectId: string, store: string, storeTransactionId: string): Promise<Pick<EventSubject, "price" | "priceUsd"> | null> {
  const sale = alias(transactions, "sale");
  const [row] = await db.update(transactions).set({
    revenueUsd: sign < 0 ? sql`-${sale.revenueUsd}` : sql`${sale.revenueUsd}`, priceAmount: sql`${sale.priceAmount}`, priceCurrency: sql`${sale.priceCurrency}`,
    taxAmount: sql`${sale.taxAmount}`, taxSource: sql`${sale.taxSource}`,
  }).from(sale).where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId),
    eq(transactions.kind, kind), eq(transactions.occurrence, occurrence), eq(transactions.revenueUsd, 0), eq(sale.projectId, projectId), eq(sale.store, store),
    eq(sale.storeTransactionId, storeTransactionId), inArray(sale.kind, ["purchase", "renewal", "one_time"]), sql`${sale.revenueUsd} > 0`))
    .returning({ amount: transactions.priceAmount, currency: transactions.priceCurrency, usd: transactions.revenueUsd });
  if (!row?.amount || !row.currency) return null;
  return { price: { amount: row.amount, currency: row.currency }, priceUsd: Math.abs(row.usd) };
}

/** A ledger row's amount, read by a write that returns it (Hyperdrive caches reads). */
async function storedRow(db: DB, projectId: string, store: string, storeTransactionId: string, kind: string, occurrence: number): Promise<Pick<EventSubject, "price" | "priceUsd"> | null> {
  const [row] = await db.update(transactions).set({ id: sql`${transactions.id}` })
    .where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId), eq(transactions.kind, kind), eq(transactions.occurrence, occurrence)))
    .returning({ amount: transactions.priceAmount, currency: transactions.priceCurrency, usd: transactions.revenueUsd });
  if (!row?.amount || !row.currency) return null;
  return { price: { amount: row.amount, currency: row.currency }, priceUsd: Math.abs(row.usd) };
}

/**
 * A refund of a period that is no longer the chain's current one (stores report the refund of an older renewal): its sale
 * leaves revenue, with the sale's amount, currency and tax, in one write. The chain itself and its events stay as they
 * are (only the latest period is reported). Nothing happens when that sale was never recorded or is refunded now (more
 * refunds than reversals); with `notCurrent`, also when it is still a chain's current period. The row's occurrence is
 * the number of refunds and reversals before it, so two requests for one refund write one row.
 */
export async function recordPastRefund(db: DB, o: { projectId: string; store: string; storeTransactionId: string; at: Date; now: Date; notCurrent?: boolean }): Promise<boolean> {
  const id = newId("txn_", 16);
  const prior = (kinds: string) => sql.raw(`(SELECT count(*) FROM transactions r WHERE r.project_id = s.project_id AND r.store = s.store AND r.store_transaction_id = s.store_transaction_id AND r.kind IN (${kinds}))`);
  const res = await db.execute(sql`INSERT INTO transactions (id, project_id, customer_id, app_id, store, store_transaction_id, product_identifier, kind, is_sandbox,
      purchased_at, expires_at, revenue_usd, price_amount, price_currency, country_code, tax_amount, tax_source, offer_type, offer_id, occurrence, created_at)
    SELECT ${id}, s.project_id, s.customer_id, s.app_id, s.store, s.store_transaction_id, s.product_identifier, 'refund', s.is_sandbox,
      ${o.at.toISOString()}::timestamptz, s.expires_at, -s.revenue_usd, s.price_amount, s.price_currency, s.country_code, s.tax_amount, s.tax_source, s.offer_type, s.offer_id,
      ${prior("'refund', 'refund_reversal'")}::int, ${o.now.toISOString()}::timestamptz
    FROM transactions s
    WHERE s.project_id = ${o.projectId} AND s.store = ${o.store} AND s.store_transaction_id = ${o.storeTransactionId}
      AND s.kind IN ('purchase', 'renewal', 'one_time') AND s.revenue_usd > 0
      AND ${prior("'refund'")} <= ${prior("'refund_reversal'")}
      ${o.notCurrent ? sql`AND NOT EXISTS (SELECT 1 FROM subscriptions c WHERE c.project_id = s.project_id AND c.store = s.store AND c.store_transaction_id = s.store_transaction_id)` : sql``}
    LIMIT 1
    ON CONFLICT DO NOTHING
    RETURNING id`);
  const rows = Array.isArray(res) ? res : (res as { rows?: unknown[] }).rows ?? [];
  return rows.length > 0;
}

/** A one-time purchase's ledger rows (sale, refund, reversal) at $0: it is a family member's copy, which nobody paid for. */
export async function zeroOneTimeLedger(db: DB, projectId: string, store: string, storeTransactionId: string) {
  await db.update(transactions).set({
    revenueUsd: 0,
    priceAmount: sql`CASE WHEN ${transactions.priceAmount} IS NULL THEN NULL ELSE 0 END`,
    taxAmount: sql`CASE WHEN ${transactions.taxAmount} IS NULL THEN NULL ELSE 0 END`,
  }).where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId),
    inArray(transactions.kind, ["one_time", "refund", "refund_reversal"])));
}

/**
 * A replay of store history (services/apple-history.ts) read a period older than the chain's stored one: its sale goes
 * into the ledger once, so revenue charts get it (a sale row of that transaction already there, such as an imported one,
 * wins). Nothing else changes: the stored period, events and deliveries stay as they are. Returns whether a row was added.
 */
export async function recordPastSale(db: DB, o: { projectId: string; customerId: string; appId: string | null; purchase: VerifiedSubscription; now: Date; fetch?: FxFetch | null }): Promise<boolean> {
  const p = o.purchase;
  const kind = p.periodType === "trial" ? "trial" : laterApplePeriod(p) ? "renewal" : "purchase";
  const [known] = await db.select({ id: transactions.id }).from(transactions).where(and(eq(transactions.projectId, o.projectId), eq(transactions.store, p.store),
    eq(transactions.storeTransactionId, p.storeTransactionId), inArray(transactions.kind, ["purchase", "renewal", "trial"]))).limit(1);
  if (known) return false;
  // A family member's copy is a $0 row (see applySubscription).
  const familyShare = p.ownershipType === "FAMILY_SHARED";
  const priceUsd = kind === "trial" || familyShare ? 0 : await usdValue(db, p.price, p.purchaseDate, o.fetch);
  const inserted = await db.insert(transactions).values({
    id: newId("txn_", 16), projectId: o.projectId, customerId: o.customerId, appId: o.appId, store: p.store, storeTransactionId: p.storeTransactionId,
    productIdentifier: p.productIdentifier, kind, isSandbox: p.isSandbox, occurrence: 0, purchasedAt: p.purchaseDate, expiresAt: p.expiresDate,
    revenueUsd: priceUsd ?? 0, priceAmount: familyShare && p.price ? 0 : p.price?.amount ?? null, priceCurrency: p.price?.currency ?? null, countryCode: p.countryCode ?? null,
    createdAt: o.now, source: HISTORY_SOURCE, offerType: p.offerType ?? null, offerId: p.offerId ?? null, ...(kind === "trial" || familyShare ? {} : taxColumns(p.price)),
  }).onConflictDoNothing().returning({ id: transactions.id });
  return inserted.length > 0;
}

/**
 * SQL: `tx` is a later transaction id than the stored one. Only for the App Store, whose numeric transaction ids grow
 * with each transaction; for any other store it is false, so an id never wins on its spelling.
 */
function laterTransactionId(store: string, tx: string): SQL {
  if ((store !== "app_store" && store !== "mac_app_store") || !/^[0-9]{1,30}$/.test(tx)) return sql`false`;
  const t = tx.replace(/^0+(?=.)/, "");
  const stored = sql`ltrim(${subscriptions.storeTransactionId}, '0')`;
  return sql`(${subscriptions.storeTransactionId} ~ '^[0-9]+$' AND (length(${stored}) < ${t.length}::int OR (length(${stored}) = ${t.length}::int AND ${stored} < ${t}::text)))`;
}

/**
 * The ledger occurrence of a refund or reversal: its purchase's refund flip count after the change, minus one. The first
 * refund is 0, as servers before migration 0051 and the RevenueCat import write it, so the unique key still keeps one
 * row when they record the same refund; migration 0051 starts each purchase's count after the rows it already has.
 */
const occurrenceOf = (refundFlips: number) => Math.max(0, refundFlips - 1);

type Flips = { unsubscribeFlips: number; billingFlips: number; refundFlips: number; pauseFlips: number; productFlips: number; priceIncreaseFlips: number; ownerFlips: number };
const FLIPS = {
  unsubscribeFlips: subscriptions.unsubscribeFlips, billingFlips: subscriptions.billingFlips, refundFlips: subscriptions.refundFlips, pauseFlips: subscriptions.pauseFlips,
  productFlips: subscriptions.productFlips, priceIncreaseFlips: subscriptions.priceIncreaseFlips, ownerFlips: subscriptions.ownerFlips,
};
type FlipState = { unsubscribeDetectedAt: Date | null; billingIssuesDetectedAt: Date | null; refundedAt: Date | null; autoResumeDate: Date | null; productIdentifier: string; autoRenewProductId: string | null; priceIncreaseStatus: string | null; customerId: string };

/** 1 when a nullable column turns null or non-null with the new value, else 0 (in SQL, against the stored row). */
const nullFlip = (col: AnyPgColumn, next: unknown): SQL => sql`CASE WHEN (${col} IS NULL) <> ${next === null || next === undefined}::boolean THEN 1 ELSE 0 END`;
const changed = (col: AnyPgColumn, next: string | null): SQL => sql`CASE WHEN ${col} IS DISTINCT FROM ${next}::text THEN 1 ELSE 0 END`;

/** The flip counts of a chain written for the first time: 1 for each state it starts in. */
function initialFlips(v: FlipState): Flips {
  return {
    unsubscribeFlips: v.unsubscribeDetectedAt ? 1 : 0, billingFlips: v.billingIssuesDetectedAt ? 1 : 0, refundFlips: v.refundedAt ? 1 : 0,
    pauseFlips: v.autoResumeDate ? 1 : 0, productFlips: v.autoRenewProductId && v.autoRenewProductId !== v.productIdentifier ? 1 : 0,
    priceIncreaseFlips: v.priceIncreaseStatus ? 1 : 0, ownerFlips: 0,
  };
}

/**
 * The flip counters of an UPDATE that writes `v`: each goes up by one when its state changes against the stored row. Two
 * requests applying one change (both read the state before it) bump it once between them, so both derive the same key.
 */
function flipUpdates(v: FlipState) {
  return {
    unsubscribeFlips: sql`${subscriptions.unsubscribeFlips} + ${nullFlip(subscriptions.unsubscribeDetectedAt, v.unsubscribeDetectedAt)}`,
    billingFlips: sql`${subscriptions.billingFlips} + ${nullFlip(subscriptions.billingIssuesDetectedAt, v.billingIssuesDetectedAt)}`,
    refundFlips: sql`${subscriptions.refundFlips} + ${nullFlip(subscriptions.refundedAt, v.refundedAt)}`,
    pauseFlips: sql`${subscriptions.pauseFlips} + ${nullFlip(subscriptions.autoResumeDate, v.autoResumeDate)}`,
    productFlips: sql`${subscriptions.productFlips} + CASE WHEN ${subscriptions.productIdentifier} IS DISTINCT FROM ${v.productIdentifier}::text OR ${subscriptions.autoRenewProductId} IS DISTINCT FROM ${v.autoRenewProductId}::text THEN 1 ELSE 0 END`,
    priceIncreaseFlips: sql`${subscriptions.priceIncreaseFlips} + ${changed(subscriptions.priceIncreaseStatus, v.priceIncreaseStatus)}`,
    ownerFlips: sql`${subscriptions.ownerFlips} + ${changed(subscriptions.customerId, v.customerId)}`,
  };
}

/**
 * The de-duplication key of a lifecycle event of a subscription chain (events.dedup_key): the type, the chain and the
 * flip count of the state that changed. A repeat of the same kind of change (cancel → uncancel → cancel, a second billing
 * issue, a second refund) has a higher count, so it is a new event. Sales use saleEventKey (null here); EXPIRATION is
 * decided by marking the chain ended (expired_event_at); a SUBSCRIPTION_EXTENDED is one per new end of the same period.
 */
export function lifecycleKey(scope: string, d: DerivedEvent, f: Flips, p: { storeTransactionId: string; expiresDate: Date | null }): string | null {
  switch (d.type) {
    case "CANCELLATION": return d.isRefund ? `REFUND:${scope}:${f.refundFlips}` : `CANCELLATION:${scope}:${f.unsubscribeFlips}`;
    case "UNCANCELLATION": return `UNCANCELLATION:${scope}:${f.unsubscribeFlips}`;
    case "REFUND_REVERSED": return `REFUND_REVERSED:${scope}:${f.refundFlips}`;
    case "BILLING_ISSUE": return `BILLING_ISSUE:${scope}:${f.billingFlips}`;
    case "SUBSCRIPTION_PAUSED": return `SUBSCRIPTION_PAUSED:${scope}:${f.pauseFlips}`;
    case "PRODUCT_CHANGE": return `PRODUCT_CHANGE:${scope}:${f.productFlips}`;
    case "PRICE_INCREASE_CONSENT_REQUIRED": case "PRICE_INCREASE_CONSENT_APPROVED": return `${d.type}:${scope}:${f.priceIncreaseFlips}`;
    case "SUBSCRIPTION_EXTENDED": return `SUBSCRIPTION_EXTENDED:${scope}:${p.storeTransactionId}:${p.expiresDate?.getTime() ?? "none"}`;
    default: return null;
  }
}

/** The tax the store reported inside the price (core tax.ts); without one the columns stay null and readers estimate it. */
function taxColumns(price: { tax?: number | null } | null | undefined): { taxAmount: number; taxSource: "store" } | Record<string, never> {
  const tax = price?.tax;
  return typeof tax === "number" && Number.isFinite(tax) && tax >= 0 ? { taxAmount: tax, taxSource: "store" } : {};
}

/**
 * The tax columns of a new ledger row. A refund or reversal carries the tax of the purchase it refunds (the refund
 * notification's price rarely reports it), so a refunded sale nets to zero net of taxes as well as gross.
 */
async function rowTax(db: DB, projectId: string, store: string, storeTransactionId: string, kind: string, price: { tax?: number | null } | null | undefined) {
  if (kind === "refund" || kind === "refund_reversal") {
    const [orig] = await db.select({ taxAmount: transactions.taxAmount, taxSource: transactions.taxSource }).from(transactions)
      .where(and(eq(transactions.projectId, projectId), eq(transactions.store, store), eq(transactions.storeTransactionId, storeTransactionId),
        inArray(transactions.kind, ["purchase", "renewal", "one_time"]))).limit(1);
    if (orig && orig.taxAmount !== null) return { taxAmount: orig.taxAmount, taxSource: orig.taxSource ?? "store" };
  }
  return taxColumns(price);
}

/** Refund Control bookkeeping never fails the purchase it rides on. */
async function refundSeen(db: DB, o: Parameters<typeof noteRefund>[1]) {
  try { await noteRefund(db, o); } catch (e) { console.warn("Recording a refund for Refund Control failed", e); }
}

const planKey = (p: { productIdentifier: string; productPlanIdentifier?: string | null }) =>
  p.productPlanIdentifier ? `${p.productIdentifier}:${p.productPlanIdentifier}` : p.productIdentifier;
const minDate = (a: Date, b: Date) => (a < b ? a : b);

/**
 * An immediate upgrade, downgrade or crossgrade on Google Play issues a new purchase token whose `linkedPurchaseToken`
 * is the old one. The new token is its own chain (INITIAL_PURCHASE); the old chain ends at the switch with a
 * PRODUCT_CHANGE event for the old product (no CANCELLATION, no EXPIRATION), on whichever path learns of the new token
 * first: the device posting it to /v1/receipts, or the store notification. Idempotent.
 */
async function applyReplacement(db: DB, ctx: ApplyContext, next: VerifiedSubscription) {
  const [old] = await db.select().from(subscriptions)
    .where(and(eq(subscriptions.projectId, ctx.projectId), eq(subscriptions.store, next.store), eq(subscriptions.storeKey, next.replacesStoreKey!))).limit(1);
  if (!old) return;
  const oldOriginal = old.originalTransactionId ?? old.storeKey;
  const [done] = await db.select({ id: schema.events.id }).from(schema.events).where(and(
    eq(schema.events.projectId, ctx.projectId), eq(schema.events.customerId, old.customerId), eq(schema.events.type, "PRODUCT_CHANGE"),
    sql`${schema.events.payload}->'event'->>'original_transaction_id' = ${oldOriginal}`,
    sql`${schema.events.payload}->'event'->>'transaction_id' = ${old.storeTransactionId ?? ""}`,
  )).limit(1);
  let expiresDate = old.expiresDate ? minDate(old.expiresDate, next.originalPurchaseDate) : next.originalPurchaseDate;
  if (next.replacedExpiresDate) expiresDate = minDate(expiresDate, next.replacedExpiresDate);
  // What the old chain was switched into: a deferred replacement's new token keeps the old product until it renews into this one.
  const switchedTo = next.autoRenewProductId ?? next.productIdentifier;
  await db.update(subscriptions).set({
    expiresDate, gracePeriodExpiresDate: null, billingIssuesDetectedAt: null, billingRetryEndedAt: null, autoResumeDate: null,
    autoRenewProductId: switchedTo, expiredEventAt: old.expiredEventAt ?? ctx.now, updatedAt: ctx.now,
  }).where(eq(subscriptions.id, old.id));
  // A switch announced already (scheduled on the old chain, or by a deferred replacement's new token when first seen) is not
  // announced again when the new product starts.
  if (done || planKey(old) === planKey(next) || (old.autoRenewProductId ?? null) === next.productIdentifier) return;
  const [oldOwner] = await db.select().from(customers).where(eq(customers.id, old.customerId));
  if (!oldOwner) return;
  const aliases = await db.select({ a: schema.customerAliases.appUserId }).from(schema.customerAliases).where(eq(schema.customerAliases.customerId, oldOwner.id));
  const d = subRowToDomain(old);
  await recordEvent(db, {
    projectId: ctx.projectId, appId: old.appId ?? ctx.appId, customer: oldOwner, appUserId: aliases.find((a) => !isAnonymous(a.a))?.a ?? oldOwner.originalAppUserId,
    // Google's immediate replacement: `product_id` is the old product and there is no `new_product_id` (RevenueCat sends it only for
    // the App Store, deferred Google Play changes and its own billing).
    derived: { type: "PRODUCT_CHANGE" }, now: ctx.now, at: ctx.at, deliver: !ctx.quiet, dedupKey: `PRODUCT_CHANGE:${webhookStore(d.store)}:${old.storeKey}:replaced:${old.storeTransactionId ?? ""}`,
    subject: {
      store: d.store, productId: d.productIdentifier, productPlanId: d.productPlanIdentifier, periodType: d.periodType,
      purchasedAt: d.purchaseDate, expiresAt: expiresDate, transactionId: d.storeTransactionId ?? null, originalTransactionId: oldOriginal,
      isSandbox: d.isSandbox, isFamilyShare: d.ownershipType === "FAMILY_SHARED", countryCode: old.countryCode, price: d.price, priceUsd: old.priceUsd,
      presentedOfferingId: old.presentedOfferingId,
    },
  });
}

export { findCustomer };

/**
 * Applies a purchase update that came from a store notification (not from a device).
 * The owner is whoever holds that store key; unknown chains are created on an anonymous customer only when `createIfUnknown` is set
 * (RevenueCat's "track new purchases from server-to-server notifications").
 * Returns false when the purchase is unknown and was not created.
 */
type FromStoreOptions = {
  projectId: string; appId: string; purchase: VerifiedPurchase; now: Date; createIfUnknown?: boolean; appUserIdHint?: string | null; presentedOfferingId?: string | null; fetch?: FxFetch | null; quiet?: boolean; at?: Date; historyApplied?: boolean;
  /**
   * The hint is the purchase's real owner by another system's record (an import): an anonymous owner no app ever used (a
   * replay of store history made it) is merged into the hinted customer even when the hint is an anonymous id too.
   */
  adoptUnusedOwner?: boolean;
  /** A customer created here is first and last seen then (an import: Apple's date), so it never counts as seen in the app today. */
  customerSince?: Date;
  /** With `quiet`: see ApplyContext.pendingMark. */
  pendingMark?: Date;
};

/** A customer no SDK has ever been seen as: made by a replay of store history or a server-side purchase. */
const neverSeenInApp = (c: CustomerRow) => !c.lastSeenSdkVersion && !c.lastSeenAppVersion && !c.lastSeenPlatform;

/** A write refused because a row it points at is gone (Postgres foreign_key_violation). */
const missingReference = (e: unknown) => {
  const code = (e as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  return code === "23503";
};

export async function applyFromStore(db: DB, opts: FromStoreOptions): Promise<boolean> {
  try {
    return await applyFromStoreOnce(db, opts);
  } catch (e) {
    // The owner it read was merged away meanwhile (a receipt post for the same purchase merges an anonymous owner into
    // the poster): once more, from the chain's owner now.
    if (!missingReference(e)) throw e;
    return applyFromStoreOnce(db, opts);
  }
}

async function applyFromStoreOnce(db: DB, opts: FromStoreOptions): Promise<boolean> {
  const { projectId, appId, purchase: p, now } = opts;
  let ownerId: string | null = null;
  if (p.kind === "subscription") {
    await adoptImportedChain(db, projectId, p);
    const [row] = await db.select({ c: subscriptions.customerId }).from(subscriptions)
      .where(and(eq(subscriptions.projectId, projectId), eq(subscriptions.store, p.store), eq(subscriptions.storeKey, p.storeKey))).limit(1);
    ownerId = row?.c ?? null;
  } else {
    const [row] = await db.select({ c: nonSubscriptions.customerId }).from(nonSubscriptions)
      .where(and(eq(nonSubscriptions.projectId, projectId), eq(nonSubscriptions.store, p.store), eq(nonSubscriptions.storeTransactionId, p.storeTransactionId))).limit(1);
    ownerId = row?.c ?? null;
  }
  let owner: CustomerRow | undefined;
  let created = false;
  if (ownerId) [owner] = await db.select().from(customers).where(eq(customers.id, ownerId));
  if (!owner && opts.appUserIdHint) owner = (await findCustomer(db, projectId, opts.appUserIdHint)) ?? undefined;
  // A purchase first recorded without its app user id (Stripe sends customer.subscription.created before the Checkout
  // Session's metadata arrives) belongs to the customer the store now names: an anonymous owner is merged into it, as a receipt would.
  // An import (adoptUnusedOwner) moves only an owner no app ever used, whatever the hint: a merge cannot be undone.
  if (owner && ownerId && opts.appUserIdHint && (opts.adoptUnusedOwner ? neverSeenInApp(owner) : !isAnonymous(opts.appUserIdHint)) && (await isOnlyAnonymous(db, owner.id))) {
    const { getOrCreateCustomer } = await import("../repo/customers.js");
    // Made as of Apple's date when quiet, like a customer a replay creates, so it never counts as seen in the app today.
    const { customer: target, created: made } = await getOrCreateCustomer(db, projectId, opts.appUserIdHint, opts.customerSince ?? (opts.quiet && opts.at ? opts.at : now));
    if (target.id !== owner.id) {
      created = made;
      await mergeCustomers(db, owner.id, target.id);
      // An import moving a purchase onto its owner by another system's record announces no alias.
      await recordSubscriberAlias(db, { projectId, appId, customerId: target.id, appUserId: opts.appUserIdHint, sandbox: p.isSandbox, now, deliver: !opts.quiet && !opts.adoptUnusedOwner });
      owner = target;
    }
  }
  if (!owner) {
    if (!opts.createIfUnknown) return false;
    const { getOrCreateCustomer } = await import("../repo/customers.js");
    // A replay creates the customer as of Apple's date, so it never counts as seen in the app today (Active Customers).
    ({ customer: owner, created } = await getOrCreateCustomer(db, projectId, opts.appUserIdHint ?? `$RCAnonymousID:${crypto.randomUUID().replace(/-/g, "")}`, opts.customerSince ?? (opts.quiet && opts.at ? opts.at : now)));
  }
  const { eventAppUserId } = await import("../repo/customers.js");
  const appUserId = await eventAppUserId(db, owner, opts.appUserIdHint);
  await applyPurchases(db, owner, [p], { projectId, appId, appUserId, now, fromDevice: false, customerCreated: created, presentedOfferingId: opts.presentedOfferingId ?? null, fetch: opts.fetch, quiet: opts.quiet, at: opts.at, historyApplied: opts.historyApplied, pendingMark: opts.pendingMark });
  return true;
}
