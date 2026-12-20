// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: the same purchase recorded by two requests at once (a web checkout's success page and Stripe's webhook, or
// two receipt posts). Both read "no subscription yet" before either inserts; the second insert used to fail with a
// duplicate key on subscriptions_store_key (a 500 to Stripe). Found by CI's test-postgres run of web-safety.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { getOrCreateCustomer } from "../src/repo/customers.js";
import { applyPurchases } from "../src/services/purchases.js";
import type { VerifiedPurchase } from "../src/stores/types.js";
import type { DB } from "@revenuedot/db";
import type { PgTable } from "drizzle-orm/pg-core";

const DAY = 86_400_000;
const NOW = Date.parse("2026-09-01T12:00:00Z");
let h: Harness;
beforeEach(async () => { h = await harness(); h.setNow(new Date(NOW)); });
afterEach(async () => { await h.close(); });

/**
 * `db` whose first `method` on `table` waits, once built and awaited, until `release()`: the request is paused at that
 * write while another one runs. `reached` resolves when it gets there.
 */
function pausedAt(db: DB, method: "insert" | "update", table: PgTable) {
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const at = new Promise<void>((r) => { reached = r; });
  let used = false;
  const wrap = (b: object): unknown => new Proxy(b, {
    get(t, k) {
      const v = Reflect.get(t, k);
      if (k === "then") return (ok: (x: unknown) => unknown, ko: (e: unknown) => unknown) => { reached(); return gate.then(() => (v as Function).call(t, ok, ko)); };
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => { const r = (v as Function).apply(t, a); return r && typeof r === "object" ? wrap(r) : r; };
    },
  });
  const paused = new Proxy(db, {
    get(target, k) {
      const v = Reflect.get(target, k);
      if (k === method) return (t: PgTable) => {
        const b = (v as (t: PgTable) => object).call(target, t);
        if (t !== table || used) return b;
        used = true;
        return wrap(b);
      };
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db: paused as DB, reached: at, release };
}

describe("one purchase applied by several requests at once", () => {
  it("records one subscription, one INITIAL_PURCHASE and one transaction, with no error", async () => {
    const user = "racer";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const purchase = {
      kind: "subscription", store: "stripe", storeKey: "sub_race", productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "in_race", originalTransactionId: "sub_race",
      unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" },
    } as unknown as VerifiedPurchase;
    const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => applyPurchases(h.db, customer, [purchase], ctx)));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_race")));
    expect(subs).toHaveLength(1);
    const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
    expect(events).toHaveLength(1);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_race")));
    expect(txns).toHaveLength(1);
  });

  it("a one-time purchase: one non-subscription row, one NON_RENEWING_PURCHASE and one transaction, with no error", async () => {
    // Stripe's checkout.session.completed webhook and the app's cs_ receipt for a lifetime purchase, at the same moment.
    const user = "racer_once";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const purchase = {
      kind: "non_subscription", store: "stripe", productIdentifier: "pro_lifetime", storeTransactionId: "pi_race", isSandbox: true,
      isConsumable: false, purchaseDate: new Date(NOW), price: { amount: 49, currency: "USD" },
    } as unknown as VerifiedPurchase;
    const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => applyPurchases(h.db, customer, [purchase], ctx)));
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
    const rows = await h.db.select().from(schema.nonSubscriptions).where(and(eq(schema.nonSubscriptions.projectId, "proj1"), eq(schema.nonSubscriptions.storeTransactionId, "pi_race")));
    expect(rows).toHaveLength(1);
    const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "NON_RENEWING_PURCHASE")));
    expect(events).toHaveLength(1);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "pi_race")));
    expect(txns).toHaveLength(1);
  });

  // Production reads through Cloudflare Hyperdrive, which caches SELECTs: a request can keep reading "no row" for a
  // key another request has just stored. The second write must then get the stored row from the write itself, once.
  describe("while reads of the purchase tables come from a stale cache", () => {
    const subscription = (key: string) => ({
      kind: "subscription", store: "stripe", storeKey: key, productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: `in_${key}`, originalTransactionId: key,
      unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" },
    }) as unknown as VerifiedPurchase;
    const oneTime = (id: string) => ({
      kind: "non_subscription", store: "stripe", productIdentifier: "pro_lifetime", storeTransactionId: id, isSandbox: true,
      isConsumable: false, purchaseDate: new Date(NOW), price: { amount: 49, currency: "USD" },
    }) as unknown as VerifiedPurchase;

    /** `db` whose SELECTs from `table` always find nothing (Hyperdrive's cached empty result), counting INSERTs into it. */
    function staleReads(db: DB, table: PgTable, maxInserts = 6) {
      const counts = { inserts: 0 };
      const empty: unknown = new Proxy(() => {}, {
        get: (_t, k) => (k === "then" ? (ok: (v: unknown[]) => unknown) => Promise.resolve([]).then(ok) : () => empty),
      });
      const stale = new Proxy(db, {
        get(target, k) {
          if (k === "select") return (...a: unknown[]) => {
            const builder = (target.select as (...x: unknown[]) => { from: (t: unknown) => unknown })(...a);
            return new Proxy(builder, { get: (b, m) => (m === "from" ? (t: unknown) => (t === table ? empty : b.from(t)) : Reflect.get(b, m)) });
          };
          if (k === "insert") return (t: PgTable) => {
            // A retry loop on the cached read would spin until the request times out; stop it here so the test fails instead.
            if (t === table && ++counts.inserts > maxInserts) throw new Error(`more than ${maxInserts} inserts into one purchase table: an unbounded retry`);
            return target.insert(t);
          };
          const v = Reflect.get(target, k);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { db: stale as DB, counts };
    }

    it("a subscription the webhook stored: the receipt applies over it with one insert attempt, no error and no second INITIAL_PURCHASE", async () => {
      const user = "stale_sub";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      await applyPurchases(h.db, customer, [subscription("sub_stale")], ctx); // Stripe's webhook, first
      const stale = staleReads(h.db, schema.subscriptions);
      const owner = await applyPurchases(stale.db, customer, [subscription("sub_stale")], { ...ctx, fromDevice: true }); // the app's receipt
      expect(stale.counts.inserts).toBe(1);
      expect(owner.id).toBe(customer.id);
      const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_stale")));
      expect(subs).toHaveLength(1);
      expect(subs[0]!.customerId).toBe(customer.id);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
      expect(events).toHaveLength(1);
      const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_sub_stale")));
      expect(txns).toHaveLength(1);
    });

    it("four requests for one new subscription at once: one row, one INITIAL_PURCHASE, one insert attempt each", async () => {
      const user = "stale_sub_race";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      const runs = Array.from({ length: 4 }, () => staleReads(h.db, schema.subscriptions));
      const results = await Promise.allSettled(runs.map((r) => applyPurchases(r.db, customer, [subscription("sub_stale_race")], ctx)));
      expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
      for (const r of runs) expect(r.counts.inserts).toBe(1);
      const subs = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, "sub_stale_race")));
      expect(subs).toHaveLength(1);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
      expect(events).toHaveLength(1);
      const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_sub_stale_race")));
      expect(txns).toHaveLength(1);
    });

    it("a one-time purchase the webhook stored: one insert attempt, no error and no second NON_RENEWING_PURCHASE", async () => {
      const user = "stale_once";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      const ctx = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
      await applyPurchases(h.db, customer, [oneTime("pi_stale")], ctx);
      const stale = staleReads(h.db, schema.nonSubscriptions);
      const owner = await applyPurchases(stale.db, customer, [oneTime("pi_stale")], { ...ctx, fromDevice: true });
      expect(stale.counts.inserts).toBe(1);
      expect(owner.id).toBe(customer.id);
      const rows = await h.db.select().from(schema.nonSubscriptions).where(and(eq(schema.nonSubscriptions.projectId, "proj1"), eq(schema.nonSubscriptions.storeTransactionId, "pi_stale")));
      expect(rows).toHaveLength(1);
      const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "NON_RENEWING_PURCHASE")));
      expect(events).toHaveLength(1);
    });
  });
});

