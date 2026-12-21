import { and, asc, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import { newId } from "@revenuedot/core";
import { schema } from "@revenuedot/db";
import type { AppRecord, Deps } from "../context.js";
import { Codes, RCError } from "../errors.js";
import { pingHeartbeat } from "../health.js";
import { AppleApiClientError, AppleRateLimitError, type AppStoreServerApi, type StatusesResponse } from "../stores/apple/api.js";
import { appleApiFor, appleStoreOf, expectedBundleId, verifyRenewalJws, verifyTransactionJws, xcodeRootsOf } from "../stores/apple/index.js";
import { AUTO_RENEWABLE, appleStillRetrying, type AppleRenewalInfo, type AppleTransaction } from "../stores/apple/map.js";
import { notMoving } from "./archive/moving.js";
import { notReplaying } from "./apple-history.js";
import { healAppleChain } from "./apple-transactions.js";
import { settleReplayedChains } from "./expiration.js";
import { appleKeySet, withStoreSecrets } from "./store-secrets.js";

/**
 * The daily App Store audit (prd/apple-audit/PRD.md): every production subscription chain RevenueDot stores for an App
 * Store app with an In-App Purchase key is read from Apple once a day (Get All Subscription Statuses) and compared with
 * the stored chain field by field. Each difference is healed from Apple (services/apple-transactions.ts healAppleChain:
 * quietly, with the chain's missing periods and refunds in the sales ledger) and read again; what still differs is
 * read and healed once more at the end of the pass. Chains Apple knows that RevenueDot lacks are found on the way (the
 * other chains of each status answer, and every purchase in Apple's notification history of the last 48 hours) and
 * imported. Each pass is a row in apple_audit_runs, each chain that differed a row in apple_audit_findings.
 *
 * Apple's side is derived on its own here from Apple's documented meanings (appleFacts), not with the store mapper
 * (stores/apple/map.ts), so a mapping mistake shows as a difference instead of hiding on both sides.
 *
 * The cron works on a pass within a time budget, a page of chains at a time, and records the store key it reached
 * (`cursor`). Apple's rate limit or an outage pauses the pass (Retry-After); a key Apple refuses ends it. When every
 * app's pass of the UTC day is done, the verdict goes to the heartbeat monitor (REVENUEDOT_APPLE_AUDIT_HEARTBEAT_URL):
 * a ping when nothing is left different, `/fail` when something is, or when a pass has not finished by 22:00 UTC.
 */

const R = schema.appleAuditRuns;
const F = schema.appleAuditFindings;
const D = schema.appleAuditDays;
const S = schema.subscriptions;
const N = schema.nonSubscriptions;
const A = schema.apps;
const H = schema.appleHistoryImports;
const APPLE_TYPES = ["app_store", "mac_app_store"];
/** Apple's notification history read each day for purchases RevenueDot never heard of (lost notifications). */
export const HISTORY_CHECK_MS = 48 * 3_600_000;
/** Chains loaded per query; Apple reads and heals at once (Workers keep 6 connections open per invocation). */
const PAGE = 60;
const READS_AT_ONCE = 6;
const HEALS_AT_ONCE = 4;
/** A tick holds a pass this long; one that dies leaves it for the next tick after this. */
const LEASE_MS = 3 * 60_000;
/** Failed ticks in a row at the same chain before that chain is recorded as unreadable and the pass moves on. */
const MAX_ATTEMPTS = 8;
/** A pass not done by this time of its UTC day is reported as failed. */
const REPORT_BY_MS = 22 * 3_600_000;
/** Dates match within a second (Apple's are milliseconds; some stored ones were rounded to the second). */
const TOLERANCE_MS = 1000;

export type AuditRun = typeof R.$inferSelect;
export type AuditFinding = typeof F.$inferSelect;
type SubRow = typeof S.$inferSelect;
type Api = AppStoreServerApi;
export interface FieldDiff { field: string; stored: unknown; apple: unknown }

export const dayOf = (d: Date) => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------------------------------------------------------------
// Comparing one chain

/** Apple's subscription status values (https://developer.apple.com/documentation/appstoreserverapi/status). */
const STATUS: Record<number, string> = { 1: "active", 2: "expired", 3: "billing_retry", 4: "grace", 5: "revoked" };

/** One chain's state in the terms both sides are compared in. Dates are epoch milliseconds. */
export interface Facts {
  status: string;
  /** The customer has access now: Apple status 1 (active) or 4 (billing grace period). The field that matters most. */
  access: boolean;
  productId: string;
  expires: number | null;
  /** The billing grace period's end, while a failed renewal is being retried (or was). */
  grace: number | null;
  /** The last renewal failed (Apple retries it, is in grace, or gave up on a billing error). */
  billingIssue: boolean;
  /** The chain renews at the period end. null: Apple's renewal info does not say. */
  willRenew: boolean | null;
  /** The product the next period switches to, when it differs. undefined: Apple sent no renewal info. */
  pendingProduct: string | null | undefined;
  periodType: string;
  offerType: string | null;
  revoked: number | null;
  ownership: string;
  price: number | null;
  currency: string | null;
  transactionId: string | null;
  originalTransactionId: string | null;
}

/**
 * Apple's state of a chain from its status and the latest signed transaction and renewal info, by Apple's documented
 * meanings: status 1 active, 2 expired, 3 billing retry, 4 billing grace period, 5 revoked; a period with an offer is a
 * trial when free (offerDiscountType FREE_TRIAL or price 0), introductory for paid introductory offers and offer codes,
 * normal otherwise (RevenueCat's period types); expirationIntent 2 is a billing error.
 */
export function appleFacts(status: number, tx: AppleTransaction, ri: AppleRenewalInfo | null): Facts {
  const billingIssue = status === 3 || status === 4 || ri?.isInBillingRetryPeriod === true || ri?.expirationIntent === 2;
  const expires = typeof tx.expiresDate === "number" ? tx.expiresDate : null;
  const g = ri?.gracePeriodExpiresDate;
  const free = tx.offerDiscountType === "FREE_TRIAL" || tx.price === 0;
  const priced = typeof tx.price === "number" && !!tx.currency;
  return {
    status: STATUS[status] ?? `status_${status}`, access: status === 1 || status === 4, productId: tx.productId, expires,
    grace: billingIssue && typeof g === "number" && (expires === null || g > expires) ? g : null,
    billingIssue,
    // RevenueDot reports a billing failure as auto-renew off (RevenueCat's cancel_reason BILLING_ERROR).
    willRenew: typeof ri?.autoRenewStatus === "number" ? ri.autoRenewStatus === 1 && !billingIssue : null,
    pendingProduct: ri ? (ri.autoRenewProductId && ri.autoRenewProductId !== tx.productId ? ri.autoRenewProductId : null) : undefined,
    periodType: !tx.offerType ? "normal" : free ? "trial" : tx.offerType === 1 || tx.offerType === 3 ? "intro" : "normal",
    offerType: tx.offerType === 1 ? (free ? "free_trial" : "introductory") : tx.offerType === 2 ? "promotional" : tx.offerType === 3 ? "offer_code" : tx.offerType === 4 ? "win_back" : null,
    revoked: typeof tx.revocationDate === "number" ? tx.revocationDate : null,
    ownership: tx.inAppOwnershipType === "FAMILY_SHARED" ? "FAMILY_SHARED" : "PURCHASED",
    price: priced ? tx.price! / 1000 : null, currency: priced ? tx.currency! : null,
    transactionId: tx.transactionId, originalTransactionId: tx.originalTransactionId || tx.transactionId,
  };
}

/**
 * RevenueDot's state of a stored chain: revoked when refunded; active while the period runs; in its grace period while a
 * billing issue's grace runs; in billing retry while a billing issue stands and Apple has not given up
 * (billing_retry_ended_at, at most 60 days: appleStillRetrying); expired otherwise.
 */
export function storedFacts(s: SubRow, now: Date): Facts {
  const t = (d: Date | null) => d?.getTime() ?? null;
  const expires = t(s.expiresDate);
  const grace = t(s.gracePeriodExpiresDate);
  const billing = !!s.billingIssuesDetectedAt;
  const at = now.getTime();
  const status = s.refundedAt ? "revoked" : expires === null || expires > at ? "active"
    : billing && grace !== null && grace > at ? "grace" : appleStillRetrying(s, now) ? "billing_retry" : "expired";
  return {
    status, access: status === "active" || status === "grace", productId: s.productIdentifier, expires, grace, billingIssue: billing,
    willRenew: !s.unsubscribeDetectedAt,
    pendingProduct: s.autoRenewProductId && s.autoRenewProductId !== s.productIdentifier ? s.autoRenewProductId : null,
    periodType: s.periodType, offerType: s.offerType ?? null, revoked: t(s.refundedAt),
    ownership: s.ownershipType === "FAMILY_SHARED" ? "FAMILY_SHARED" : "PURCHASED",
    price: s.priceAmount, currency: s.priceCurrency, transactionId: s.storeTransactionId, originalTransactionId: s.originalTransactionId,
  };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const datesDiffer = (a: number | null, b: number | null) => (a === null) !== (b === null) || (a !== null && b !== null && Math.abs(a - b) > TOLERANCE_MS);

/** The fields where the stored chain differs from Apple's, `access` first. Renewal fields are not compared for a revoked chain. */
export function compareChain(apple: Facts, stored: Facts): FieldDiff[] {
  const out: FieldDiff[] = [];
  const add = (field: string, s: unknown, a: unknown) => out.push({ field, stored: s, apple: a });
  if (apple.access !== stored.access) add("access", stored.access, apple.access);
  if (apple.status !== stored.status) add("status", stored.status, apple.status);
  if (apple.productId !== stored.productId) add("product_id", stored.productId, apple.productId);
  if (datesDiffer(apple.expires, stored.expires)) add("expires_date", iso(stored.expires), iso(apple.expires));
  if (datesDiffer(apple.revoked, stored.revoked)) add("refunded_at", iso(stored.revoked), iso(apple.revoked));
  if (apple.ownership !== stored.ownership) add("ownership", stored.ownership, apple.ownership);
  if (apple.transactionId !== stored.transactionId) add("transaction_id", stored.transactionId, apple.transactionId);
  if (apple.originalTransactionId !== stored.originalTransactionId) add("original_transaction_id", stored.originalTransactionId, apple.originalTransactionId);
  if (apple.periodType !== stored.periodType) add("period_type", stored.periodType, apple.periodType);
  if (apple.offerType !== stored.offerType) add("offer_type", stored.offerType, apple.offerType);
  if (apple.price !== null && (stored.price === null || Math.abs(apple.price - stored.price) > 0.0005 || apple.currency !== stored.currency)) {
    add("price", stored.price === null ? null : `${stored.price} ${stored.currency}`, `${apple.price} ${apple.currency}`);
  }
  if (apple.status !== "revoked") {
    if (apple.billingIssue !== stored.billingIssue) add("billing_issue", stored.billingIssue, apple.billingIssue);
    if (datesDiffer(apple.grace, stored.grace)) add("grace_period_expires_date", iso(stored.grace), iso(apple.grace));
    if (apple.willRenew !== null && apple.willRenew !== stored.willRenew) add("auto_renew", stored.willRenew, apple.willRenew);
    if (apple.pendingProduct !== undefined && apple.pendingProduct !== stored.pendingProduct) add("auto_renew_product", stored.pendingProduct, apple.pendingProduct);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading Apple

type Read =
  | { kind: "ok"; status: number; tx: AppleTransaction; ri: AppleRenewalInfo | null; others: string[]; otid: string }
  | { kind: "absent"; others: string[] }
  | { kind: "error"; message: string }
  | { kind: "retry"; message: string; rateLimitMs?: number | null };

/**
 * One Get All Subscription Statuses call for a chain: its latest transaction (verified) and the other chains Apple lists
 * with it. A chain stored under a later transaction id of it (an import keyed it so) is found through the transaction's
 * history, which names its original transaction id.
 */
async function readChain(api: Api, app: AppRecord, otid: string, now: Date, keys: string[] = [otid]): Promise<Read> {
  const res = await api.subscriptionStatusesOrNoRecord("production", otid);
  const opts = { bundleId: expectedBundleId(app), xcodeRoots: xcodeRootsOf(app), now, source: "apple" as const };
  type Last = NonNullable<NonNullable<StatusesResponse["data"]>[number]["lastTransactions"]>[number];
  const all: Last[] = (res?.data ?? []).flatMap((g) => g.lastTransactions ?? []);
  let found = all.find((lt) => keys.includes(lt.originalTransactionId)) ?? null;
  if (!found && all.length) {
    const signed = await api.history("production", otid);
    const mine = (signed ?? []).map((j) => payloadOf(j) as Partial<AppleTransaction> | null).find((t) => t?.transactionId && keys.includes(t.transactionId));
    if (mine?.originalTransactionId) found = all.find((lt) => lt.originalTransactionId === mine.originalTransactionId) ?? null;
  }
  const others = all.map((lt) => lt.originalTransactionId).filter((id) => id !== found?.originalTransactionId);
  if (!found) return { kind: "absent", others };
  const tx = await verifyTransactionJws(found.signedTransactionInfo, opts);
  const ri = found.signedRenewalInfo ? await verifyRenewalJws(found.signedRenewalInfo, opts) : null;
  return { kind: "ok", status: found.status, tx, ri, others, otid: found.originalTransactionId };
}

class KeyRefused extends Error {}

/** What an error reading or healing a chain means: wait and try again, or a problem with that one chain. A refused key ends the pass. */
function classify(e: unknown): Extract<Read, { kind: "error" | "retry" }> {
  if (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY) throw new KeyRefused(e.message);
  if (e instanceof AppleRateLimitError) return { kind: "retry", message: e.message, rateLimitMs: e.retryAfterMs ?? 60_000 };
  if (e instanceof AppleApiClientError) return { kind: "error", message: e.message };
  if (e instanceof RCError && e.status === 503) return { kind: "retry", message: e.message };
  console.error("apple audit: reading a chain failed", e);
  return { kind: "retry", message: e instanceof Error ? e.message : String(e) };
}

async function pool<T, U>(items: T[], limit: number, work: (item: T) => Promise<U>): Promise<U[]> {
  const out: U[] = new Array(items.length);
  let next = 0;
  let failure: unknown = null;
  const lane = async () => {
    while (failure === null && next < items.length) {
      const i = next++;
      try { out[i] = await work(items[i]!); } catch (e) { failure ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
  if (failure !== null) throw failure;
  return out;
}

const otidOf = (s: Pick<SubRow, "originalTransactionId" | "storeKey">) => s.originalTransactionId || s.storeKey;

/** The payload of a JWS, unverified (discovery only: every purchase found is read again from Apple, verified). */
const payloadOf = (jws: string | undefined): Record<string, unknown> | null => {
  try {
    const part = (jws ?? "").split(".")[1] ?? "";
    return JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  } catch { return null; }
};

// ---------------------------------------------------------------------------------------------------------------------
// A pass

interface Ctx {
  deps: Deps;
  app: AppRecord;
  api: Api;
  run: AuditRun;
  /** The pass's counters as this tick moves them. */
  c: Counters;
  store: string;
  /** Apple's rate limit was reached in this tick: no more calls until it lifts. */
  limited: number | null;
  timeLeft: () => number;
  /**
   * The app's "Track new purchases from server-to-server notifications": only then are purchases Apple knows and
   * RevenueDot lacks imported (a live notification would not create them either).
   */
  trackNew: boolean;
}

/** Time a heal needs (two or three Apple calls and the writes): one started later waits for the next tick. */
const HEAL_RESERVE_MS = 6000;

/** Counters of a pass, kept on the row as the tick goes. */
type Counters = Pick<AuditRun, "checked" | "withDiffs" | "healed" | "remaining" | "missing" | "missingHealed" | "errors" | "diffs" | "appleCalls">;

const counters = (r: AuditRun): Counters => ({
  checked: r.checked, withDiffs: r.withDiffs, healed: r.healed, remaining: r.remaining, missing: r.missing, missingHealed: r.missingHealed,
  errors: r.errors, diffs: { ...r.diffs }, appleCalls: r.appleCalls,
});

/** The stored chain for an original transaction id (by its store key, else its original transaction id). */
async function storedChain(ctx: Ctx, otid: string): Promise<SubRow | null> {
  const rows = await ctx.deps.db.select().from(S).where(and(eq(S.projectId, ctx.app.projectId), eq(S.store, ctx.store), or(eq(S.storeKey, otid), eq(S.originalTransactionId, otid))))
    .orderBy(sql`(${S.storeKey} = ${otid}) desc`).limit(1);
  return rows[0] ?? null;
}

interface Outcome {
  remaining: FieldDiff[]; healed: boolean; error: string | null; retry: boolean; appleStatus: number | null; subscriptionId: string | null;
  /** Not tried: the tick's budget was spent. The pass's recheck heals it. */
  deferred?: boolean;
  /** The chain's original transaction id as Apple answered (a chain stored under a later id of it). */
  otid?: string;
}

/**
 * Heals one chain (or imports one Apple knows and RevenueDot lacks) from Apple, then reads it again and compares.
 * `retry`: Apple's limit or an outage stopped it; the pass's recheck tries again.
 */
async function heal(ctx: Ctx, otid: string, before: FieldDiff[], oneTime = false): Promise<Outcome> {
  const keep = (error: string, retry: boolean, sub: string | null = null): Outcome => ({ remaining: before, healed: false, error, retry, appleStatus: null, subscriptionId: sub });
  if (ctx.limited !== null) return keep("Apple's rate limit was reached; tried again later in the pass.", true);
  if (ctx.timeLeft() < HEAL_RESERVE_MS) return { ...keep("Healed later in the pass.", true), deferred: true };
  let error: string | null = null;
  try {
    ctx.c.appleCalls += 2;
    const res = await healAppleChain(ctx.deps, ctx.app, ctx.api, otid);
    if (res.status === "failed" || res.status === "not_found") error = res.error ?? res.status;
    if (res.status === "failed" && res.retryable) return keep(error ?? "failed", true);
  } catch (e) {
    const c = classify(e);
    if (c.kind === "retry") { if (c.rateLimitMs) ctx.limited = c.rateLimitMs; return keep(c.message, true); }
    error = c.message;
  }
  if (oneTime) {
    const [row] = await ctx.deps.db.select({ id: N.id }).from(N).where(and(eq(N.projectId, ctx.app.projectId), eq(N.store, ctx.store), eq(N.storeTransactionId, otid))).limit(1);
    return { remaining: row ? [] : before, healed: !!row, error: row ? null : error ?? "The purchase could not be imported.", retry: false, appleStatus: null, subscriptionId: row?.id ?? null };
  }
  return recheck(ctx, otid, error);
}

/** Reads a chain from Apple and compares it with what is stored now. */
async function recheck(ctx: Ctx, otid: string, error: string | null = null): Promise<Outcome> {
  const row = await storedChain(ctx, otid);
  let read: Read;
  try {
    ctx.c.appleCalls++;
    read = await readChain(ctx.api, ctx.app, otid, ctx.deps.now(), row ? [otid, row.storeKey] : [otid]);
  } catch (e) {
    read = classify(e);
  }
  if (read.kind === "retry") {
    if (read.rateLimitMs) ctx.limited = read.rateLimitMs;
    return { remaining: [{ field: "chain", stored: row ? "stored" : null, apple: "unread" }], healed: false, error: read.message, retry: true, appleStatus: null, subscriptionId: row?.id ?? null };
  }
  if (read.kind === "absent" && row) {
    // Apple has no record of a stored chain, read twice (Apple Accounts deleted since, for one). One RevenueDot gives no
    // access to differs in nothing a customer could see: nothing is left to fix, and it counts as unknown to Apple. One
    // that gives access is a difference.
    const access = storedFacts(row, ctx.deps.now()).access;
    return { remaining: access ? [{ field: "chain", stored: "gives access", apple: "unknown" }] : [], healed: false, retry: false, appleStatus: null, subscriptionId: row.id,
      error: access ? "Apple has no record of this chain in production, and RevenueDot gives access to it." : "Apple has no record of this chain in production; RevenueDot gives no access to it." };
  }
  if (read.kind !== "ok") {
    return { remaining: [{ field: "chain", stored: row ? "stored" : null, apple: read.kind === "absent" ? "unknown" : "error" }], healed: false, error: read.kind === "error" ? read.message : error, retry: false, appleStatus: null, subscriptionId: row?.id ?? null };
  }
  if (!row) return { remaining: [{ field: "chain", stored: null, apple: STATUS[read.status] ?? read.status }], healed: false, error: error ?? "The chain could not be imported.", retry: false, appleStatus: read.status, subscriptionId: null };
  const remaining = compareChain(appleFacts(read.status, read.tx, read.ri), storedFacts(row, ctx.deps.now()));
  const dupes = await duplicatesOf(ctx, [read.otid]);
  if ((dupes.get(read.otid) ?? 0) > 1) remaining.push({ field: "duplicate_rows", stored: dupes.get(read.otid), apple: 1 });
  return { remaining, healed: remaining.length === 0, error: remaining.length ? error : null, retry: false, appleStatus: read.status, subscriptionId: row.id, otid: read.otid };
}

/** How many stored rows each chain has (by store key or original transaction id): more than one is a difference. */
async function duplicatesOf(ctx: Ctx, otids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!otids.length) return out;
  const rows = await ctx.deps.db.select({ key: S.storeKey, otid: S.originalTransactionId }).from(S)
    .where(and(eq(S.projectId, ctx.app.projectId), eq(S.store, ctx.store), or(inArray(S.storeKey, otids), inArray(S.originalTransactionId, otids))));
  for (const id of otids) out.set(id, rows.filter((r) => r.key === id || r.otid === id).length);
  return out;
}

/** Of these original transaction ids, those no stored chain has (by store key, original or latest transaction id). */
async function unknownChains(ctx: Ctx, otids: string[]): Promise<string[]> {
  if (!otids.length) return [];
  const rows = await ctx.deps.db.select({ key: S.storeKey, otid: S.originalTransactionId, tx: S.storeTransactionId }).from(S)
    .where(and(eq(S.projectId, ctx.app.projectId), eq(S.store, ctx.store), or(inArray(S.storeKey, otids), inArray(S.originalTransactionId, otids), inArray(S.storeTransactionId, otids))));
  const known = new Set(rows.flatMap((r) => [r.key, r.otid, r.tx]));
  return otids.filter((id) => !known.has(id));
}

/** Ids this pass already recorded a finding for (a chain listed in many answers is looked at once). */
async function alreadyFound(ctx: Ctx, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await ctx.deps.db.select({ id: F.originalTransactionId }).from(F).where(and(eq(F.runId, ctx.run.id), inArray(F.originalTransactionId, ids)));
  return new Set(rows.map((r) => r.id));
}

type NewFinding = typeof F.$inferInsert;

const findingOf = (ctx: Ctx, otid: string, kind: string, fields: FieldDiff[], o: Outcome): NewFinding => ({
  id: newId("aaf_", 16), runId: ctx.run.id, projectId: ctx.app.projectId, appId: ctx.app.id, originalTransactionId: otid,
  subscriptionId: o.subscriptionId, kind, appleStatus: o.appleStatus, fields, remaining: o.healed ? [] : o.remaining, healed: o.healed,
  error: o.healed ? null : o.error, attempts: o.retry ? 0 : 1, createdAt: ctx.deps.now(),
});

/** Imports what Apple knows and RevenueDot lacks, as findings of kind `missing`. */
async function importMissing(ctx: Ctx, ids: { id: string; oneTime: boolean }[], c: Counters) {
  if (!ctx.trackNew || !ids.length) return;
  const seen = await alreadyFound(ctx, ids.map((x) => x.id));
  const todo = ids.filter((x) => !seen.has(x.id));
  if (!todo.length) return;
  // `purchase`: a one-time purchase (the recheck looks for it there).
  const found = (oneTime: boolean): FieldDiff[] => [{ field: oneTime ? "purchase" : "chain", stored: null, apple: "known" }];
  const outs = await pool(todo, HEALS_AT_ONCE, (x) => heal(ctx, x.id, found(x.oneTime), x.oneTime));
  const rows = todo.map((x, i) => findingOf(ctx, x.id, "missing", found(x.oneTime), outs[i]!));
  await ctx.deps.db.insert(F).values(rows);
  c.missing += rows.length;
  c.missingHealed += rows.filter((r) => r.healed).length;
  // Nothing left to fix (imported, then unknown to Apple's status read, giving no access): no difference left.
  c.remaining += rows.filter((r) => !r.healed && (r.remaining as FieldDiff[]).length > 0).length;
  for (const r of rows) if (!r.healed && !(r.remaining as FieldDiff[]).length) c.diffs.unknown_to_apple = (c.diffs.unknown_to_apple ?? 0) + 1;
  c.diffs.missing_chain = (c.diffs.missing_chain ?? 0) + rows.length;
}

/**
 * Apple's notification history of the 48 hours before the pass started: every purchase in it that RevenueDot never
 * stored is imported, a page of 20 notifications at a time. Apple's pagination token is kept in the pass's `cursor`, so
 * a long history carries on in the next tick. Returns the token to carry on with, or null when Apple has no more.
 */
async function historyPhase(ctx: Ctx, c: Counters, from: string | null): Promise<{ done: boolean; token: string | null }> {
  const end = ctx.run.createdAt.getTime();
  let token = from;
  for (let page = 0; page < 500; page++) {
    if (ctx.timeLeft() < 3000) return { done: false, token };
    c.appleCalls++;
    let body: Awaited<ReturnType<Api["notificationHistory"]>>;
    try {
      body = await ctx.api.notificationHistory("production", { startDate: end - HISTORY_CHECK_MS, endDate: end }, token);
    } catch (e) {
      // Apple refused the token (it expired): the history again from the start; what was imported is found stored.
      if (e instanceof AppleApiClientError && e.status === 400 && token) { token = null; continue; }
      throw e;
    }
    const subs = new Set<string>();
    const oneTime = new Set<string>();
    for (const it of body?.notificationHistory ?? []) {
      const data = payloadOf(it.signedPayload)?.data as { signedTransactionInfo?: string } | undefined;
      const tx = payloadOf(data?.signedTransactionInfo) as Partial<AppleTransaction> | null;
      if (!tx?.transactionId) continue;
      if (tx.type === AUTO_RENEWABLE) subs.add(tx.originalTransactionId || tx.transactionId);
      else oneTime.add(tx.transactionId);
    }
    if (ctx.trackNew && (subs.size || oneTime.size)) {
      const missingSubs = await unknownChains(ctx, [...subs]);
      const one = [...oneTime];
      const haveOne = one.length ? new Set((await ctx.deps.db.select({ id: N.storeTransactionId }).from(N)
        .where(and(eq(N.projectId, ctx.app.projectId), eq(N.store, ctx.store), inArray(N.storeTransactionId, one)))).map((r) => r.id)) : new Set<string>();
      await importMissing(ctx, [...missingSubs.map((id) => ({ id, oneTime: false })), ...one.filter((id) => !haveOne.has(id)).map((id) => ({ id, oneTime: true }))], c);
    }
    if (!body?.hasMore || !body.paginationToken) return { done: true, token: null };
    token = body.paginationToken;
  }
  return { done: true, token: null };
}

/**
 * Reads, compares and heals one page of stored chains. Returns how many of them it finished: a chain Apple could not
 * answer for now (rate limit, outage) and everything after it wait for the next tick.
 */
async function chainsPage(ctx: Ctx, rows: SubRow[], c: Counters): Promise<{ done: number; retry: Extract<Read, { kind: "retry" }> | null }> {
  const now = ctx.deps.now();
  const reads = await pool(rows, READS_AT_ONCE, async (row): Promise<Read> => {
    if (ctx.limited !== null) return { kind: "retry", message: "Apple's rate limit was reached.", rateLimitMs: ctx.limited };
    try {
      c.appleCalls++;
      return await readChain(ctx.api, ctx.app, otidOf(row), now, [otidOf(row), row.storeKey]);
    } catch (e) {
      const r = classify(e);
      if (r.kind === "retry" && r.rateLimitMs) ctx.limited = r.rateLimitMs;
      return r;
    }
  });
  const stop = reads.findIndex((r) => r.kind === "retry");
  const done = stop === -1 ? rows.length : stop;
  const chains = rows.slice(0, done);
  const dupes = await duplicatesOf(ctx, chains.map(otidOf));
  const todo: { row: SubRow; otid: string; kind: string; fields: FieldDiff[]; read: Read }[] = [];
  for (const [i, row] of chains.entries()) {
    const read = reads[i]!;
    const otid = otidOf(row);
    if (read.kind === "error") { c.errors++; todo.push({ row, otid, kind: "error", fields: [{ field: "chain", stored: "stored", apple: "error" }], read }); continue; }
    c.checked++;
    if (read.kind === "absent") {
      // Apple has no record of it: a difference until the pass's recheck reads it again (absentOutcome).
      todo.push({ row, otid, kind: "absent", fields: [{ field: "chain", stored: storedFacts(row, now).access ? "gives access" : "no access", apple: "unknown" }], read });
      continue;
    }
    if (read.kind !== "ok") continue;
    const fields = compareChain(appleFacts(read.status, read.tx, read.ri), storedFacts(row, now));
    if ((dupes.get(otid) ?? 0) > 1) fields.push({ field: "duplicate_rows", stored: dupes.get(otid), apple: 1 });
    if (fields.length) todo.push({ row, otid: read.otid, kind: fields.some((f) => f.field === "duplicate_rows") && fields.length === 1 ? "duplicate" : "diff", fields, read });
  }
  for (const t of todo) {
    c.withDiffs++;
    for (const f of t.fields) c.diffs[f.field] = (c.diffs[f.field] ?? 0) + 1;
  }
  // Heal what differs (a chain Apple does not know, or one with only extra rows, cannot be healed from Apple).
  const outs = await pool(todo, HEALS_AT_ONCE, async (t): Promise<Outcome> => {
    const status = t.read.kind === "ok" ? t.read.status : null;
    if (t.kind === "absent") return { remaining: t.fields, healed: false, retry: false, appleStatus: status, subscriptionId: t.row.id, error: "Apple has no record of this chain in production; read again at the end of the pass." };
    if (t.kind === "duplicate") return { remaining: t.fields, healed: false, error: "Several rows hold this chain.", retry: false, appleStatus: status, subscriptionId: t.row.id };
    if (t.kind === "error") return { remaining: t.fields, healed: false, error: t.read.kind === "error" ? t.read.message : null, retry: false, appleStatus: null, subscriptionId: t.row.id };
    return heal(ctx, t.otid, t.fields);
  });
  const findings = todo.map((t, i) => findingOf(ctx, t.otid, t.kind, t.fields, { ...outs[i]!, subscriptionId: outs[i]!.subscriptionId ?? t.row.id, appleStatus: outs[i]!.appleStatus ?? (t.read.kind === "ok" ? t.read.status : null) }));
  if (findings.length) await ctx.deps.db.insert(F).values(findings);
  c.healed += findings.filter((f) => f.healed).length;
  // Nothing left to fix (a heal that found the chain unknown to Apple, giving no access): no difference left.
  c.remaining += findings.filter((f) => !f.healed && (f.remaining as FieldDiff[]).length > 0).length;
  for (const f of findings) if (!f.healed && !(f.remaining as FieldDiff[]).length) c.diffs.unknown_to_apple = (c.diffs.unknown_to_apple ?? 0) + 1;
  // Other chains Apple listed with these (the customer's other subscription groups, family copies) that RevenueDot lacks.
  const others = [...new Set(reads.slice(0, done).flatMap((r) => (r.kind === "ok" || r.kind === "absent" ? r.others : [])))];
  if (others.length && ctx.limited === null) await importMissing(ctx, (await unknownChains(ctx, others)).map((id) => ({ id, oneTime: false })), c);
  return { done, retry: stop === -1 ? null : reads[stop] as Extract<Read, { kind: "retry" }> };
}

/** The end of a pass: what is still different (or was not healed for a rate limit) is read and healed once more. */
async function recheckPhase(ctx: Ctx, c: Counters): Promise<boolean> {
  while (ctx.timeLeft() > 2000 && ctx.limited === null) {
    const open = await ctx.deps.db.select().from(F).where(and(eq(F.runId, ctx.run.id), eq(F.healed, false), lte(F.attempts, 1), inArray(F.kind, ["diff", "missing", "error", "absent"]), sql`jsonb_array_length(${F.remaining}) > 0`))
      .orderBy(asc(F.attempts), asc(F.id)).limit(PAGE);
    if (!open.length) return true;
    const outs = await pool(open, HEALS_AT_ONCE, async (f): Promise<Outcome> => {
      if (ctx.timeLeft() < HEAL_RESERVE_MS) return { remaining: f.remaining, healed: false, error: f.error, retry: true, appleStatus: null, subscriptionId: null, deferred: true };
      // A missing one-time purchase: imported once it is stored.
      if (f.kind === "missing" && f.fields[0]?.field === "purchase") {
        const [one] = await ctx.deps.db.select({ id: N.id }).from(N).where(and(eq(N.projectId, ctx.app.projectId), eq(N.store, ctx.store), eq(N.storeTransactionId, f.originalTransactionId))).limit(1);
        return one ? { remaining: [], healed: true, error: null, retry: false, appleStatus: null, subscriptionId: one.id } : heal(ctx, f.originalTransactionId, f.fields, true);
      }
      if (f.kind === "missing" && !(await storedChain(ctx, f.originalTransactionId))) return heal(ctx, f.originalTransactionId, f.fields, false);
      const now = await recheck(ctx, f.originalTransactionId);
      // Healed meanwhile, or Apple could not answer, or does not know it: as it is. Still different: healed once more.
      return now.healed || now.retry || now.appleStatus === null ? now : heal(ctx, now.otid ?? f.originalTransactionId, now.remaining);
    });
    for (const [i, f] of open.entries()) {
      const o = outs[i]!;
      // Apple's rate limit or the budget: the same finding again in a later tick. An outage counts as this finding's try.
      if (o.deferred || (o.retry && ctx.limited !== null)) continue;
      await ctx.deps.db.update(F).set({ healed: o.healed, remaining: o.healed ? [] : o.remaining, error: o.healed ? null : o.error ?? f.error, attempts: f.attempts + 1, appleStatus: o.appleStatus ?? f.appleStatus, subscriptionId: o.subscriptionId ?? f.subscriptionId }).where(eq(F.id, f.id));
      if (o.healed) {
        c.remaining--;
        if (f.kind === "missing") c.missingHealed++; else c.healed++;
      } else if (!o.remaining.length) {
        // Nothing left to fix (a chain unknown to Apple that gives no access): no difference left.
        c.remaining--;
        c.diffs.unknown_to_apple = (c.diffs.unknown_to_apple ?? 0) + 1;
      }
    }
    if (outs.some((o) => o.deferred)) return false;
  }
  return false;
}

type RunUpdate = { [K in keyof typeof R.$inferInsert]?: (typeof R.$inferInsert)[K] };

/** Works on one pass until it is done or the budget is spent. Returns null when another tick holds it. */
export async function workAuditRun(deps: Deps, runId: string, now: Date, budgetMs: number): Promise<AuditRun | null> {
  const started = Date.now();
  const { db } = deps;
  const [run] = await db.update(R).set({ nextAttemptAt: new Date(now.getTime() + LEASE_MS), startedAt: sql`coalesce(${R.startedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(R.id, runId), eq(R.status, "running"), lte(R.nextAttemptAt, now), notReplaying(R.appId))).returning();
  if (!run) return null;
  const c = counters(run);
  const save = async (set: RunUpdate) => (await db.update(R).set({ ...c, ...set }).where(eq(R.id, run.id)).returning())[0] ?? null;
  let ctx: Ctx | null = null;
  try {
    const [row] = await db.select().from(A).where(eq(A.id, run.appId));
    if (!row) return save({ status: "failed", lastError: "The app was deleted.", finishedAt: deps.now() });
    const app = await withStoreSecrets(deps, row) as AppRecord;
    const api = appleApiFor(deps.stores, app, deps.fetch, deps.now);
    if (!api) return save({ status: "failed", lastError: "The app has no In-App Purchase key.", finishedAt: deps.now() });
    ctx = { deps, app, api, run, c, store: appleStoreOf(app), limited: null, timeLeft: () => budgetMs - (Date.now() - started), trackNew: app.credentials?.track_new_purchases === true };
    // What an earlier history import left pending is settled against that run's end first, as an import by transaction id
    // does: a heal written beside such a mark would hand a long-ended chain to the expiry sweep, which announces it now.
    const [lastReplay] = await db.select({ endDate: H.endDate }).from(H).where(eq(H.appId, app.id)).orderBy(desc(H.createdAt)).limit(1);
    if (lastReplay && !(await settleReplayedChains(db, app.id, lastReplay.endDate, () => ctx!.timeLeft() > 5000)).complete) return save({ nextAttemptAt: deps.now() });
    let phase = run.phase;
    let cursor = run.cursor;
    let attempts = run.attempts;
    if (phase === "history") {
      const h = await historyPhase(ctx, c, cursor);
      if (!h.done) return save({ cursor: h.token, attempts: 0, lastError: null, nextAttemptAt: deps.now() });
      phase = "chains";
      cursor = null;
    }
    while (phase === "chains" && ctx.timeLeft() > 3000) {
      const rows = await db.select().from(S).where(and(
        eq(S.projectId, app.projectId), eq(S.store, ctx.store), eq(S.appId, app.id), eq(S.isSandbox, false), ...(cursor ? [gt(S.storeKey, cursor)] : []),
      )).orderBy(asc(S.storeKey)).limit(PAGE);
      if (!rows.length) { phase = "recheck"; cursor = null; break; }
      const { done, retry } = await chainsPage(ctx, rows, c);
      if (done) { cursor = rows[done - 1]!.storeKey; attempts = 0; }
      if (retry) {
        // Apple's rate limit or an outage: wait. The same chain failing tick after tick is recorded as unreadable and passed.
        attempts++;
        if (!retry.rateLimitMs && attempts >= MAX_ATTEMPTS) {
          const stuck = rows[done]!;
          await db.insert(F).values(findingOf(ctx, otidOf(stuck), "error", [{ field: "chain", stored: "stored", apple: "error" }], { remaining: [{ field: "chain", stored: "stored", apple: "error" }], healed: false, error: retry.message, retry: false, appleStatus: null, subscriptionId: stuck.id }));
          c.errors++; c.withDiffs++; c.remaining++;
          cursor = stuck.storeKey; attempts = 0;
          continue;
        }
        const wait = retry.rateLimitMs ? Math.max(60_000, retry.rateLimitMs) : Math.min(3_600_000, 60_000 * 2 ** (attempts - 1));
        return save({ phase, cursor, attempts, lastError: retry.message, nextAttemptAt: new Date(deps.now().getTime() + wait) });
      }
      await save({ phase, cursor, attempts, lastError: null });
    }
    if (phase === "recheck") {
      if (await recheckPhase(ctx, c)) phase = "done";
      else if (ctx.limited !== null) return save({ phase, cursor, lastError: "Apple's rate limit was reached.", nextAttemptAt: new Date(deps.now().getTime() + Math.max(60_000, ctx.limited)) });
    }
    if (phase === "done") return save({ phase, cursor: null, status: "done", attempts: 0, finishedAt: deps.now(), nextAttemptAt: deps.now() });
    return save({ phase, cursor, attempts, nextAttemptAt: deps.now() });
  } catch (e) {
    if (e instanceof KeyRefused || (e instanceof RCError && e.code === Codes.INVALID_APPLE_SUBSCRIPTION_KEY)) return save({ status: "failed", lastError: e.message, finishedAt: deps.now(), nextAttemptAt: deps.now() });
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof AppleRateLimitError) return save({ lastError: message, nextAttemptAt: new Date(deps.now().getTime() + Math.max(60_000, e.retryAfterMs ?? 0)) });
    if (!(e instanceof RCError) && !(e instanceof AppleApiClientError)) console.error(`apple audit ${run.id} failed`, e);
    const attempts = run.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) return save({ status: "failed", attempts, lastError: message, finishedAt: deps.now(), nextAttemptAt: deps.now() });
    return save({ attempts, lastError: message, nextAttemptAt: new Date(deps.now().getTime() + Math.min(3_600_000, 60_000 * 2 ** run.attempts)) });
  }
}

/** Apps the audit covers: App Store apps with an In-App Purchase key, outside projects that are moving. */
async function auditedApps(deps: Deps) {
  const rows = await deps.db.select().from(A).where(and(inArray(A.type, APPLE_TYPES), notMoving(A.projectId)));
  return rows.filter((a) => appleKeySet(a));
}

/** Starts today's pass for every covered app that has none yet. */
export async function queueDailyAudits(deps: Deps, now: Date): Promise<number> {
  const day = dayOf(now);
  const apps = await auditedApps(deps);
  if (!apps.length) return 0;
  const have = new Set((await deps.db.select({ appId: R.appId }).from(R).where(and(eq(R.day, day), eq(R.trigger, "daily")))).map((r) => r.appId));
  const todo = apps.filter((a) => !have.has(a.id));
  if (!todo.length) return 0;
  const made = await deps.db.insert(R).values(todo.map((a) => ({ id: newId("aar_", 16), projectId: a.projectId, appId: a.id, day, trigger: "daily", nextAttemptAt: now, createdAt: now })))
    .onConflictDoNothing().returning({ id: R.id });
  return made.length;
}

export class AuditQueueError extends Error {
  constructor(public kind: "unsupported" | "credentials", message: string) { super(message); }
}

/** Starts a pass for one app now (the API), or returns the one running. */
export async function queueAppleAudit(deps: Deps, app: AppRecord, now: Date): Promise<{ run: AuditRun; queued: boolean }> {
  if (!APPLE_TYPES.includes(app.type)) throw new AuditQueueError("unsupported", "Only App Store apps have an App Store audit.");
  if (!appleKeySet(app)) throw new AuditQueueError("credentials", "Save the app's In-App Purchase key first: the audit reads every subscription from Apple.");
  const [open] = await deps.db.select().from(R).where(and(eq(R.appId, app.id), eq(R.status, "running"))).orderBy(desc(R.createdAt)).limit(1);
  if (open) return { run: open, queued: false };
  const [run] = await deps.db.insert(R).values({ id: newId("aar_", 16), projectId: app.projectId, appId: app.id, day: dayOf(now), trigger: "api", nextAttemptAt: now, createdAt: now }).returning();
  return { run: run!, queued: true };
}

export interface AuditWork { runs: number; checked: number; withDiffs: number; healed: number; remaining: number; missing: number; reported: "ok" | "fail" | null }

/**
 * The scheduled job: starts today's passes, works on due ones (apps side by side, each within the budget), and reports
 * the day's verdict to the heartbeat monitor. Apps replaying their notification history wait.
 */
export async function runAppleAudit(deps: Deps, now: Date, opts: { budgetMs?: number } = {}): Promise<AuditWork> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 25_000;
  const out: AuditWork = { runs: 0, checked: 0, withDiffs: 0, healed: 0, remaining: 0, missing: 0, reported: null };
  await queueDailyAudits(deps, now);
  const due = await deps.db.select({ id: R.id, appId: R.appId, checked: R.checked, withDiffs: R.withDiffs, healed: R.healed, remaining: R.remaining, missing: R.missing }).from(R)
    .where(and(eq(R.status, "running"), lte(R.nextAttemptAt, now), notMoving(R.projectId), notReplaying(R.appId))).orderBy(asc(R.nextAttemptAt)).limit(12);
  const perApp = [...new Map(due.map((r) => [r.appId, r] as const)).values()];
  await Promise.all(perApp.map(async (r) => {
    const left = budget - (Date.now() - started);
    if (left <= 3000) return;
    try {
      const after = await workAuditRun(deps, r.id, now, left);
      if (!after) return;
      out.runs++;
      out.checked += after.checked - r.checked; out.withDiffs += after.withDiffs - r.withDiffs; out.healed += after.healed - r.healed;
      out.remaining += after.remaining - r.remaining; out.missing += after.missing - r.missing;
    } catch (e) {
      console.error(`apple audit ${r.id} failed`, e);
    }
  }));
  try { out.reported = await reportAuditDay(deps, deps.now(), deps.appleAuditHeartbeatUrl ?? null); } catch (e) { console.error("apple audit: reporting the day failed", e); }
  return out;
}

/**
 * The day's verdict, sent once (and again when it changes, e.g. after a pass asked for on the API): "ok" when every
 * app's latest pass of the day is done with nothing left different; "fail" when something is left, a pass failed, or
 * one has not finished by 22:00 UTC. Apps with no production chains and nothing missing do not count (a test app whose
 * key Apple refuses). null while passes are still running, or when the verdict was already sent.
 */
export async function reportAuditDay(deps: Deps, now: Date, url: string | null): Promise<"ok" | "fail" | null> {
  const day = dayOf(now);
  const runs = await deps.db.select().from(R).where(eq(R.day, day)).orderBy(desc(R.createdAt));
  if (!runs.length) return null;
  const latest = [...new Map(runs.reverse().map((r) => [r.appId, r] as const)).values()];
  const late = now.getTime() - Date.parse(`${day}T00:00:00Z`) >= REPORT_BY_MS;
  if (!late && latest.some((r) => r.status === "running")) return null;
  const bad: AuditRun[] = [];
  for (const r of latest) {
    if (r.status === "done" && r.remaining === 0) continue;
    if (r.status === "failed" && r.missing === 0) {
      const [chain] = await deps.db.select({ id: S.id }).from(S).where(and(eq(S.appId, r.appId), eq(S.isSandbox, false), inArray(S.store, APPLE_TYPES))).limit(1);
      if (!chain) continue;
    }
    bad.push(r);
  }
  const verdict = bad.length ? "fail" : "ok";
  const [prev] = await deps.db.select().from(D).where(eq(D.day, day));
  if (prev?.verdict === verdict) return null;
  await deps.db.insert(D).values({ day, verdict, reportedAt: now }).onConflictDoUpdate({ target: D.day, set: { verdict, reportedAt: now } });
  if (bad.length) console.warn(`apple audit ${day}: ${bad.map((r) => `${r.appId} ${r.status} remaining=${r.remaining}${r.lastError ? ` (${r.lastError})` : ""}`).join("; ")}`);
  await pingHeartbeat(url, verdict === "ok", deps.fetch);
  return verdict;
}

// ---------------------------------------------------------------------------------------------------------------------
// API

export function auditRunShape(r: AuditRun) {
  return {
    object: "apple_audit_run", id: r.id, app_id: r.appId, day: r.day, trigger: r.trigger, status: r.status, phase: r.phase,
    checked: r.checked, with_differences: r.withDiffs, healed: r.healed, remaining: r.remaining, missing: r.missing, missing_imported: r.missingHealed,
    errors: r.errors, differences_by_field: r.diffs, apple_calls: r.appleCalls, last_error: r.lastError,
    created_at: r.createdAt.getTime(), started_at: r.startedAt?.getTime() ?? null, finished_at: r.finishedAt?.getTime() ?? null,
  };
}

export function auditFindingShape(f: AuditFinding) {
  return {
    object: "apple_audit_finding", id: f.id, run_id: f.runId, original_transaction_id: f.originalTransactionId, subscription_id: f.subscriptionId,
    kind: f.kind, apple_status: f.appleStatus, differences: f.fields, remaining: f.remaining, healed: f.healed, error: f.error, attempts: f.attempts,
    created_at: f.createdAt.getTime(),
  };
}

/** The app's latest passes, newest first, and what the latest pass left different. */
export async function auditOf(deps: Pick<Deps, "db">, appId: string, limit = 7) {
  const runs = await deps.db.select().from(R).where(eq(R.appId, appId)).orderBy(desc(R.createdAt)).limit(limit);
  const latest = runs[0];
  const open = latest ? await deps.db.select().from(F).where(and(eq(F.runId, latest.id), eq(F.healed, false))).orderBy(asc(F.createdAt)).limit(200) : [];
  return { runs, open };
}
