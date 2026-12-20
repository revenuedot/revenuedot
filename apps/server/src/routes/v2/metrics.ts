import { commissionModel } from "../../services/commission.js";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { accessEndsAt, commission, mrrFactor, productKeysFor, revenueFactor, taxShare, type Store } from "@revenuedot/core";
import { schema, type DB } from "@revenuedot/db";
import type { Deps } from "../../context.js";
import { subRowToDomain } from "../../repo/customers.js";
import { paramError, round2, scope, type V2Router } from "./common.js";

const DAY = 86400_000;

/**
 * Normalises a price to one month with RevenueCat's MRR table (1 week ×4, 1 day ×30, 1 year ×1/12 …), shared with the
 * charts so the Overview MRR card equals the MRR chart (packages/core/src/charts/time.ts).
 */
export const monthlyFactor = mrrFactor;

/**
 * Family Sharing copies of a project's purchases in one environment: ledger rows of a customer's family-shared product
 * bought while that copy ran ([original purchase, end or Apple's revocation)). The member made no payment, so these rows
 * count in no subscription, trial, MRR or revenue figure, as RevenueCat counts them. Rows booked before family copies were
 * written at $0 still carry the organizer's price; this leaves them out too. A purchase of the same product the customer
 * makes once the copy ended (or Apple revoked it) is theirs and counts. A refund or its reversal goes with its sale (same
 * store and transaction id): it is dated when it happened, which can lie on the other side of the window.
 */
type LedgerRow = { customerId: string; store: string; productIdentifier: string; purchasedAt: Date; kind: string; storeTransactionId: string };
const SALE_KINDS = ["purchase", "renewal", "trial", "one_time"];

export async function withoutFamily<T extends LedgerRow>(db: DB, projectId: string, sandbox: boolean, rows: T[]): Promise<T[]> {
  const S = schema.subscriptions;
  const copies = await db.select({ c: S.customerId, store: S.store, product: S.productIdentifier, from: S.originalPurchaseDate, to: S.expiresDate, revoked: S.refundedAt }).from(S)
    .where(and(eq(S.projectId, projectId), eq(S.isSandbox, sandbox), eq(S.ownershipType, "FAMILY_SHARED")));
  if (!copies.length || !rows.length) return rows;
  const byKey = new Map<string, { from: number; to: number }[]>();
  for (const r of copies) {
    const k = `${r.c}:${r.store}:${r.product}`;
    // A copy Apple revoked (the member left the family) ends then, not at its period's end.
    const to = Math.min(r.to?.getTime() ?? Infinity, r.revoked?.getTime() ?? Infinity);
    byKey.set(k, [...(byKey.get(k) ?? []), { from: r.from.getTime(), to }]);
  }
  const inCopy = (x: Pick<LedgerRow, "customerId" | "store" | "productIdentifier" | "purchasedAt">) =>
    (byKey.get(`${x.customerId}:${x.store}:${x.productIdentifier}`) ?? []).some((w) => x.purchasedAt.getTime() >= w.from && x.purchasedAt.getTime() < w.to);
  const isRefund = (x: LedgerRow) => x.kind === "refund" || x.kind === "refund_reversal";
  const sales = new Map<string, Pick<LedgerRow, "customerId" | "store" | "productIdentifier" | "purchasedAt">>();
  for (const x of rows) if (!isRefund(x)) sales.set(`${x.store}:${x.storeTransactionId}`, x);
  // Sales outside the loaded rows, read per store so the lookup uses the ledger's unique index
  // (project_id, store, store_transaction_id, kind, occurrence) instead of scanning the project's rows.
  const missing = new Map<string, Set<string>>();
  for (const x of rows) if (isRefund(x) && !sales.has(`${x.store}:${x.storeTransactionId}`)) missing.set(x.store, (missing.get(x.store) ?? new Set()).add(x.storeTransactionId));
  const T = schema.transactions;
  for (const [store, idSet] of missing) {
    const ids = [...idSet];
    for (let i = 0; i < ids.length; i += 500) {
      const found = await db.select({ customerId: T.customerId, store: T.store, productIdentifier: T.productIdentifier, purchasedAt: T.purchasedAt, storeTransactionId: T.storeTransactionId }).from(T)
        .where(and(eq(T.projectId, projectId), eq(T.store, store), inArray(T.storeTransactionId, ids.slice(i, i + 500)), inArray(T.kind, SALE_KINDS), eq(T.isSandbox, sandbox)));
      for (const f of found) sales.set(`${f.store}:${f.storeTransactionId}`, f);
    }
  }
  return rows.filter((x) => !inCopy(isRefund(x) ? sales.get(`${x.store}:${x.storeTransactionId}`) ?? x : x));
}