// A Stripe period can be read twice at once: one request while its invoice is still open (a placeholder price of 0) and
// one after it was paid (two webhooks, or Stripe's webhook and the app's POST /v1/receipts). Whatever the order, the
// sale is worth what was paid, recorded once, announced once.
describe("a placeholder price of 0 and the paid amount for one period, at once", () => {
  const SUB = "sub_zero";
  const period = (amount: number, o: { tx?: string; start?: number; tax?: number } = {}) => ({
    kind: "subscription", store: "stripe", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(o.start ?? NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date((o.start ?? NOW) + 30 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: o.tx ?? "in_zero", originalTransactionId: SUB,
    unsubscribeDetectedAt: null, price: { amount, currency: "USD", ...(o.tax === undefined ? {} : { tax: o.tax }) },
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string, fromDevice = false) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice });

  beforeEach(async () => {
    await h.db.insert(schema.webhooks).values({ id: "wh_zero", projectId: "proj1", name: "Backend", url: "https://hooks.example.com/rd", signingSecret: "whsec_zero" });
  });

  async function expectPaid(user: string) {
    const [sub] = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, SUB)));
    expect([sub!.priceAmount, sub!.priceUsd]).toEqual([9.99, 9.99]);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.kind, t.revenueUsd, t.priceAmount])).toEqual([["purchase", 9.99, 9.99]]);
    const events = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
    expect(events).toHaveLength(1);
    const deliveries = await h.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.eventId, events[0]!.id));
    expect(deliveries).toHaveLength(1);
    expect(await h.db.select().from(schema.webhookDeliveries)).toHaveLength(1);
    // What the dashboard reads: the customer's total revenue and the Revenue chart.
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, sub!.customerId));
    const { customerSummary } = await import("../src/services/customer-summary.js");
    expect((await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd).toBe(9.99);
    const res = await h.fetch("/v2/projects/proj1/charts/revenue?resolution=day&start_date=2026-09-01&end_date=2026-09-01&aggregate=total&environment=sandbox", { key: h.ids.secretKey });
    expect(res.status).toBe(200);
    expect((await res.json() as { summary: { total: { Revenue: number } } }).summary.total.Revenue).toBeCloseTo(9.99, 2);
    return events[0]!;
  }

  it("the placeholder stores the period, the paid request runs before the placeholder announces the sale", async () => {
    const user = "zero_a";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "update", schema.customers); // right after the period is written
    const first = applyPurchases(open.db, customer, [period(0)], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true));
    open.release();
    await first;
    const event = await expectPaid(user);
    expect((event.payload as { event: { price: number } }).event.price).toBe(9.99);
  });

  it("the paid request runs after the placeholder announced the sale but before it recorded the transaction", async () => {
    const user = "zero_b";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.transactions);
    const first = applyPurchases(open.db, customer, [period(0)], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true));
    open.release();
    await first;
    await expectPaid(user);
  });

  it("the paid amount is stored first: a placeholder arriving later, or one that read the period before it was paid, keeps it", async () => {
    const user = "zero_c";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true));
    await applyPurchases(h.db, customer, [period(0)], ctx(user));
    // A placeholder that read the paid period before it existed (Hyperdrive's cached empty read) gets it from its insert.
    await applyPurchases(new Proxy(h.db, { get: (t, k) => (k === "select" ? (...a: unknown[]) => {
      const b = (h.db.select as (...x: unknown[]) => { from: (t: unknown) => unknown })(...a);
      return new Proxy(b, { get: (x, m) => (m === "from" ? (tbl: unknown) => (tbl === schema.subscriptions ? { where: () => ({ limit: async () => [] }) } : x.from(tbl)) : Reflect.get(x, m)) });
    } : Reflect.get(t, k)) }) as DB, customer, [period(0)], ctx(user));
    await expectPaid(user);
  });

  it("a placeholder that read the stored placeholder before the paid request corrected it does not write 0 over the paid amount", async () => {
    const user = "zero_d";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period(0)], ctx(user)); // invoice.created: the period at 0
    const late = pausedAt(h.db, "update", schema.subscriptions); // a second open-invoice webhook, paused at its write
    const second = applyPurchases(late.db, customer, [period(0)], ctx(user));
    await late.reached;
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true)); // invoice.paid
    late.release();
    await second;
    await expectPaid(user);
  });

  it("a renewal: both requests read the previous period, the placeholder finishes first, the paid amount and its tax win", async () => {
    const user = "zero_e";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - 30 * DAY));
    await applyPurchases(h.db, customer, [period(9.99, { tx: "in_old", start: NOW - 30 * DAY })], ctx(user)); // the previous period
    const paid = pausedAt(h.db, "update", schema.subscriptions); // invoice.paid has read in_old and waits at its write
    const second = applyPurchases(paid.db, customer, [period(9.99, { tax: 0.83 })], ctx(user, true));
    await paid.reached;
    await applyPurchases(h.db, customer, [period(0)], ctx(user)); // invoice.created, read in_old too, runs to the end
    paid.release();
    await second;
    const [sub] = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, SUB)));
    expect([sub!.storeTransactionId, sub!.priceAmount, sub!.priceUsd]).toEqual(["in_zero", 9.99, 9.99]);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.kind, t.revenueUsd, t.priceAmount, t.taxAmount, t.taxSource])).toEqual([["renewal", 9.99, 9.99, 0.83, "store"]]);
    const { customerSummary } = await import("../src/services/customer-summary.js");
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, sub!.customerId));
    expect((await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd).toBe(19.98);
  });

  it("a placeholder that records the sale after the paid amount is stored keeps Stripe's tax for it (#202 case 4)", async () => {
    const user = "zero_f";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.transactions);
    const first = applyPurchases(open.db, customer, [{ ...period(0, { tax: 0 }) } as VerifiedPurchase], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99, { tax: 0.83 })], ctx(user, true));
    open.release();
    await first;
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.revenueUsd, t.priceAmount, t.taxAmount, t.taxSource])).toEqual([[9.99, 9.99, 0.83, "store"]]);
    const [sub] = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, SUB)));
    expect([sub!.priceAmount, sub!.priceTax]).toEqual([9.99, 0.83]);
    const event = await expectPaid(user);
    const e = (event.payload as { event: { price: number; tax_percentage: number } }).event;
    expect(e.price).toBe(9.99);
    expect(e.tax_percentage).toBeCloseTo(0.83 / 9.99, 4);
    // Net of taxes uses Stripe's 0.83, not a country estimate.
    const { taxShare } = await import("@revenuedot/core");
    const t = txns[0]!;
    expect(t.revenueUsd * (1 - taxShare({ store: t.store, country: t.countryCode, taxAmount: t.taxAmount, priceAmount: t.priceAmount }))).toBeCloseTo(9.16, 2);
  });

  it("a later read of the same period that states no tax keeps Stripe's tax for the sale the placeholder records afterwards", async () => {
    const user = "zero_i";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.transactions);
    const first = applyPurchases(open.db, customer, [period(0)], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99, { tax: 0.83 })], ctx(user, true));
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user)); // e.g. customer.subscription.updated, price from the stored row
    open.release();
    await first;
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.revenueUsd, t.taxAmount, t.taxSource])).toEqual([[9.99, 0.83, "store"]]);
  });

  it("the paid amount corrects a $0 sale whose placeholder reported a tax of 0: no tax of 0 stays on it", async () => {
    const user = "zero_j";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period(0, { tax: 0 })], ctx(user));
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true));
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.revenueUsd, t.taxAmount, t.taxSource])).toEqual([[9.99, null, null]]);
  });

  // #202 case 3: the paid write lands after the placeholder's last look at the sale but before its event is stored.
  it("the paid request runs after the placeholder settled its sale at 0 but before it stored the event: the event says what was paid", async () => {
    const user = "zero_g";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.events);
    const first = applyPurchases(open.db, customer, [period(0)], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99, { tax: 0.83 })], ctx(user, true));
    open.release();
    await first;
    const event = await expectPaid(user);
    expect((event.payload as { event: { price: number; price_in_purchased_currency: number } }).event).toMatchObject({ price: 9.99, price_in_purchased_currency: 9.99 });
  });

  it("the paid request runs after the placeholder stored its event at 0: the stored event (what the webhook sends) is repriced", async () => {
    const user = "zero_h";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.webhookDeliveries);
    const first = applyPurchases(open.db, customer, [period(0)], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, true));
    open.release();
    await first;
    const event = await expectPaid(user);
    expect((event.payload as { event: { price: number } }).event.price).toBe(9.99);
  });
});

// #202 case 1: two requests for one renewal both read the previous period. One RENEWAL, one webhook delivery per endpoint.
describe("one sale recorded by several requests that all read the previous period", () => {
  const SUB = "sub_dup";
  const period = (tx: string, start: number, amount = 9.99) => ({
    kind: "subscription", store: "stripe", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(start), originalPurchaseDate: new Date(NOW - 30 * DAY), expiresDate: new Date(start + 30 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: tx, originalTransactionId: SUB,
    unsubscribeDetectedAt: null, price: { amount, currency: "USD" },
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string, fromDevice = false) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice });

  beforeEach(async () => {
    await h.db.insert(schema.webhooks).values([
      { id: "wh_a", projectId: "proj1", name: "Backend", url: "https://hooks.example.com/a", signingSecret: "whsec_a" },
      { id: "wh_b", projectId: "proj1", name: "Analytics", url: "https://hooks.example.com/b", signingSecret: "whsec_b" },
    ]);
  });

  it("a renewal read by three requests at once: one RENEWAL, one delivery per webhook, one sale", async () => {
    const user = "dup_renewal";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - 30 * DAY));
    await applyPurchases(h.db, customer, [period("in_prev", NOW - 30 * DAY)], { ...ctx(user), now: new Date(NOW - 30 * DAY) });
    // Every request reads the previous period (a stale read): each pauses at its write until all have read.
    const runs = Array.from({ length: 3 }, () => pausedAt(h.db, "update", schema.subscriptions));
    const all = runs.map((r, i) => applyPurchases(r.db, customer, [period("in_next", NOW)], ctx(user, i === 0)));
    await Promise.all(runs.map((r) => r.reached));
    for (const r of runs) r.release();
    const results = await Promise.allSettled(all);
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const renewals = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "RENEWAL")));
    expect(renewals).toHaveLength(1);
    expect(renewals[0]!.dedupKey).toBe("RENEWAL:STRIPE:in_next");
    const deliveries = await h.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.eventId, renewals[0]!.id));
    expect(deliveries.map((d) => d.webhookId).sort()).toEqual(["wh_a", "wh_b"]);
    // INITIAL_PURCHASE + RENEWAL, each to both webhooks.
    expect(await h.db.select().from(schema.webhookDeliveries)).toHaveLength(4);
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_next")));
    expect(txns.map((t) => [t.kind, t.revenueUsd])).toEqual([["renewal", 9.99]]);
    const { customerSummary } = await import("../src/services/customer-summary.js");
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, customer.id));
    expect((await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd).toBe(19.98);
  });

  it("a new subscription announced by two requests that both read no row: one INITIAL_PURCHASE, one delivery per webhook", async () => {
    const user = "dup_initial";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    // Both requests insert-or-return the row; the second pass of each starts from it and may still derive INITIAL_PURCHASE
    // from a row whose stored period is the one being applied. Run them with the events insert paused to overlap the work.
    const runs = Array.from({ length: 2 }, () => pausedAt(h.db, "insert", schema.events));
    const all = runs.map((r) => applyPurchases(r.db, customer, [period("in_first", NOW)], ctx(user)));
    await Promise.race([Promise.all(runs.map((r) => r.reached)), new Promise((r) => setTimeout(r, 2000))]);
    for (const r of runs) r.release();
    await Promise.all(all);
    const initial = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
    expect(initial).toHaveLength(1);
    expect(await h.db.select().from(schema.webhookDeliveries)).toHaveLength(2);
  });

  it("a recorded event's key blocks a second event for the same sale written directly (the database enforces it)", async () => {
    const user = "dup_db";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period("in_db", NOW)], ctx(user));
    const [e] = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "INITIAL_PURCHASE")));
    await expect(h.db.insert(schema.events).values({ ...e!, id: "EVT_COPY" })).rejects.toThrow();
  });
});

