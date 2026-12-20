// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: tests for `import owners` (the RevenueCat customer behind each store subscription RevenueDot holds).
// Docs: https://revenuedot.app/docs/migrate
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { RevenueCatClient } from "../src/revenuecat.js";
import { RevenueDotClient } from "../src/revenuedot.js";
import { findOwners, formatOwners, searchIds } from "../src/owners.js";
import { main } from "../src/cli.js";
import { bridge, RC_KEY, setup, TARGET, type Env } from "./helpers.js";
import { DAY, PROJECT, T0 } from "./fixtures.js";

let e: Env | undefined;
afterEach(async () => { await e?.close(); e = undefined; });

const REPLAY = "$RCAnonymousID:0123456789abcdef0123456789abcdef";
const appleSub = (key: string, start: number, end: number, product = "pro_monthly") => ({
  app_id: "app_ios", store: "app_store" as const, product_identifier: product, environment: "production" as const, ownership: "purchased" as const,
  starts_at: start, current_period_starts_at: start, current_period_ends_at: end, status: end > T0 ? "active" as const : "expired" as const,
  store_subscription_identifier: key, original_transaction_id: key, original_transaction_id_confirmed: true, price: { amount: 9.99, currency: "USD" },
});

/** RevenueDot as an Apple history import leaves it: user_apple's chain on a customer no app ever used, user_expired's on a real one. */
async function seed(env: Env) {
  const rd = new RevenueDotClient({ url: TARGET, apiKey: env.h.ids.secretKey, http: { fetch: bridge(env.h) } });
  await rd.project();
  await rd.importCustomers([
    { id: REPLAY, first_seen_at: T0 - 65 * DAY, subscriptions: [appleSub("2000000001", T0 - 5 * DAY, T0 + 25 * DAY)] },
    { id: "someone_else", first_seen_at: T0 - 400 * DAY, last_seen_platform: "iOS", last_seen_app_version: "3.0", subscriptions: [appleSub("3000000001", T0 - 400 * DAY, T0 - 35 * DAY, "pro_annual")] },
    // Restored by another app user since the switch: a lifetime purchase and an old chain that RevenueCat still puts on user_apple.
    { id: "restorer", first_seen_at: T0 - 20 * DAY, last_seen_platform: "iOS",
      subscriptions: [appleSub("5000000001", T0 - 300 * DAY, T0 - 270 * DAY)],
      purchases: [{ app_id: "app_ios", store: "app_store", product_identifier: "lifetime", environment: "production", purchased_at: T0 - 200 * DAY, store_purchase_identifier: "4000000009", status: "owned" }] },
  ]);
  return rd;
}

