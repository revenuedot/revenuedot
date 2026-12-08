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

  it("a placeholder that records the sale after the paid amount is stored leaves no store-reported tax of 0 on it", async () => {
    const user = "zero_f";
    const { customer } = await getOrCreateCustomer(h.db, "proj1", user, new Date(NOW));
    const open = pausedAt(h.db, "insert", schema.transactions);
    const first = applyPurchases(open.db, customer, [{ ...period(0, { tax: 0 }) } as VerifiedPurchase], ctx(user));
    await open.reached;
    await applyPurchases(h.db, customer, [period(9.99, { tax: 0.83 })], ctx(user, true));
    open.release();
    await first;
    const txns = await h.db.select().from(schema.transactions).where(and(eq(schema.transactions.projectId, "proj1"), eq(schema.transactions.storeTransactionId, "in_zero")));
    expect(txns.map((t) => [t.revenueUsd, t.taxAmount, t.taxSource])).toEqual([[9.99, null, null]]);
  });
});