// #202 case 2: a late request for an older period never replaces the newer stored period.
describe("a late request for an older period", () => {
  const SUB = "sub_late";
  const period = (tx: string, start: number, amount: number) => ({
    kind: "subscription", store: "stripe", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(start), originalPurchaseDate: new Date(NOW - 30 * DAY), expiresDate: new Date(start + 30 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: tx, originalTransactionId: SUB,
    unsubscribeDetectedAt: null, price: { amount, currency: "USD", tax: amount / 10 },
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false });

  async function expectNewer(user: string, customerId: string) {
    const [sub] = await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, SUB)));
    expect([sub!.storeTransactionId, sub!.purchaseDate.getTime(), sub!.expiresDate!.getTime(), sub!.priceAmount, sub!.priceUsd, sub!.priceTax])
      .toEqual(["in_new", NOW, NOW + 30 * DAY, 12.99, 12.99, 1.299]);
    const types = (await h.db.select().from(schema.events).where(eq(schema.events.projectId, "proj1"))).map((e) => e.type).sort();
    expect(types).toEqual(["INITIAL_PURCHASE", "RENEWAL"]);
    const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
    expect(txns.map((t) => [t.storeTransactionId, t.kind, t.revenueUsd]).sort()).toEqual([["in_new", "renewal", 12.99], ["in_old", "purchase", 9.99]]);
    const { customerSummary } = await import("../src/services/customer-summary.js");
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    expect((await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd).toBe(22.98);
  }

  it("arriving after the newer period is stored: the stored period stays the newer one", async () => {
    const user = "late_after";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - 30 * DAY));
    await applyPurchases(h.db, customer, [period("in_old", NOW - 30 * DAY, 9.99)], { ...ctx(user), now: new Date(NOW - 30 * DAY) });
    await applyPurchases(h.db, customer, [period("in_new", NOW, 12.99)], ctx(user));
    await applyPurchases(h.db, customer, [period("in_old", NOW - 30 * DAY, 9.99)], ctx(user)); // a late retry of the old webhook
    await expectNewer(user, customer.id);
  });

  it("built from a read of the older period, writing after the newer one: no rollback, no second RENEWAL", async () => {
    const user = "late_race";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - 30 * DAY));
    await applyPurchases(h.db, customer, [period("in_old", NOW - 30 * DAY, 9.99)], { ...ctx(user), now: new Date(NOW - 30 * DAY) });
    const late = pausedAt(h.db, "update", schema.subscriptions); // the old period's request, which read the old row too
    const first = applyPurchases(late.db, customer, [period("in_old", NOW - 30 * DAY, 9.99)], ctx(user));
    await late.reached;
    await applyPurchases(h.db, customer, [period("in_new", NOW, 12.99)], ctx(user));
    late.release();
    await first;
    await expectNewer(user, customer.id);
  });
});

// #202 case 5: a refund notification that carries $0 or no amount still reverses what the sale was recorded at.
describe("a refund that carries no amount", () => {
  const ctx = (user: string) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false });
  const sub = (o: { refundedAt?: Date; price?: unknown; tax?: number }) => ({
    kind: "subscription", store: "app_store", storeKey: "1000_ref", productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(NOW - DAY), originalPurchaseDate: new Date(NOW - DAY), expiresDate: new Date(o.refundedAt ? NOW : NOW + 29 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "1000_ref_tx", originalTransactionId: "1000_ref",
    unsubscribeDetectedAt: null, refundedAt: o.refundedAt ?? null, price: o.price === undefined ? { amount: 9.99, currency: "USD", tax: 0.5 } : o.price,
  }) as unknown as VerifiedPurchase;
  const once = (o: { refundedAt?: Date; price?: unknown }) => ({
    kind: "non_subscription", store: "play_store", productIdentifier: "coins", storeTransactionId: "GPA.ref", isSandbox: true,
    isConsumable: true, purchaseDate: new Date(NOW - DAY), refundedAt: o.refundedAt ?? null, price: o.price === undefined ? { amount: 4.99, currency: "USD" } : o.price,
  }) as unknown as VerifiedPurchase;

  async function revenueOf(user: string, customerId: string) {
    const { customerSummary } = await import("../src/services/customer-summary.js");
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    return (await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd;
  }
  async function chartRevenue() {
    const res = await h.fetch("/v2/projects/proj1/charts/revenue?resolution=day&start_date=2026-08-31&end_date=2026-09-01&aggregate=total&environment=sandbox", { key: h.ids.secretKey });
    expect(res.status).toBe(200);
    return (await res.json() as { summary: { total: { Revenue: number } } }).summary.total.Revenue;
  }

  for (const [label, price] of [["$0", { amount: 0, currency: "USD" }], ["no amount", null]] as const) {
    it(`a subscription refunded with ${label}: the refund reverses $9.99 and its tax, the CANCELLATION says -9.99`, async () => {
      const user = `ref_sub_${label === "$0" ? "zero" : "none"}`;
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
      await applyPurchases(h.db, customer, [sub({})], ctx(user));
      await applyPurchases(h.db, customer, [sub({ refundedAt: new Date(NOW), price })], ctx(user));
      const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
      expect(txns.map((t) => [t.kind, t.revenueUsd, t.priceAmount, t.taxAmount]).sort()).toEqual([["purchase", 9.99, 9.99, 0.5], ["refund", -9.99, 9.99, 0.5]]);
      const [cancel] = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "CANCELLATION")));
      expect((cancel!.payload as { event: { price: number } }).event.price).toBe(-9.99);
      expect(await revenueOf(user, customer.id)).toBe(0);
      expect(await chartRevenue()).toBeCloseTo(0, 2);
    });

    it(`a one-time purchase refunded with ${label}: the refund reverses $4.99`, async () => {
      const user = `ref_once_${label === "$0" ? "zero" : "none"}`;
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
      await applyPurchases(h.db, customer, [once({})], ctx(user));
      await applyPurchases(h.db, customer, [once({ refundedAt: new Date(NOW), price })], ctx(user));
      const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
      expect(txns.map((t) => [t.kind, t.revenueUsd, t.priceAmount]).sort()).toEqual([["one_time", 4.99, 4.99], ["refund", -4.99, 4.99]]);
      expect(await revenueOf(user, customer.id)).toBe(0);
      expect(await chartRevenue()).toBeCloseTo(0, 2);
    });
  }

  it("two requests record one $0 refund at once: one refund row, and one CANCELLATION that says -9.99", async () => {
    const user = "ref_race";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub({})], ctx(user));
    const runs = Array.from({ length: 2 }, () => pausedAt(h.db, "insert", schema.transactions));
    const all = runs.map((r) => applyPurchases(r.db, customer, [sub({ refundedAt: new Date(NOW), price: { amount: 0, currency: "USD" } })], ctx(user)));
    await Promise.all(runs.map((r) => r.reached));
    for (const r of runs) r.release();
    await Promise.all(all);
    const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
    expect(txns.map((t) => [t.kind, t.revenueUsd]).sort()).toEqual([["purchase", 9.99], ["refund", -9.99]]);
    const cancels = await h.db.select().from(schema.events).where(and(eq(schema.events.projectId, "proj1"), eq(schema.events.type, "CANCELLATION")));
    expect(cancels.map((c) => (c.payload as { event: { price: number } }).event.price)).toEqual([-9.99]);
    expect(await revenueOf(user, customer.id)).toBe(0);
  });

  it("a refund of an older period (the chain has renewed since) still reverses that period's sale, once", async () => {
    const user = "ref_older";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub({})], ctx(user));
    const renewal = { ...(sub({}) as object), storeTransactionId: "1000_ref_tx2", purchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY), price: { amount: 12.99, currency: "USD" } } as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [renewal], ctx(user));
    // Roku-style: the refund names the older renewal itself, with no amount.
    for (let i = 0; i < 2; i++) await applyPurchases(h.db, customer, [sub({ refundedAt: new Date(NOW), price: null })], ctx(user));
    const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
    expect(txns.map((t) => [t.storeTransactionId, t.kind, t.revenueUsd]).sort()).toEqual([["1000_ref_tx", "purchase", 9.99], ["1000_ref_tx", "refund", -9.99], ["1000_ref_tx2", "renewal", 12.99]]);
    const [row] = await h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.projectId, "proj1"));
    expect([row!.storeTransactionId, row!.refundedAt]).toEqual(["1000_ref_tx2", null]);
    expect(await revenueOf(user, customer.id)).toBe(12.99);
  });

  it("a refund of a trial stays at 0", async () => {
    const user = "ref_trial";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    const trial = (refundedAt?: Date) => ({ ...(sub({ refundedAt, price: { amount: 0, currency: "USD" } }) as object), periodType: "trial" }) as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [trial()], ctx(user));
    await applyPurchases(h.db, customer, [trial(new Date(NOW))], ctx(user));
    const txns = await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1"));
    expect(txns.map((t) => [t.kind, t.revenueUsd]).sort()).toEqual([["refund", 0], ["trial", 0]]);
  });
});