export interface OverviewValues {
  active_trials: number; active_subscriptions: number; mrr: number; revenue: number; new_customers: number; active_users: number;
}

/**
 * The overview numbers, computed live from our tables.
 * - active_trials: trial-period subscriptions that currently give access.
 * - active_subscriptions: paid subscriptions that currently give access (no trials, no promotional grants, no refunds).
 * - Family Sharing copies count in neither, nor in MRR: the member made no payment (as RevenueCat's charts, and ours, count).
 * - mrr: those paid subscriptions' USD price normalised to one month by the product's duration.
 * - revenue: USD sum of transactions (refunds negative) in the last 28 days, Family Sharing copies left out.
 * - new_customers / active_users: customers first seen / last seen in the last 28 days.
 * Subscriptions and revenue count one environment (production by default).
 */
export async function overviewValues(db: DB, projectId: string, now: Date, environment: "production" | "sandbox" = "production"): Promise<OverviewValues> {
  const sandbox = environment === "sandbox";
  const since = new Date(now.getTime() - 28 * DAY);
  const [subs, products, txns, custs] = await Promise.all([
    db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, projectId), eq(schema.subscriptions.isSandbox, sandbox))),
    db.select().from(schema.products).where(eq(schema.products.projectId, projectId)),
    db.select({ usd: schema.transactions.revenueUsd, customerId: schema.transactions.customerId, store: schema.transactions.store, productIdentifier: schema.transactions.productIdentifier,
      purchasedAt: schema.transactions.purchasedAt, kind: schema.transactions.kind, storeTransactionId: schema.transactions.storeTransactionId }).from(schema.transactions)
      .where(and(eq(schema.transactions.projectId, projectId), eq(schema.transactions.isSandbox, sandbox), gte(schema.transactions.purchasedAt, since), lte(schema.transactions.purchasedAt, now))),
    db.select({ firstSeen: schema.customers.firstSeen, lastSeen: schema.customers.lastSeen }).from(schema.customers).where(eq(schema.customers.projectId, projectId)),
  ]);
  const durationOf = (s: typeof subs[number]) => {
    for (const k of productKeysFor(s)) {
      const p = products.find((x) => x.storeIdentifier === k && x.appId === s.appId) ?? products.find((x) => x.storeIdentifier === k);
      if (p?.duration) return p.duration;
    }
    return null;
  };
  const paid = await withoutFamily(db, projectId, sandbox, txns);
  let trials = 0, active = 0, mrr = 0;
  for (const s of subs) {
    if (s.refundedAt || s.store === "promotional" || s.ownershipType === "FAMILY_SHARED") continue;
    const end = accessEndsAt(subRowToDomain(s));
    if (end !== null && end <= now) continue;
    if (s.periodType === "trial") { trials++; continue; }
    active++;
    const usd = s.priceUsd ?? (s.priceCurrency === "USD" ? s.priceAmount : null) ?? 0;
    // Without a catalog duration, fall back to the length of the current period.
    const factor = monthlyFactor(durationOf(s)) ?? (s.expiresDate ? 30 * DAY / Math.max(DAY, s.expiresDate.getTime() - s.purchaseDate.getTime()) : 0);
    mrr += usd * factor;
  }
  return {
    active_trials: trials, active_subscriptions: active, mrr: round2(mrr),
    revenue: round2(paid.reduce((a, t) => a + t.usd, 0)),
    new_customers: custs.filter((c) => c.firstSeen >= since && c.firstSeen <= now).length,
    active_users: custs.filter((c) => c.lastSeen >= since && c.lastSeen <= now).length,
  };
}