describe("revenuedot import owners", () => {
  it("finds each store subscription's RevenueCat customer, adopts replay customers' chains, and leaves another app user's chain alone", async () => {
    e = await setup();
    const rd = await seed(e);
    // RevenueCat's customer list leaves user_apple out: only the store id leads to it.
    e.rc.unlisted.add("user_apple");
    const apple = e.rc.model.customers.find((c) => c.id === "user_apple")!;
    apple.purchases.push({ object: "purchase", id: "purch_old_life", customer_id: "user_apple", original_customer_id: "user_apple", product_id: "prod_ios_life", purchased_at: T0 - 200 * DAY,
      revenue_in_usd: { currency: "USD", gross: 49.99, commission: 15, tax: 0, proceeds: 34.99 }, quantity: 1, status: "owned", presented_offering_id: null, entitlement_ids: ["entl_pro"],
      environment: "production", store: "app_store", store_purchase_identifier: "4000000009", ownership: "purchased", country: "US" });
    apple.subscriptions.push({ ...apple.subscriptions[0]!, id: "sub_apple_old", starts_at: T0 - 300 * DAY, current_period_starts_at: T0 - 300 * DAY, current_period_ends_at: T0 - 270 * DAY,
      ends_at: T0 - 270 * DAY, gives_access: false, status: "expired", auto_renewal_status: "will_not_renew", store_subscription_identifier: "5000000001",
      transactions: [{ ...apple.subscriptions[0]!.transactions![0]!, id: "5000000001", purchased_at: T0 - 300 * DAY, expiration_date: T0 - 270 * DAY, effective_expiration_date: T0 - 270 * DAY }] });
    const appsBefore = await e.h.db.select().from(schema.apps);
    const subsBefore = (await e.h.db.select().from(schema.subscriptions)).length;
    const salesBefore = (await e.h.db.select().from(schema.transactions)).length;
    const rc = new RevenueCatClient({ apiKey: RC_KEY, projectId: PROJECT, baseUrl: e.rc.url, http: { sleep: async () => {} } });
    const owners = await findOwners(rc, rd, { accessSince: null });
    expect(owners).toMatchObject({ chains: 3, same: 0, adopted: 1, unknown: 0, ids: ["user_apple"] });
    expect(owners.conflicts).toEqual([
      { chain: "3000000001", revenuedot: ["someone_else"], revenuecat: "user_expired" },
      { chain: "5000000001", revenuedot: ["restorer"], revenuecat: "user_apple" },
    ]);
    expect(formatOwners(owners)).toContain("RevenueCat customers to import: 1");

    // The window keeps only chains with access since then: user_expired's ended 35 days ago.
    expect((await findOwners(rc, rd, { accessSince: T0 - 30 * DAY })).chains).toBe(1);

    await e.run({ ids: owners.ids, keepStored: true, catalogReadOnly: true });
    const [sub] = await e.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.storeKey, "2000000001"));
    const aliases = (await e.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.customerId, sub!.customerId))).map((a) => a.appUserId);
    expect(aliases).toContain("user_apple");
    const attrs = await e.h.db.select().from(schema.customerAttributes).where(eq(schema.customerAttributes.customerId, sub!.customerId));
    expect(attrs.find((a) => a.key === "$email")?.value).toBe("apple@example.com");
    // The other customer keeps its chain, and nothing was announced.
    const [other] = await e.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.storeKey, "3000000001"));
    const otherIds = (await e.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.customerId, other!.customerId))).map((a) => a.appUserId);
    expect(otherIds).toEqual(["someone_else"]);
    // What another app user restored stays theirs, in or out of the window: the old chain and the lifetime purchase.
    const holder = async (rows: { customerId: string }[]) => (await e!.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.customerId, rows[0]!.customerId))).map((a) => a.appUserId);
    expect(await holder(await e.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.storeKey, "5000000001")))).toEqual(["restorer"]);
    expect(await holder(await e.h.db.select().from(schema.nonSubscriptions).where(eq(schema.nonSubscriptions.storeTransactionId, "4000000009")))).toEqual(["restorer"]);
    expect(await e.h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    // The catalog and SDK keys are only read: nothing created, no key replaced. No subscription or sale is added either:
    // RevenueDot's own rows stand, and the replay customer's revenue came over with it.
    expect(await e.h.db.select().from(schema.apps)).toEqual(appsBefore);
    expect((await e.h.db.select().from(schema.subscriptions)).length).toBe(subsBefore);
    expect((await e.h.db.select().from(schema.transactions)).length).toBe(salesBefore);
    const sales = await e.h.db.select().from(schema.transactions).where(eq(schema.transactions.storeTransactionId, "2000000001"));
    expect(sales.every((t) => t.customerId === sub!.customerId)).toBe(true);
    expect(aliases).toContain(REPLAY);

    // Run again: every chain is now held by its RevenueCat customer, and the import changes nothing more.
    const again = await findOwners(rc, rd, { accessSince: null });
    expect(again).toMatchObject({ same: 1, adopted: 0, ids: ["user_apple"] });
    expect(again.conflicts).toHaveLength(2);
    // A refund RevenueDot recorded since (RevenueCat never heard of it) survives a second import: stored state wins.
    const refundedAt = new Date(T0 - DAY);
    await e.h.db.update(schema.subscriptions).set({ refundedAt, unsubscribeDetectedAt: refundedAt }).where(eq(schema.subscriptions.storeKey, "2000000001"));
    await e.run({ ids: again.ids, keepStored: true, catalogReadOnly: true });
    const [kept] = await e.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.storeKey, "2000000001"));
    expect([kept!.refundedAt, kept!.unsubscribeDetectedAt]).toEqual([refundedAt, refundedAt]);
  });

  it("searches App Store chains by original and latest transaction id, Google Play chains by order ids", () => {
    const base = { id: "sub1", product_identifier: "p", access_ends_at: null, customer_id: "c", app_user_ids: [], owner_seen_in_app: false };
    expect(searchIds({ ...base, store: "app_store", store_key: "2000000001", original_transaction_id: "2000000001", store_transaction_id: "2000000003" })).toEqual(["2000000001", "2000000003"]);
    expect(searchIds({ ...base, store: "play_store", store_key: "tok_play_1", original_transaction_id: "GPA.1", store_transaction_id: "GPA.1..2" })).toEqual(["GPA.1", "GPA.1..2"]);
  });

  it("runs from the command line: --dry-run reports and writes nothing", async () => {
    e = await setup();
    await seed(e);
    const out: string[] = [];
    const code = await main(["import", "owners", "--rc-project", PROJECT, "--rc-url", e.rc.url, "--to", TARGET, "--all", "--dry-run"], {
      out: (s) => out.push(s), err: () => {}, env: { REVENUECAT_API_KEY: RC_KEY, REVENUEDOT_API_KEY: e.h.ids.secretKey },
      http: { sleep: async () => {} }, targetHttp: { fetch: bridge(e.h) },
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("1 held here by a customer no app ever used");
    expect(out.join("\n")).toContain("Dry run: nothing was written to RevenueDot.");
    const [sub] = await e.h.db.select().from(schema.subscriptions).where(eq(schema.subscriptions.storeKey, "2000000001"));
    const aliases = (await e.h.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.customerId, sub!.customerId))).map((a) => a.appUserId);
    expect(aliases).toEqual([REPLAY]);
  });
});