// Edge cases left after #203. Every lifecycle event of one real-world change goes out once, decided by the insert of its
// event (events.dedup_key from the state's flip count), never by a read.
describe("a lifecycle change applied by several requests that all read the state before it", () => {
  const SUB = "1000_life";
  type State = Partial<{ unsubscribeDetectedAt: Date | null; billingIssuesDetectedAt: Date | null; refundedAt: Date | null; autoResumeDate: Date | null; autoRenewProductId: string | null; priceIncreaseStatus: "pending" | "accepted" | null; expiresDate: Date | null; storeTransactionId: string; purchaseDate: Date; cancelReason: "BILLING_ERROR" | null }>;
  const sub = (o: State = {}) => ({
    kind: "subscription", store: "app_store", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(NOW - DAY), originalPurchaseDate: new Date(NOW - DAY), expiresDate: new Date(NOW + 29 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "1000_life_tx", originalTransactionId: SUB,
    unsubscribeDetectedAt: null, billingIssuesDetectedAt: null, refundedAt: null, autoResumeDate: null, autoRenewProductId: "pro_monthly",
    priceIncreaseStatus: null, price: { amount: 9.99, currency: "USD" }, ...o,
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string, fromDevice = false) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice });

  beforeEach(async () => {
    await h.db.insert(schema.webhooks).values([
      { id: "wh_a", projectId: "proj1", name: "Backend", url: "https://hooks.example.com/a", signingSecret: "whsec_a" },
      { id: "wh_b", projectId: "proj1", name: "Analytics", url: "https://hooks.example.com/b", signingSecret: "whsec_b" },
    ]);
  });

  /** Applies `next` with `n` requests that all read the stored state first (each paused at its write until all have read). */
  async function race(customer: Awaited<ReturnType<typeof getOrCreateCustomer>>["customer"], user: string, next: VerifiedPurchase, n = 3) {
    const runs = Array.from({ length: n }, () => pausedAt(h.db, "update", schema.subscriptions));
    const all = runs.map((r, i) => applyPurchases(r.db, customer, [next], ctx(user, i === 0)));
    await Promise.all(runs.map((r) => r.reached));
    for (const r of runs) r.release();
    const results = await Promise.allSettled(all);
    expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
  }
  const eventsOf = async () => (await h.db.select().from(schema.events).where(eq(schema.events.projectId, "proj1")))
    .sort((a, b) => a.eventTimestampMs - b.eventTimestampMs || a.createdAt.getTime() - b.createdAt.getTime());
  const label = (e: typeof schema.events.$inferSelect) => {
    const ev = (e.payload as { event: { cancel_reason?: string } }).event;
    return e.type === "CANCELLATION" && ev.cancel_reason === "CUSTOMER_SUPPORT" ? "REFUND" : e.type;
  };
  async function expectOneDeliveryPerWebhookPerEvent() {
    const evs = await eventsOf();
    const deliveries = await h.db.select().from(schema.webhookDeliveries);
    expect(deliveries).toHaveLength(evs.length * 2);
    for (const e of evs) expect(deliveries.filter((d) => d.eventId === e.id).map((d) => d.webhookId).sort()).toEqual(["wh_a", "wh_b"]);
  }

  const cases: { name: string; from?: State; to: State; type: string }[] = [
    { name: "auto-renew turned off", to: { unsubscribeDetectedAt: new Date(NOW) }, type: "CANCELLATION" },
    { name: "auto-renew turned back on", from: { unsubscribeDetectedAt: new Date(NOW - DAY) }, to: {}, type: "UNCANCELLATION" },
    { name: "a billing issue", to: { billingIssuesDetectedAt: new Date(NOW) }, type: "BILLING_ISSUE" },
    { name: "a refund", to: { refundedAt: new Date(NOW), expiresDate: new Date(NOW) }, type: "REFUND" },
    { name: "a refund reversed", from: { refundedAt: new Date(NOW - DAY / 2), expiresDate: new Date(NOW - DAY / 2) }, to: {}, type: "REFUND_REVERSED" },
    { name: "the chain expiring", from: { unsubscribeDetectedAt: new Date(NOW - DAY) }, to: { unsubscribeDetectedAt: new Date(NOW - DAY), expiresDate: new Date(NOW - 60_000) }, type: "EXPIRATION" },
    { name: "a scheduled downgrade", to: { autoRenewProductId: "pro_annual" }, type: "PRODUCT_CHANGE" },
    { name: "a pause", to: { autoResumeDate: new Date(NOW + 10 * DAY) }, type: "SUBSCRIPTION_PAUSED" },
    { name: "a price increase", to: { priceIncreaseStatus: "pending" }, type: "PRICE_INCREASE_CONSENT_REQUIRED" },
    { name: "an extension", to: { expiresDate: new Date(NOW + 40 * DAY) }, type: "SUBSCRIPTION_EXTENDED" },
  ];
  for (const c of cases) {
    it(`${c.name}, read by three requests at once: one ${c.type}, one delivery per webhook`, async () => {
      const user = `life_${c.type.toLowerCase()}`;
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
      await applyPurchases(h.db, customer, [sub(c.from)], ctx(user));
      const before = (await eventsOf()).length;
      await race(customer, user, sub(c.to));
      const added = (await eventsOf()).slice(before).map(label);
      expect(added).toEqual([c.type]);
      await expectOneDeliveryPerWebhookPerEvent();
      // The expiry sweep finds the chain already announced.
      if (c.type === "EXPIRATION") {
        const { recordDueExpirations } = await import("../src/services/tick.js");
        expect(await recordDueExpirations(h.db, new Date(NOW + DAY))).toBe(0);
      }
    });
  }

  it("a billing failure (billing issue and auto-renew off together) read by three requests: one BILLING_ISSUE, one CANCELLATION", async () => {
    const user = "life_billing_cancel";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub()], ctx(user));
    await race(customer, user, sub({ billingIssuesDetectedAt: new Date(NOW), unsubscribeDetectedAt: new Date(NOW), cancelReason: "BILLING_ERROR" }));
    expect((await eventsOf()).map(label)).toEqual(["INITIAL_PURCHASE", "BILLING_ISSUE", "CANCELLATION"]);
    await expectOneDeliveryPerWebhookPerEvent();
  });

  it("cancel, uncancel and cancel again, each step raced: CANCELLATION, UNCANCELLATION, CANCELLATION", async () => {
    const user = "life_toggle";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub()], ctx(user));
    await race(customer, user, sub({ unsubscribeDetectedAt: new Date(NOW) }));
    await race(customer, user, sub());
    await race(customer, user, sub({ unsubscribeDetectedAt: new Date(NOW) }));
    expect((await eventsOf()).map(label)).toEqual(["INITIAL_PURCHASE", "CANCELLATION", "UNCANCELLATION", "CANCELLATION"]);
    await expectOneDeliveryPerWebhookPerEvent();
  });

  it("a second billing issue on a later period, each raced: two BILLING_ISSUE events", async () => {
    const user = "life_billing_twice";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub()], ctx(user));
    await race(customer, user, sub({ billingIssuesDetectedAt: new Date(NOW) }));
    const p2 = { storeTransactionId: "1000_life_tx2", purchaseDate: new Date(NOW + 1000), expiresDate: new Date(NOW + 30 * DAY) };
    await race(customer, user, sub(p2)); // recovered: the next period was paid
    await race(customer, user, sub({ ...p2, billingIssuesDetectedAt: new Date(NOW + 2000) }));
    expect((await eventsOf()).map(label)).toEqual(["INITIAL_PURCHASE", "BILLING_ISSUE", "RENEWAL", "BILLING_ISSUE"]);
    await expectOneDeliveryPerWebhookPerEvent();
  });

  it("a restore by another user read by two requests at once: one TRANSFER", async () => {
    const { customer: a } = await getOrCreateCustomer(h.db, "proj1", "life_owner", new Date(NOW - DAY));
    const { customer: b } = await getOrCreateCustomer(h.db, "proj1", "life_new", new Date(NOW - DAY));
    await applyPurchases(h.db, a, [sub()], ctx("life_owner"));
    const runs = Array.from({ length: 2 }, () => pausedAt(h.db, "update", schema.subscriptions));
    const all = runs.map((r) => applyPurchases(r.db, b, [sub()], ctx("life_new", true)));
    await Promise.all(runs.map((r) => r.reached));
    for (const r of runs) r.release();
    await Promise.all(all);
    expect((await eventsOf()).map(label).sort()).toEqual(["INITIAL_PURCHASE", "TRANSFER"]); // two customers' events of one instant
    await expectOneDeliveryPerWebhookPerEvent();
  });
});