/** The six Overview cards, in RevenueCat's order (also summed across projects by account-overview.ts). */
export const METRICS: { id: keyof OverviewValues; name: string; description: string; unit: string; period: "P0D" | "P28D" }[] = [
  { id: "active_trials", name: "Active Trials", description: "In total", unit: "#", period: "P0D" },
  { id: "active_subscriptions", name: "Active Subscriptions", description: "In total", unit: "#", period: "P0D" },
  { id: "mrr", name: "MRR", description: "Monthly Recurring Revenue", unit: "$", period: "P28D" },
  { id: "revenue", name: "Revenue", description: "Last 28 days", unit: "$", period: "P28D" },
  { id: "new_customers", name: "New Customers", description: "Last 28 days", unit: "#", period: "P28D" },
  { id: "active_users", name: "Active Customers", description: "Last 28 days", unit: "#", period: "P28D" },
];

export function metricsRoutes(r: V2Router, deps: Deps) {
  r.get("/v2/projects/:project_id/metrics/overview", scope("charts_metrics:overview:read"), async (c) => {
    const currency = c.req.query("currency") ?? "USD";
    // We only hold USD values (no FX table yet), so other currencies are refused rather than mislabelled.
    if (currency !== "USD") throw paramError("Only USD is supported for now.", "currency");
    // RevenueDot extension: ?environment=sandbox shows Test Store and sandbox purchases.
    const env = c.req.query("environment") ?? "production";
    if (env !== "production" && env !== "sandbox") throw paramError("environment must be production or sandbox.", "environment");
    const now = deps.now();
    const v = await overviewValues(deps.db, c.get("projectId"), now, env);
    return c.json({
      object: "overview_metrics",
      currency: "USD",
      metrics: METRICS.map((m) => ({ object: "overview_metric", ...m, value: v[m.id], last_updated_at: now.getTime(), last_updated_at_iso8601: now.toISOString() })),
    });
  });

  // Revenue over an inclusive date range, from the same transaction ledger as the overview (production only, USD).
  r.get("/v2/projects/:project_id/metrics/revenue", scope("charts_metrics:overview:read"), async (c) => {
    const date = (name: string) => {
      const v = c.req.query(name);
      if (!v) throw paramError(`${name} is required (a date such as 2026-01-31).`, name);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) throw paramError(`${name} must be a date such as 2026-01-31.`, name);
      return v;
    };
    const start = date("start_date"), end = date("end_date");
    if (end < start) throw paramError("end_date must not be before start_date.", "end_date");
    const currency = c.req.query("currency") ?? "USD";
    if (currency !== "USD") throw paramError("Only USD is supported for now.", "currency");
    const type = c.req.query("revenue_type") ?? "revenue";
    if (!["revenue", "revenue_net_of_taxes", "proceeds"].includes(type)) throw paramError("revenue_type must be revenue, revenue_net_of_taxes or proceeds.", "revenue_type");
    const T = schema.transactions;
    const rows = await withoutFamily(deps.db, c.get("projectId"), false, await deps.db.select({ id: T.id, store: T.store, usd: T.revenueUsd, appId: T.appId, at: T.purchasedAt, kind: T.kind, country: T.countryCode, taxAmount: T.taxAmount, priceAmount: T.priceAmount,
      customerId: T.customerId, productIdentifier: T.productIdentifier, purchasedAt: T.purchasedAt, storeTransactionId: T.storeTransactionId }).from(T).where(and(
      eq(T.projectId, c.get("projectId")), eq(T.isSandbox, false),
      gte(T.purchasedAt, new Date(`${start}T00:00:00Z`)), lte(T.purchasedAt, new Date(`${end}T23:59:59.999Z`)))));
    // Net of taxes takes out the tax inside each price (the store's figure, else the country estimate, core tax.ts);
    // proceeds then take the store commission from what is left, as the Revenue chart does.
    let total = 0;
    const cm = type === "proceeds" ? await commissionModel(deps.db, c.get("projectId")) : null;
    for (const x of rows) {
      const tax = type === "revenue" ? 0 : taxShare({ store: x.store, country: x.country, taxAmount: x.taxAmount, priceAmount: x.priceAmount });
      total += x.usd * revenueFactor(type, tax, cm ? cm.rate({ ...x, isSandbox: false }) : 0);
    }
    return c.json({ object: "revenue_metric", start_date: start, end_date: end, currency: "USD", value: round2(total), revenue_type: type });
  });
}