// #203 follow-up case 2: refund → reversal → refund of one sale records two refunds, and revenue is right after each step.
describe("a sale refunded, the refund reversed, and refunded again", () => {
  const ctx = (user: string) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false });
  const sub = (refundedAt: Date | null) => ({
    kind: "subscription", store: "app_store", storeKey: "1000_rr", productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(NOW - DAY), originalPurchaseDate: new Date(NOW - DAY), expiresDate: new Date(refundedAt ? refundedAt.getTime() : NOW + 29 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "1000_rr_tx", originalTransactionId: "1000_rr",
    unsubscribeDetectedAt: null, refundedAt, price: { amount: 9.99, currency: "USD", tax: 0.5 },
  }) as unknown as VerifiedPurchase;
  const once = (refundedAt: Date | null) => ({
    kind: "non_subscription", store: "play_store", productIdentifier: "coins", storeTransactionId: "GPA.rr", isSandbox: true,
    isConsumable: true, purchaseDate: new Date(NOW - DAY), refundedAt, price: { amount: 4.99, currency: "USD" },
  }) as unknown as VerifiedPurchase;

  beforeEach(async () => {
    await h.db.insert(schema.webhooks).values({ id: "wh_rr", projectId: "proj1", name: "Backend", url: "https://hooks.example.com/rr", signingSecret: "whsec_rr" });
  });
  async function revenueOf(user: string, customerId: string) {
    const { customerSummary } = await import("../src/services/customer-summary.js");
    const [cust] = await h.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    return (await customerSummary(h.db, cust!, user, new Date(NOW))).sandbox_revenue_in_usd;
  }
  async function chartRevenue() {
    const res = await h.fetch("/v2/projects/proj1/charts/revenue?resolution=day&start_date=2026-08-31&end_date=2026-09-01&aggregate=total&environment=sandbox", { key: h.ids.secretKey });
    expect(res.status).toBe(200);
    return (await res.json() as { summary: { total: { Revenue: number } } }).summary.total.Revenue;
  }
  const ledger = async () => (await h.db.select().from(schema.transactions).where(eq(schema.transactions.projectId, "proj1")))
    .sort((a, b) => a.occurrence - b.occurrence || a.kind.localeCompare(b.kind)).map((t) => [t.kind, t.occurrence, t.revenueUsd]);

  for (const kind of ["subscription", "one-time purchase"] as const) {
    it(`a ${kind}: each refund is recorded once, with revenue right after every step`, async () => {
      const user = `rr_${kind === "subscription" ? "sub" : "once"}`;
      const p = kind === "subscription" ? sub : once;
      const price = kind === "subscription" ? 9.99 : 4.99;
      const sale = kind === "subscription" ? "purchase" : "one_time";
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
      await applyPurchases(h.db, customer, [p(null)], ctx(user));
      expect([await revenueOf(user, customer.id), await chartRevenue()]).toEqual([price, expect.closeTo(price, 2)]);
      // Each step applied twice, as a store retry would.
      for (let i = 0; i < 2; i++) await applyPurchases(h.db, customer, [p(new Date(NOW - 3600_000))], ctx(user));
      expect(await revenueOf(user, customer.id)).toBe(0);
      expect(await chartRevenue()).toBeCloseTo(0, 2);
      for (let i = 0; i < 2; i++) await applyPurchases(h.db, customer, [p(null)], ctx(user));
      expect(await revenueOf(user, customer.id)).toBe(price);
      expect(await chartRevenue()).toBeCloseTo(price, 2);
      for (let i = 0; i < 2; i++) await applyPurchases(h.db, customer, [p(new Date(NOW - 60_000))], ctx(user));
      expect(await revenueOf(user, customer.id)).toBe(0);
      expect(await chartRevenue()).toBeCloseTo(0, 2);
      expect(await ledger()).toEqual([[sale, 0, price], ["refund", 0, -price], ["refund_reversal", 1, price], ["refund", 2, -price]]);
      const evs = (await h.db.select().from(schema.events).where(eq(schema.events.projectId, "proj1"))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      expect(evs.map((e) => [e.type, (e.payload as { event: { price: number } }).event.price])).toEqual([
        [kind === "subscription" ? "INITIAL_PURCHASE" : "NON_RENEWING_PURCHASE", price], ["CANCELLATION", -price], ["REFUND_REVERSED", price], ["CANCELLATION", -price],
      ]);
      expect(await h.db.select().from(schema.webhookDeliveries)).toHaveLength(4);
    });
  }

  it("a sale refunded and reversed before migration 0051 (rows at occurrence 0, count started after them): a new refund is recorded", async () => {
    const user = "rr_legacy";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub(null)], ctx(user));
    await applyPurchases(h.db, customer, [sub(new Date(NOW - 3600_000))], ctx(user));
    await applyPurchases(h.db, customer, [sub(null)], ctx(user));
    // What production holds for such a chain after migration 0051: every row at occurrence 0, the count at its 2 rows.
    await h.db.update(schema.subscriptions).set({ refundFlips: 2 }).where(eq(schema.subscriptions.projectId, "proj1"));
    await h.db.update(schema.transactions).set({ occurrence: 0 }).where(eq(schema.transactions.projectId, "proj1"));
    await applyPurchases(h.db, customer, [sub(new Date(NOW - 60_000))], ctx(user));
    expect(await ledger()).toEqual([["purchase", 0, 9.99], ["refund", 0, -9.99], ["refund_reversal", 0, 9.99], ["refund", 2, -9.99]]);
    expect(await revenueOf(user, customer.id)).toBe(0);
  });

  it("Stripe refunds the stored period after it renewed, before the renewal reached us: the refund is recorded, once", async () => {
    // charge.refunded for in_1 runs first: Stripe's subscription is already on in_2, our row still on in_1.
    const user = "rr_order";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub(null)], ctx(user));
    const { recordPastRefund } = await import("../src/services/purchases.js");
    expect(await recordPastRefund(h.db, { projectId: "proj1", store: "app_store", storeTransactionId: "1000_rr_tx", at: new Date(NOW), now: new Date(NOW) })).toBe(true);
    const renewal = { ...(sub(null) as object), storeTransactionId: "1000_rr_tx2", purchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY), price: { amount: 12.99, currency: "USD" } } as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [renewal], ctx(user));
    expect(await recordPastRefund(h.db, { projectId: "proj1", store: "app_store", storeTransactionId: "1000_rr_tx", at: new Date(NOW), now: new Date(NOW) })).toBe(false);
    expect(await ledger()).toEqual([["purchase", 0, 9.99], ["refund", 0, -9.99], ["renewal", 0, 12.99]]);
    expect(await revenueOf(user, customer.id)).toBe(12.99);
  });

  it("a past-period refund notification after the period was refunded and reversed while current records the second refund once", async () => {
    const user = "rr_past";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW - DAY));
    await applyPurchases(h.db, customer, [sub(null)], ctx(user));
    await applyPurchases(h.db, customer, [sub(new Date(NOW - 3600_000))], ctx(user));
    await applyPurchases(h.db, customer, [sub(null)], ctx(user));
    const renewal = { ...(sub(null) as object), storeTransactionId: "1000_rr_tx2", purchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY), price: { amount: 12.99, currency: "USD" } } as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [renewal], ctx(user));
    const { recordPastRefund } = await import("../src/services/purchases.js");
    const o = { projectId: "proj1", store: "app_store", storeTransactionId: "1000_rr_tx", at: new Date(NOW), now: new Date(NOW) };
    expect(await Promise.all([recordPastRefund(h.db, o), recordPastRefund(h.db, o)])).toContain(true);
    expect(await recordPastRefund(h.db, o)).toBe(false);
    // A request for the stored period refused as older never refunds it this way (its own state records that).
    expect(await recordPastRefund(h.db, { ...o, storeTransactionId: "1000_rr_tx2", notCurrent: true })).toBe(false);
    const rows = (await ledger()).filter((r) => r[0] === "refund");
    expect(rows).toEqual([["refund", 0, -9.99], ["refund", 2, -9.99]]);
    expect(await revenueOf(user, customer.id)).toBe(12.99);
  });
});

// #203 follow-up case 3: a request whose store version is older than the stored one never replaces the stored period,
// even with the same period start; Stripe's real update of the period's transaction (a newer invoice) still applies.
describe("a stale request for the same period start", () => {
  const SUB = "sub_ver";
  const period = (tx: string, version: number | null, o: { unsub?: boolean; amount?: number } = {}) => ({
    kind: "subscription", store: "stripe", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: tx, originalTransactionId: SUB,
    unsubscribeDetectedAt: o.unsub ? new Date(NOW) : null, price: { amount: o.amount ?? 9.99, currency: "USD" },
    storeVersion: version === null ? null : new Date(version),
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false });
  const stored = async () => (await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, SUB))))[0]!;

  it("a newer invoice for the period applies; a stale read of the older invoice afterwards changes nothing", async () => {
    const user = "ver_tx";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period("in_a", NOW)], ctx(user));
    await applyPurchases(h.db, customer, [period("in_b", NOW + 60_000)], ctx(user)); // Stripe replaced the period's invoice
    expect([(await stored()).storeTransactionId, (await stored()).storeVersion?.getTime()]).toEqual(["in_b", NOW + 60_000]);
    await applyPurchases(h.db, customer, [period("in_a", NOW)], ctx(user)); // a request built from the older read
    expect([(await stored()).storeTransactionId, (await stored()).storeVersion?.getTime()]).toEqual(["in_b", NOW + 60_000]);
    // Without a version, a different transaction for the stored period start is not trusted either.
    await applyPurchases(h.db, customer, [period("in_a", null)], ctx(user));
    expect((await stored()).storeTransactionId).toBe("in_b");
    const types = (await h.db.select().from(schema.events).where(eq(schema.events.projectId, "proj1"))).map((e) => e.type);
    expect(types).toEqual(["INITIAL_PURCHASE"]);
  });

  it("a stale read of the same transaction never takes back a newer change (no UNCANCELLATION), a same-version re-read applies", async () => {
    const user = "ver_same";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period("in_s", NOW)], ctx(user));
    await applyPurchases(h.db, customer, [period("in_s", NOW + 1000, { unsub: true })], ctx(user));
    await applyPurchases(h.db, customer, [period("in_s", NOW)], ctx(user)); // the older snapshot, still auto-renewing
    expect((await stored()).unsubscribeDetectedAt).not.toBeNull();
    await applyPurchases(h.db, customer, [period("in_s", NOW + 1000, { unsub: true })], ctx(user));
    await applyPurchases(h.db, customer, [period("in_s", NOW + 2000)], ctx(user)); // a real uncancel, newer
    const types = (await h.db.select().from(schema.events).where(eq(schema.events.projectId, "proj1"))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map((e) => e.type);
    expect(types).toEqual(["INITIAL_PURCHASE", "CANCELLATION", "UNCANCELLATION"]);
  });

  it("the stale request waits at its write while the newer invoice is stored: it changes nothing", async () => {
    const user = "ver_race";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period("in_a", NOW)], ctx(user));
    const late = pausedAt(h.db, "update", schema.subscriptions);
    const first = applyPurchases(late.db, customer, [period("in_a", NOW, { amount: 9.99 })], ctx(user));
    await late.reached;
    await applyPurchases(h.db, customer, [period("in_b", NOW + 60_000, { amount: 12.99 })], ctx(user));
    late.release();
    await first;
    expect([(await stored()).storeTransactionId, (await stored()).priceAmount]).toEqual(["in_b", 12.99]);
  });

  it("Stripe: the version is the paying invoice's created time; a proration or unpaid renewal keeps the stored period's", async () => {
    const { mapSubscription } = await import("../src/stores/stripe/map.js");
    const catalog = { productType: () => "subscription", productDuration: () => "P1M" } as never;
    const base = { id: SUB, status: "active", livemode: false, customer: "cus_1", start_date: NOW / 1000, current_period_start: NOW / 1000, current_period_end: (NOW + 30 * DAY) / 1000,
      items: { data: [{ price: { id: "price_m", currency: "usd", unit_amount: 999, recurring: { interval: "month" } }, quantity: 1, current_period_start: NOW / 1000, current_period_end: (NOW + 30 * DAY) / 1000 }] } };
    const paid = mapSubscription({ ...base, latest_invoice: { id: "in_p", created: NOW / 1000 + 5, status: "paid", paid: true, amount_paid: 999, currency: "usd", billing_reason: "subscription_cycle" } } as never, { catalog, now: new Date(NOW), registerOn: "invoice_paid" as never });
    expect([paid.storeTransactionId, paid.storeVersion?.getTime()]).toEqual(["in_p", NOW + 5000]);
    const stored = { storeTransactionId: "in_p", purchaseDate: new Date(NOW), price: { amount: 9.99, currency: "USD" }, storeVersion: new Date(NOW + 5000) };
    const proration = mapSubscription({ ...base, latest_invoice: { id: "in_pr", created: NOW / 1000 + 900, status: "paid", paid: true, amount_paid: 120, currency: "usd", billing_reason: "subscription_update" } } as never, { catalog, now: new Date(NOW), registerOn: "invoice_paid" as never, stored });
    expect([proration.storeTransactionId, proration.storeVersion?.getTime()]).toEqual(["in_p", NOW + 5000]);
  });

  describe("a StoreKit 1 receipt (no version) for an App Store period stored with Apple's signedDate", () => {
    const KEY = "2000000000000100";
    const apple = (tx: string, version: number | null, expires = NOW + 30 * DAY) => ({
      kind: "subscription", store: "app_store", storeKey: KEY, productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(expires),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: tx, originalTransactionId: KEY,
      unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" }, storeVersion: version === null ? null : new Date(version),
    }) as unknown as VerifiedPurchase;
    const row = async () => (await h.db.select().from(schema.subscriptions).where(and(eq(schema.subscriptions.projectId, "proj1"), eq(schema.subscriptions.storeKey, KEY))))[0]!;
    const start = async (user: string) => {
      const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
      await applyPurchases(h.db, customer, [apple("2000000000000200", NOW + 1000)], ctx(user));
      return customer;
    };

    it("a stale duplicate (an older transaction id, nothing newer) stays refused", async () => {
      const customer = await start("sk1_stale");
      await applyPurchases(h.db, customer, [apple("2000000000000150", null)], ctx("sk1_stale"));
      expect([(await row()).storeTransactionId, (await row()).storeVersion?.getTime()]).toEqual(["2000000000000200", NOW + 1000]);
    });

    it("a later end for the same start applies, and keeps the stored version", async () => {
      const customer = await start("sk1_later_end");
      await applyPurchases(h.db, customer, [apple("2000000000000150", null, NOW + 37 * DAY)], ctx("sk1_later_end"));
      const r = await row();
      expect([r.storeTransactionId, r.expiresDate?.getTime(), r.storeVersion?.getTime()]).toEqual(["2000000000000150", NOW + 37 * DAY, NOW + 1000]);
      // A copy of the older end afterwards is stale again.
      await applyPurchases(h.db, customer, [apple("2000000000000200", null)], ctx("sk1_later_end"));
      expect((await row()).expiresDate?.getTime()).toBe(NOW + 37 * DAY);
    });

    it("a later App Store transaction id with the same end applies (Apple numbers transactions in increasing order)", async () => {
      const customer = await start("sk1_later_tx");
      await applyPurchases(h.db, customer, [apple("2000000000000201", null)], ctx("sk1_later_tx"));
      expect((await row()).storeTransactionId).toBe("2000000000000201");
      // A shorter id is an older one; the stored id stays.
      await applyPurchases(h.db, customer, [apple("999999999999999", null)], ctx("sk1_later_tx"));
      expect((await row()).storeTransactionId).toBe("2000000000000201");
    });

    it("an earlier end for the same start stays refused even with a later transaction id", async () => {
      const customer = await start("sk1_earlier_end");
      await applyPurchases(h.db, customer, [apple("2000000000000300", null, NOW + 20 * DAY)], ctx("sk1_earlier_end"));
      expect([(await row()).storeTransactionId, (await row()).expiresDate?.getTime()]).toEqual(["2000000000000200", NOW + 30 * DAY]);
    });
  });
});

// #203 follow-up case 4: RevenueCat never corrects a sent event's price, so a sale recorded at a placeholder of 0 holds
// its webhooks until the paid amount settles it (or a short window passes).
describe("a sale event recorded at a placeholder price of 0", () => {
  const SUB = "sub_hold";
  const period = (amount: number) => ({
    kind: "subscription", store: "stripe", storeKey: SUB, productIdentifier: "pro_monthly", isSandbox: true,
    purchaseDate: new Date(NOW), originalPurchaseDate: new Date(NOW), expiresDate: new Date(NOW + 30 * DAY),
    periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: "in_hold", originalTransactionId: SUB,
    unsubscribeDetectedAt: null, price: { amount, currency: "USD" },
  }) as unknown as VerifiedPurchase;
  const ctx = (user: string, now = NOW) => ({ projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(now), fromDevice: false });
  let sent: { price: number; type: string }[];
  const fetchImpl = (async (_u: string, init: { body: string }) => { const e = JSON.parse(init.body).event; sent.push({ price: e.price, type: e.type }); return new Response("ok"); }) as unknown as typeof fetch;

  beforeEach(async () => {
    sent = [];
    await h.db.insert(schema.webhooks).values({ id: "wh_hold", projectId: "proj1", name: "Backend", url: "https://hooks.example.com/hold", signingSecret: "whsec_hold" });
  });

  it("waits while the price is 0, and goes out with the paid amount as soon as it is settled", async () => {
    const user = "hold_paid";
    const { deliverDue } = await import("../src/services/webhooks.js");
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period(0)], ctx(user));
    const [d] = await h.db.select().from(schema.webhookDeliveries);
    expect(d!.nextAttemptAt.getTime()).toBe(NOW + 120_000);
    await deliverDue(h.db, fetchImpl, new Date(NOW + 30_000));
    expect(sent).toEqual([]);
    await applyPurchases(h.db, customer, [period(9.99)], ctx(user, NOW + 40_000)); // invoice.paid, 40 s later
    await deliverDue(h.db, fetchImpl, new Date(NOW + 40_000));
    expect(sent).toEqual([{ type: "INITIAL_PURCHASE", price: 9.99 }]);
    await deliverDue(h.db, fetchImpl, new Date(NOW + 10 * 60_000));
    expect(sent).toHaveLength(1);
  });

  it("goes out after the window with what is stored when no paid amount arrives (a sale that really cost 0)", async () => {
    const user = "hold_zero";
    const { deliverDue } = await import("../src/services/webhooks.js");
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [period(0)], ctx(user));
    await deliverDue(h.db, fetchImpl, new Date(NOW + 119_000));
    expect(sent).toEqual([]);
    await deliverDue(h.db, fetchImpl, new Date(NOW + 120_000));
    expect(sent).toEqual([{ type: "INITIAL_PURCHASE", price: 0 }]);
  });

  it("another store's sale at 0 (a Google deferred replacement) is final and goes out at once", async () => {
    const { customer } = await getOrCreateCustomer(h.db, "proj1", "hold_play", new Date(NOW));
    await applyPurchases(h.db, customer, [{ ...(period(0) as object), store: "play_store", storeKey: "tok_hold", storeTransactionId: "GPA.hold" } as unknown as VerifiedPurchase], ctx("hold_play"));
    const ds = await h.db.select().from(schema.webhookDeliveries);
    expect(ds.map((d) => d.nextAttemptAt.getTime())).toEqual([NOW]);
  });

  it("a paid sale and a trial go out at once", async () => {
    const { customer } = await getOrCreateCustomer(h.db, "proj1", "hold_now", new Date(NOW));
    await applyPurchases(h.db, customer, [period(9.99)], ctx("hold_now"));
    const trial = { ...(period(0) as object), storeKey: "sub_trial", storeTransactionId: "in_trial", periodType: "trial" } as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [trial], ctx("hold_now"));
    const ds = await h.db.select().from(schema.webhookDeliveries);
    expect(ds.map((d) => d.nextAttemptAt.getTime())).toEqual([NOW, NOW]);
  });

  it("a real $0 sale (Stripe says the invoice is paid at 0, a 100% coupon) goes out at once, at 0", async () => {
    const user = "hold_free";
    const { deliverDue } = await import("../src/services/webhooks.js");
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    await applyPurchases(h.db, customer, [{ ...(period(0) as object), priceFinal: true } as unknown as VerifiedPurchase], ctx(user));
    const ds = await h.db.select().from(schema.webhookDeliveries);
    expect(ds.map((d) => d.nextAttemptAt.getTime())).toEqual([NOW]);
    await deliverDue(h.db, fetchImpl, new Date(NOW));
    expect(sent).toEqual([{ type: "INITIAL_PURCHASE", price: 0 }]);
    const [t] = await h.db.select().from(schema.transactions).where(eq(schema.transactions.storeTransactionId, "in_hold"));
    expect(t!.revenueUsd).toBe(0);
  });

  it("a placeholder recorded the sale first; the request that knows the 0 is final releases its held deliveries", async () => {
    const { customer } = await getOrCreateCustomer(h.db, "proj1", "hold_late_final", new Date(NOW));
    await applyPurchases(h.db, customer, [period(0)], ctx("hold_late_final"));
    expect((await h.db.select().from(schema.webhookDeliveries)).map((d) => d.nextAttemptAt.getTime())).toEqual([NOW + 120_000]);
    // The same sale read again with an older stored state (both requests read before either wrote).
    const { recordEvent } = await import("../src/services/events.js");
    const [ev] = await h.db.select().from(schema.events).where(eq(schema.events.type, "INITIAL_PURCHASE"));
    const p = (ev!.payload as { event: Record<string, unknown> }).event;
    await recordEvent(h.db, { projectId: "proj1", appId: "app_ios", customer, appUserId: "hold_late_final", derived: { type: "INITIAL_PURCHASE" } as never,
      subject: { store: "stripe", productId: "pro_monthly", periodType: "normal", purchasedAt: new Date(NOW), expiresAt: new Date(NOW + 30 * DAY), transactionId: String(p.transaction_id), originalTransactionId: SUB, isSandbox: true, isFamilyShare: false, price: { amount: 0, currency: "USD" }, priceUsd: 0 } as never,
      now: new Date(NOW + 5000), priceFinal: true });
    expect((await h.db.select().from(schema.webhookDeliveries)).map((d) => d.nextAttemptAt.getTime())).toEqual([NOW + 5000]);
  });

  it("a one-time Checkout purchase at 0 (a completed session) goes out at once", async () => {
    const { customer } = await getOrCreateCustomer(h.db, "proj1", "hold_once", new Date(NOW));
    const once = { kind: "non_subscription", store: "stripe", productIdentifier: "lifetime", storeTransactionId: "pi_free", isSandbox: true, isConsumable: false,
      purchaseDate: new Date(NOW), refundedAt: null, price: { amount: 0, currency: "USD" }, priceFinal: true } as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [once], ctx("hold_once"));
    const ds = await h.db.select().from(schema.webhookDeliveries);
    expect(ds.map((d) => d.nextAttemptAt.getTime())).toEqual([NOW]);
  });

  it("Stripe: a paid invoice is final (a 0 from a 100% coupon too); an open invoice, a proration or no invoice is not", async () => {
    const { mapSubscription, mapCheckoutOneTime } = await import("../src/stores/stripe/map.js");
    const catalog = { productType: () => "subscription", productDuration: () => "P1M" } as never;
    const base = { id: "sub_free", status: "active", livemode: false, customer: "cus_1", start_date: NOW / 1000, current_period_start: NOW / 1000, current_period_end: (NOW + 30 * DAY) / 1000,
      items: { data: [{ price: { id: "price_m", currency: "usd", unit_amount: 999, recurring: { interval: "month" } }, quantity: 1, current_period_start: NOW / 1000, current_period_end: (NOW + 30 * DAY) / 1000 }] } };
    const free = mapSubscription({ ...base, latest_invoice: { id: "in_free", created: NOW / 1000, status: "paid", amount_paid: 0, amount_due: 0, total: 0, currency: "usd", billing_reason: "subscription_create",
      discounts: [{ id: "di_1", coupon: { id: "FULL" } }], total_discount_amounts: [{ amount: 999 }] } } as never, { catalog, now: new Date(NOW), registerOn: "invoice_paid" as never });
    expect([free.price?.amount, free.priceFinal, free.offerType]).toEqual([0, true, "promotional"]);
    const open = mapSubscription({ ...base, latest_invoice: { id: "in_open0", created: NOW / 1000, status: "open", amount_paid: 0, amount_due: 0, total: 0, currency: "usd", billing_reason: "subscription_create" } } as never,
      { catalog, now: new Date(NOW), registerOn: "invoice_created" as never });
    expect(open.priceFinal).toBe(false);
    const stored = { storeTransactionId: "in_free", purchaseDate: new Date(NOW), price: { amount: 0, currency: "USD" }, storeVersion: new Date(NOW) };
    const proration = mapSubscription({ ...base, latest_invoice: { id: "in_pr0", created: NOW / 1000 + 60, status: "paid", amount_paid: 0, currency: "usd", billing_reason: "subscription_update" } } as never,
      { catalog, now: new Date(NOW), registerOn: "invoice_paid" as never, stored });
    expect(proration.priceFinal).toBe(false);
    expect(mapSubscription(base as never, { catalog, now: new Date(NOW), registerOn: "invoice_paid" as never }).priceFinal).toBe(false);
    const [one] = mapCheckoutOneTime({ id: "cs_free", mode: "payment", livemode: false, created: NOW / 1000, payment_intent: "pi_free", currency: "usd",
      line_items: { data: [{ price: { id: "price_l", currency: "usd", unit_amount: 4999 }, quantity: 1, amount_total: 0, amount_tax: 0, currency: "usd" }] } } as never, { catalog, now: new Date(NOW) });
    expect([one!.price?.amount, one!.priceFinal]).toEqual([0, true]);
  });
});

// #203 follow-up case 5: a live sale event written without a dedup key (a server from before migration 0050 during a
// deploy) gets it from the database, so a second copy is refused; history restored with old timestamps keeps its nulls.
describe("sale events written without a dedup key", () => {
  it("the database fills the key on a live insert and refuses a second copy; an old-dated row keeps null", async () => {
    const { customer } = await getOrCreateCustomer(h.db, "proj1", "trigger_user", new Date(NOW));
    const live = new Date();
    const row = (id: string, createdAt: Date) => ({
      id, projectId: "proj1", customerId: customer.id, type: "RENEWAL", environment: "sandbox", appId: "app_ios",
      payload: { api_version: "1.0", event: { type: "RENEWAL", store: "APP_STORE", transaction_id: "tx_old_server" } }, eventTimestampMs: createdAt.getTime(), createdAt,
    });
    await h.db.insert(schema.events).values(row("EVT_OLD_1", live));
    const [e] = await h.db.select().from(schema.events).where(eq(schema.events.id, "EVT_OLD_1"));
    expect(e!.dedupKey).toBe("RENEWAL:APP_STORE:tx_old_server");
    await expect(h.db.insert(schema.events).values(row("EVT_OLD_2", live))).rejects.toThrow();
    await h.db.insert(schema.events).values(row("EVT_RESTORED", new Date(NOW - 30 * DAY)));
    const [r] = await h.db.select().from(schema.events).where(eq(schema.events.id, "EVT_RESTORED"));
    expect(r!.dedupKey).toBeNull();
    // An archive restore of a keyless duplicate written today keeps it keyless (its statement sets revenuedot.restoring).
    const { sql } = await import("drizzle-orm");
    const dup = { ...row("EVT_RESTORED_DUP", live), payload: { ...row("x", live).payload } };
    await h.db.execute(sql`INSERT INTO events (id, project_id, customer_id, type, environment, app_id, payload, event_timestamp_ms, created_at)
      SELECT ${dup.id}, ${dup.projectId}, ${dup.customerId}, ${dup.type}, ${dup.environment}, ${dup.appId}, ${JSON.stringify(dup.payload)}::jsonb, ${dup.eventTimestampMs}, ${live.toISOString()}::timestamptz
      WHERE (SELECT set_config('revenuedot.restoring', 'on', true)) IS NOT NULL`);
    const [d] = await h.db.select().from(schema.events).where(eq(schema.events.id, "EVT_RESTORED_DUP"));
    expect(d!.dedupKey).toBeNull();
  });
});

// Migration 0052: events written without a dedup key (lifecycle events before 0051, sale rows the trigger skipped) take
// one; duplicates stay keyless and no row is removed. The migration's statements run again here over rows written now.
describe("migration 0052 keys the events written without one", () => {
  const migration = async () => {
    const { readFileSync } = await import("node:fs");
    const { sql } = await import("drizzle-orm");
    const text = readFileSync(new URL("../../../packages/db/migrations/0052_event_dedup_backfill.sql", import.meta.url), "utf8");
    await h.db.transaction(async (tx) => {
      for (const st of text.split("--> statement-breakpoint").map((x) => x.trim()).filter(Boolean)) await tx.execute(sql.raw(st));
    });
  };

  it("keys sales and lifecycle events as live requests do, counts history back from -1, leaves duplicates and TRANSFER keyless", async () => {
    const OLD = NOW - 90 * DAY;
    const user = "backfill_user";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const c = { projectId: "proj1", appId: "app_ios", appUserId: user, now: new Date(NOW), fromDevice: false };
    const chain = (store: string, key: string, tx: string) => ({
      kind: "subscription", store, storeKey: key, productIdentifier: "pro_monthly", isSandbox: true,
      purchaseDate: new Date(NOW - 10 * DAY), originalPurchaseDate: new Date(NOW - 40 * DAY), expiresDate: new Date(NOW + 20 * DAY),
      periodType: "normal", ownershipType: "PURCHASED", storeTransactionId: tx, originalTransactionId: key, unsubscribeDetectedAt: null, price: { amount: 9.99, currency: "USD" },
    }) as unknown as VerifiedPurchase;
    await applyPurchases(h.db, customer, [chain("app_store", "1000", "1003"), chain("stripe", "sub_bf", "in_bf"),
      { kind: "non_subscription", store: "app_store", productIdentifier: "lifetime", storeTransactionId: "2000", isSandbox: true, isConsumable: false, purchaseDate: new Date(NOW - 5 * DAY), refundedAt: null, price: { amount: 19.99, currency: "USD" } } as unknown as VerifiedPurchase], c);
    let n = 0;
    const ev = (type: string, at: number, p: Record<string, unknown>, dedupKey: string | null = null) => ({
      id: `EVT_BF_${++n}`, projectId: "proj1", customerId: customer.id, type, environment: "sandbox", appId: "app_ios",
      payload: { api_version: "1.0", event: { type, ...p } }, eventTimestampMs: at, createdAt: new Date(at), dedupKey,
    });
    const apple = { store: "APP_STORE", transaction_id: "1003", original_transaction_id: "1000" };
    const ext = { ...apple, expiration_at_ms: NOW + 20 * DAY };
    await h.db.insert(schema.events).values([
      ev("CANCELLATION", OLD + 1000, { ...apple, cancel_reason: "UNSUBSCRIBE" }),
      ev("UNCANCELLATION", OLD + 2000, apple),
      ev("CANCELLATION", OLD + 3000, { ...apple, cancel_reason: "UNSUBSCRIBE" }),
      ev("CANCELLATION", OLD + 3500, { ...apple, cancel_reason: "UNSUBSCRIBE" }), // the same cancellation announced twice
      ev("CANCELLATION", OLD + 4000, { ...apple, cancel_reason: "CUSTOMER_SUPPORT" }), // a refund
      ev("BILLING_ISSUE", OLD + 5000, { store: "STRIPE", transaction_id: "in_bf", original_transaction_id: "sub_bf" }),
      ev("CANCELLATION", OLD + 6000, { store: "APP_STORE", transaction_id: "2000", original_transaction_id: "2000", cancel_reason: "CUSTOMER_SUPPORT" }),
      ev("SUBSCRIPTION_EXTENDED", OLD + 7000, ext),
      ev("SUBSCRIPTION_EXTENDED", OLD + 7500, ext),
      ev("TRANSFER", OLD + 8000, { store: "APP_STORE" }),
      ev("RENEWAL", OLD + 9000, { store: "APP_STORE", transaction_id: "1002" }), // sales the trigger skipped (old-dated)
      ev("RENEWAL", OLD + 9500, { store: "APP_STORE", transaction_id: "1002" }),
      ev("INITIAL_PURCHASE", OLD + 9600, { store: "APP_STORE", transaction_id: "1003" }), // its key is held by the live event
      ev("CANCELLATION", NOW + 1000, { ...apple, cancel_reason: "UNSUBSCRIBE" }, "CANCELLATION:APP_STORE:1000:1"), // a live one since 0051
      ev("CANCELLATION", OLD + 9700, { store: "APP_STORE", transaction_id: "9999", original_transaction_id: "unknown_chain", cancel_reason: "UNSUBSCRIBE" }),
    ]);
    // The live CANCELLATION above came from the chain's first counted change since 0051.
    await h.db.update(schema.subscriptions).set({ unsubscribeFlips: 1 }).where(eq(schema.subscriptions.storeKey, "1000"));
    const before = (await h.db.select().from(schema.events)).length;
    await migration();
    const rows = await h.db.select().from(schema.events);
    expect(rows).toHaveLength(before);
    const key = (i: number) => rows.find((r) => r.id === `EVT_BF_${i}`)!.dedupKey;
    expect([1, 2, 3, 4, 5].map(key)).toEqual(["CANCELLATION:APP_STORE:1000:-3", "UNCANCELLATION:APP_STORE:1000:-2", "CANCELLATION:APP_STORE:1000:-1", null, "REFUND:APP_STORE:1000:-1"]);
    expect(key(6)).toBe("BILLING_ISSUE:STRIPE:sub_bf:-1");
    expect(key(7)).toBe("REFUND:ONCE:APP_STORE:2000:-1");
    // SUBSCRIPTION_EXTENDED takes exactly the key a live request gives it, so a late copy of that extension is refused.
    const { lifecycleKey } = await import("../src/services/purchases.js");
    const live = lifecycleKey("APP_STORE:1000", { type: "SUBSCRIPTION_EXTENDED" } as never, {} as never, { storeTransactionId: "1003", expiresDate: new Date(NOW + 20 * DAY) });
    expect([key(8), key(9)]).toEqual([live, null]);
    expect([key(10), key(11), key(12), key(13), key(14), key(15)]).toEqual([null, "RENEWAL:APP_STORE:1002", null, null, "CANCELLATION:APP_STORE:1000:1", null]);
    // Every key is unique (the index would have refused otherwise) and a live change after the backfill still records.
    await applyPurchases(h.db, customer, [{ ...(chain("app_store", "1000", "1003") as object), unsubscribeDetectedAt: new Date(NOW) } as unknown as VerifiedPurchase], { ...c, now: new Date(NOW + 2000) });
    const cancels = (await h.db.select().from(schema.events)).filter((r) => r.type === "CANCELLATION" && r.createdAt.getTime() === NOW + 2000);
    expect(cancels.map((r) => r.dedupKey)).toEqual(["CANCELLATION:APP_STORE:1000:2"]);
  });

  it("runs on a database with nothing to key", async () => {
    await migration();
    expect(await h.db.select().from(schema.events)).toEqual([]);
  });
});
