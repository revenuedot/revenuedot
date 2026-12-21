import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc, eq, inArray } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { Deps } from "../src/context.js";
import { createSecretKey } from "../src/services/auth.js";
import { reconcileAppleSubscriptions } from "../src/services/apple-history.js";
import { importAppleTransactions } from "../src/services/apple-transactions.js";
import { HISTORY_SOURCE } from "../src/services/purchases.js";
import { IMPORT_PENDING, REPLAY_PENDING, settleOrphanedPending } from "../src/services/expiration.js";
import { withStoreSecrets } from "../src/services/store-secrets.js";
import { tick } from "../src/services/tick.js";
import { defaultStores } from "../src/stores/index.js";
import { createAppleStore, setAppleRootsForTesting } from "../src/stores/apple/index.js";
import type { FetchFn } from "../src/stores/apple/api.js";
import type { AppleRenewalInfo, AppleTransaction } from "../src/stores/apple/map.js";
import { APP_ID, DAY, T0, appleHarness, makeP8, makePki, notificationBody, renewalInfo, signJws, transaction, type AppleHarness, type Pki } from "./apple-fixtures.js";
import { TEST_ENCRYPTION_KEY } from "./store-secret-helpers.js";

let pki: Pki;
let p8: string;
let h: AppleHarness | undefined;
beforeAll(async () => { pki = await makePki(); p8 = await makeP8(); setAppleRootsForTesting([pki.rootPem]); });
afterAll(() => setAppleRootsForTesting(null));
afterEach(async () => { await h?.close(); h = undefined; });

const creds = () => ({ subscription_key_id: "KEY123", subscription_key_issuer: "issuer-1", subscription_private_key: p8 });
const NOW = T0 + 100 * DAY;

/** An annual subscriber since 400 days before T0, last billed 35 days before T0 (outside Apple's 180 days at NOW). */
const y1 = transaction({ transactionId: "7000000001", productId: "pro_annual", originalPurchaseDate: T0 - 400 * DAY, purchaseDate: T0 - 400 * DAY, expiresDate: T0 - 35 * DAY, price: 39990, signedDate: T0 - 400 * DAY });
const y2 = transaction({ transactionId: "7000000002", originalTransactionId: "7000000001", productId: "pro_annual", originalPurchaseDate: T0 - 400 * DAY, purchaseDate: T0 - 35 * DAY, expiresDate: T0 + 330 * DAY, price: 39990, signedDate: T0 - 35 * DAY });
/** Another, long-ended chain of the same Apple account: not asked for, so not imported. */
const z1 = transaction({ transactionId: "7100000001", productId: "pro_monthly", purchaseDate: T0 - 500 * DAY, originalPurchaseDate: T0 - 500 * DAY, expiresDate: T0 - 470 * DAY, signedDate: T0 - 500 * DAY });

interface Account { txs: AppleTransaction[]; status?: Record<string, { status: number; renewal?: AppleRenewalInfo | null; last?: AppleTransaction }> }

/** A mock App Store Server API: each account's history (any of its transaction ids finds it, 2 per page) and statuses. */
function mockApple(accounts: Account[], o: { rateLimit?: string[] } = {}) {
  const calls: string[] = [];
  const fetchFn: FetchFn = async (url) => {
    const u = new URL(url);
    calls.push(u.pathname + u.search);
    const id = decodeURIComponent(u.pathname.split("/").pop()!);
    if (o.rateLimit?.includes(id)) return new Response("{}", { status: 429, headers: { "retry-after": "60" } });
    const acct = accounts.find((a) => a.txs.some((t) => t.transactionId === id || t.originalTransactionId === id));
    if (!acct) return new Response(JSON.stringify({ errorCode: 4040010, errorMessage: "Transaction id not found." }), { status: 404 });
    if (u.pathname.startsWith("/inApps/v2/history/")) {
      const start = Number(u.searchParams.get("revision") ?? 0);
      const signed = await Promise.all(acct.txs.slice(start, start + 2).map((t) => signJws(t, pki)));
      return Response.json({ signedTransactions: signed, hasMore: start + 2 < acct.txs.length, revision: String(start + 2) });
    }
    if (u.pathname.startsWith("/inApps/v1/subscriptions/")) {
      const lastTransactions = await Promise.all(Object.entries(acct.status ?? {}).map(async ([original, s]) => {
        const last = s.last ?? acct.txs.filter((t) => t.originalTransactionId === original).sort((a, b) => b.purchaseDate - a.purchaseDate)[0]!;
        // Apple signs the status at the time of the request.
        return { originalTransactionId: original, status: s.status, signedTransactionInfo: await signJws({ ...last, signedDate: NOW }, pki),
          ...(s.renewal === null ? {} : { signedRenewalInfo: await signJws({ ...(s.renewal ?? renewalInfo({ originalTransactionId: original, productId: last.productId, autoRenewProductId: last.productId })), signedDate: NOW }, pki) }) };
      }));
      return Response.json({ data: [{ subscriptionGroupIdentifier: "g1", lastTransactions }] });
    }
    return new Response("{}", { status: 404 });
  };
  return { fetch: fetchFn, calls };
}

const depsOf = (harness: AppleHarness, fetchFn: FetchFn): Deps => ({
  db: harness.db, now: harness.now, stores: { ...defaultStores(), app_store: createAppleStore({ fetch: fetchFn, now: harness.now }) },
  encryptionKey: TEST_ENCRYPTION_KEY, fetch: fetchFn as unknown as typeof fetch,
}) as Deps;

const appRow = async (harness: AppleHarness, deps: Deps) => withStoreSecrets(deps, (await harness.db.select().from(schema.apps).where(eq(schema.apps.id, APP_ID)))[0]!);
const subs = (harness: AppleHarness) => harness.db.select().from(schema.subscriptions).orderBy(asc(schema.subscriptions.storeKey));
const txns = (harness: AppleHarness) => harness.db.select().from(schema.transactions).orderBy(asc(schema.transactions.purchasedAt));
const aliasesOf = async (harness: AppleHarness, customerId: string) =>
  (await harness.db.select().from(schema.customerAliases).where(eq(schema.customerAliases.customerId, customerId))).map((a) => a.appUserId).sort();
async function withHook(harness: AppleHarness) {
  await harness.db.insert(schema.webhooks).values({ id: "wh1", projectId: "proj1", name: "Hook", url: "https://hooks.example.com/rd", signingSecret: "whsec_x", environment: "both" });
}

describe("importing App Store purchases by transaction id", () => {
  it("creates a subscriber Apple's 180 days miss, on the named customer, with every sale, quietly; a second run changes nothing", async () => {
    const mock = mockApple([{ txs: [z1, y1, y2], status: { "7000000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);

    const [r] = await importAppleTransactions(deps, app, [{ transaction_id: "7000000002", app_user_id: "user-42" }]);
    expect(r).toMatchObject({ status: "created", original_transaction_id: "7000000001", product_identifier: "pro_annual", app_user_id: "user-42", active: true, expires_at: T0 + 330 * DAY, sales_added: 1 });

    const s = await subs(h);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ storeKey: "7000000001", storeTransactionId: "7000000002", expiredEventAt: null, customerId: r!.customer_id });
    expect(s[0]!.expiresDate?.getTime()).toBe(T0 + 330 * DAY);
    expect(await aliasesOf(h, r!.customer_id!)).toEqual(["user-42"]);
    // The first year's sale and the renewal, as history; the other chain of the account is not touched.
    expect((await txns(h)).map((t) => [t.storeTransactionId, t.kind, t.source, t.revenueUsd])).toEqual([
      ["7000000001", "purchase", HISTORY_SOURCE, 39.99],
      ["7000000002", "renewal", HISTORY_SOURCE, 39.99],
    ]);
    const [c] = await h.db.select().from(schema.customers);
    expect(c!.firstSeen.getTime()).toBe(T0 - 400 * DAY);
    expect(c!.lastSeen.getTime()).toBeLessThan(NOW);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    const events = (await h.db.select().from(schema.events)).length;

    // A minute later Apple signs the same state anew: nothing changed.
    h.setNow(NOW + 60_000);
    const [again] = await importAppleTransactions(deps, app, [{ transaction_id: "7000000001", app_user_id: "user-42" }]);
    expect(again).toMatchObject({ status: "unchanged", sales_added: 0, customer_id: r!.customer_id });
    expect(await txns(h)).toHaveLength(2);
    expect((await h.db.select().from(schema.events)).length).toBe(events);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("moves a chain off an anonymous customer no app used onto the named one, and keeps a real customer's chain", async () => {
    const other = transaction({ transactionId: "7200000002", originalTransactionId: "7200000001", productId: "pro_annual", originalPurchaseDate: T0 - 300 * DAY, purchaseDate: T0 - 20 * DAY, expiresDate: T0 + 345 * DAY, signedDate: T0 - 20 * DAY });
    const mock = mockApple([
      { txs: [y1, y2], status: { "7000000001": { status: 1 } } },
      { txs: [other], status: { "7200000001": { status: 1 } } },
    ]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);
    // Without an app user id (as the history replay does): a new anonymous customer.
    const [first] = await importAppleTransactions(deps, app, [{ transaction_id: "7000000002" }, { transaction_id: "7200000002" }]);
    expect(first!.app_user_id).toMatch(/^\$RCAnonymousID:/);

    // RevenueCat's anonymous id for the subscriber: the unused anonymous customer is merged into it.
    const [moved] = await importAppleTransactions(deps, app, [{ transaction_id: "7000000002", app_user_id: "$RCAnonymousID:rc1" }]);
    expect(moved).toMatchObject({ status: "updated", app_user_id: "$RCAnonymousID:rc1" });
    expect(await aliasesOf(h, moved!.customer_id!)).toContain("$RCAnonymousID:rc1");
    expect(await h.db.select().from(schema.customers)).toHaveLength(2);

    // A customer an app has used keeps its chain, whatever another system says.
    const owner = (await subs(h)).find((x) => x.storeKey === "7200000001")!.customerId;
    await h.db.update(schema.customers).set({ lastSeenSdkVersion: "5.10.0", lastSeenPlatform: "iOS" }).where(eq(schema.customers.id, owner));
    const [kept] = await importAppleTransactions(deps, app, [{ transaction_id: "7200000001", app_user_id: "$RCAnonymousID:rc2" }]);
    expect(kept).toMatchObject({ status: "unchanged", customer_id: owner });
    expect(await aliasesOf(h, owner)).not.toContain("$RCAnonymousID:rc2");
    // Not even for a signed-in id: a merge cannot be undone.
    const [still] = await importAppleTransactions(deps, app, [{ transaction_id: "7200000001", app_user_id: "user-99" }]);
    expect(still).toMatchObject({ status: "unchanged", customer_id: owner });
    expect(await aliasesOf(h, owner)).not.toContain("user-99");
    expect(await h.db.select().from(schema.customers)).toHaveLength(2);
  });

  it("records an ended chain's expiration quietly and saves a grace period with its billing issue", async () => {
    const e1 = transaction({ transactionId: "7300000001", productId: "pro_monthly", purchaseDate: T0 + 20 * DAY, originalPurchaseDate: T0 + 20 * DAY, expiresDate: T0 + 50 * DAY, signedDate: T0 + 20 * DAY });
    const g1 = transaction({ transactionId: "7400000001", productId: "pro_annual", purchaseDate: NOW - 367 * DAY, originalPurchaseDate: NOW - 367 * DAY, expiresDate: NOW - 2 * DAY, signedDate: NOW - 367 * DAY });
    const mock = mockApple([
      { txs: [e1], status: { "7300000001": { status: 2, renewal: renewalInfo({ originalTransactionId: "7300000001", autoRenewStatus: 0, expirationIntent: 1 }) } } },
      { txs: [g1], status: { "7400000001": { status: 4, renewal: renewalInfo({ originalTransactionId: "7400000001", productId: "pro_annual", autoRenewProductId: "pro_annual", isInBillingRetryPeriod: true, gracePeriodExpiresDate: NOW + 5 * DAY }) } } },
    ]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const res = await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "7300000001", app_user_id: "u-ended" }, { transaction_id: "7400000001", app_user_id: "u-grace" }]);
    expect(res.map((r) => [r.status, r.active, r.expires_at])).toEqual([["created", false, T0 + 50 * DAY], ["created", true, NOW + 5 * DAY]]);
    const [ended, grace] = await subs(h);
    expect(ended!.expiredEventAt?.getTime()).toBe(T0 + 50 * DAY);
    expect(grace!.expiredEventAt).toBeNull();
    expect(grace!.gracePeriodExpiresDate?.getTime()).toBe(NOW + 5 * DAY);
    expect(grace!.billingIssuesDetectedAt).not.toBeNull();
    const ev = await h.db.select().from(schema.events);
    expect(ev.filter((e) => e.type === "EXPIRATION").map((e) => (e.payload as any).event.original_transaction_id)).toEqual(["7300000001"]);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("puts a purchase on the app's upper-case user id when Apple's token is the same UUID in lower case", async () => {
    const UPPER = "5A1C2A52-6F4E-4A8E-9F0E-0B8A5B1A7C22";
    const t1 = transaction({ transactionId: "7700000001", productId: "pro_annual", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 20 * DAY, expiresDate: NOW + 345 * DAY, signedDate: NOW - 20 * DAY, appAccountToken: UPPER.toLowerCase() });
    const mock = mockApple([{ txs: [t1], status: { "7700000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    await h.customerInfo(UPPER);
    const deps = depsOf(h, mock.fetch);
    const [r] = await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "7700000001" }]);
    expect(r).toMatchObject({ status: "created", app_user_id: UPPER });
    expect((await h.db.select().from(schema.customerAliases)).map((a) => a.appUserId)).toEqual([UPPER]);
  });

  it("reports unknown ids, and stops at Apple's rate limit with the rest marked to try again", async () => {
    const mock = mockApple([{ txs: [y1, y2], status: { "7000000001": { status: 1 } } }], { rateLimit: ["7500000001"] });
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);
    const [unknown] = await importAppleTransactions(deps, app, [{ transaction_id: "7999999999" }]);
    expect(unknown).toMatchObject({ status: "not_found", retryable: false });
    const res = await importAppleTransactions(deps, app, [{ transaction_id: "7500000001", app_user_id: "a" }, { transaction_id: "7000000002", app_user_id: "a" }]);
    expect(res.map((r) => [r.transaction_id, r.status, r.retryable])).toEqual([["7500000001", "failed", true], ["7000000002", "failed", true]]);
    expect(await subs(h)).toEqual([]);
  });
});

describe("what Apple may still announce: a period it billed within its retry window, a recent refund", () => {
  it("applies a renewal billed within Apple's retry window live, so its notification adds nothing", async () => {
    const w2 = transaction({ transactionId: "7600000002", originalTransactionId: "7600000001", productId: "pro_annual", originalPurchaseDate: NOW - 365 * DAY - 3 * DAY, purchaseDate: NOW - 3 * DAY, expiresDate: NOW + 362 * DAY, signedDate: NOW - 3 * DAY });
    const w1 = transaction({ transactionId: "7600000001", productId: "pro_annual", originalPurchaseDate: NOW - 368 * DAY, purchaseDate: NOW - 368 * DAY, expiresDate: NOW - 3 * DAY, signedDate: NOW - 368 * DAY });
    const acct: Account = { txs: [w1], status: { "7600000001": { status: 1 } } };
    const mock = mockApple([acct]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - 4 * DAY);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);
    await importAppleTransactions(deps, app, [{ transaction_id: "7600000001", app_user_id: "u-w" }]);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    // Apple renewed it 3 days ago and the notification has not been applied yet.
    acct.txs.push(w2);
    h.setNow(NOW);
    const [r] = await importAppleTransactions(deps, app, [{ transaction_id: "7600000001", app_user_id: "u-w" }]);
    expect(r).toMatchObject({ status: "updated", active: true, expires_at: NOW + 362 * DAY });
    const renewal = (await h.db.select().from(schema.events)).find((e) => e.type === "RENEWAL");
    expect(renewal).toBeTruthy();
    expect((await h.db.select().from(schema.webhookDeliveries)).some((d) => d.eventId === renewal!.id)).toBe(true);
    expect((await txns(h)).find((x) => x.storeTransactionId === "7600000002")!.source).not.toBe(HISTORY_SOURCE);
    const deliveries = (await h.db.select().from(schema.webhookDeliveries)).length;
    const body = await notificationBody(pki, "DID_RENEW", undefined, w2, renewalInfo({ originalTransactionId: "7600000001", productId: "pro_annual", autoRenewProductId: "pro_annual" }), { signedDate: NOW - 3 * DAY + 1000 });
    expect((await h.notify(body)).status).toBe(200);
    expect((await h.db.select().from(schema.webhookDeliveries)).length).toBe(deliveries);
  });

  it("keeps when the stored chain's auto-renew was turned off", async () => {
    const off = renewalInfo({ originalTransactionId: "7000000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0 });
    const mock = mockApple([{ txs: [y1, y2], status: { "7000000001": { status: 1, renewal: off } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);
    await importAppleTransactions(deps, app, [{ transaction_id: "7000000002", app_user_id: "user-42" }]);
    const first = (await subs(h))[0]!.unsubscribeDetectedAt;
    expect(first).not.toBeNull();
    h.setNow(NOW + 5 * DAY);
    const [again] = await importAppleTransactions(deps, app, [{ transaction_id: "7000000002", app_user_id: "user-42" }]);
    expect(again!.status).toBe("unchanged");
    expect((await subs(h))[0]!.unsubscribeDetectedAt).toEqual(first);
  });

  it("keeps the detection times of a chain a migration import keyed by a later transaction id", async () => {
    const off = renewalInfo({ originalTransactionId: "7000000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0 });
    const mock = mockApple([{ txs: [y1, y2], status: { "7000000001": { status: 1, renewal: off } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const detected = new Date(T0 - 10 * DAY);
    await h.db.insert(schema.customers).values({ id: "cus_rc", projectId: "proj1", originalAppUserId: "user-42", firstSeen: new Date(T0 - 400 * DAY), lastSeen: new Date(T0 - 10 * DAY) });
    await h.db.insert(schema.customerAliases).values({ projectId: "proj1", appUserId: "user-42", customerId: "cus_rc" });
    await h.db.insert(schema.subscriptions).values({ id: "sub_rc", projectId: "proj1", customerId: "cus_rc", appId: APP_ID, store: "app_store", storeKey: "7000000002",
      productIdentifier: "pro_annual", isSandbox: false, purchaseDate: new Date(T0 - 35 * DAY), originalPurchaseDate: new Date(T0 - 400 * DAY), expiresDate: new Date(T0 + 330 * DAY),
      periodType: "normal", storeTransactionId: "7000000002", unsubscribeDetectedAt: detected, updatedAt: new Date(T0 - 10 * DAY) });
    const [r] = await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "7000000002", app_user_id: "user-42" }]);
    expect(r).toMatchObject({ customer_id: "cus_rc", original_transaction_id: "7000000001" });
    const [row] = await subs(h);
    expect(row).toMatchObject({ id: "sub_rc", storeKey: "7000000001" });
    expect(row!.unsubscribeDetectedAt).toEqual(detected);
  });

  it("settles what a failed history import left pending first, so a long-ended chain is not announced now", async () => {
    const m1 = transaction({ transactionId: "7700000001", productId: "pro_monthly", purchaseDate: NOW - 190 * DAY, originalPurchaseDate: NOW - 190 * DAY, expiresDate: NOW - 160 * DAY, signedDate: NOW - 190 * DAY });
    const mock = mockApple([{ txs: [m1], status: { "7700000001": { status: 2, renewal: renewalInfo({ originalTransactionId: "7700000001", autoRenewStatus: 0 }) } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const app = await appRow(h, deps);
    await importAppleTransactions(deps, app, [{ transaction_id: "7700000001", app_user_id: "u-m" }]);
    const [row] = await subs(h);
    // As a replay that failed before it could settle the chain would leave it.
    await h.db.update(schema.subscriptions).set({ expiredEventAt: REPLAY_PENDING }).where(eq(schema.subscriptions.id, row!.id));
    await h.db.delete(schema.events);
    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_f", projectId: "proj1", appId: APP_ID, trigger: "api", status: "failed", startDate: new Date(NOW - 180 * DAY), endDate: new Date(NOW - DAY), nextAttemptAt: new Date(NOW - DAY) });
    const [r] = await importAppleTransactions(deps, app, [{ transaction_id: "7700000001", app_user_id: "u-m" }]);
    expect(r!.active).toBe(false);
    expect((await subs(h))[0]!.expiredEventAt?.getTime()).toBe(NOW - 160 * DAY);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const exp = (await h.db.select().from(schema.events)).filter((e) => e.type === "EXPIRATION");
    expect(exp.map((e) => e.eventTimestampMs)).toEqual([NOW - 160 * DAY]);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("leaves an import's own mark to the import, and settles one a failed import left after 10 minutes", async () => {
    const mock = mockApple([{ txs: [y1, y2], status: { "7000000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "7000000002" }]);
    const [row] = await subs(h);
    // As if the import had stopped between its write and its settle.
    await h.db.update(schema.subscriptions).set({ expiredEventAt: IMPORT_PENDING, updatedAt: new Date() }).where(eq(schema.subscriptions.id, row!.id));
    await settleOrphanedPending(h.db);
    expect((await subs(h))[0]!.expiredEventAt).toEqual(IMPORT_PENDING);
    await h.db.update(schema.subscriptions).set({ updatedAt: new Date(Date.now() - 11 * 60_000) }).where(eq(schema.subscriptions.id, row!.id));
    await settleOrphanedPending(h.db);
    // Still running: back to the expiry sweep.
    expect((await subs(h))[0]!.expiredEventAt).toBeNull();
  });
});

describe("POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_transactions", () => {
  const post = async (harness: AppleHarness, body: unknown) => {
    const { key } = await createSecretKey(harness.db, "proj1", "import");
    return harness.request(`/v2/projects/proj1/apps/${APP_ID}/actions/import_apple_transactions`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  };

  it("imports and counts, refuses bad ids, and waits for a running history import", async () => {
    const mock = mockApple([{ txs: [y1, y2], status: { "7000000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const ok = await post(h, { transactions: [{ transaction_id: "7000000002", app_user_id: "user-42" }, { transaction_id: "7999999999" }] });
    expect(ok.status).toBe(200);
    const body = await ok.json() as any;
    expect(body).toMatchObject({ object: "apple_transaction_import", app_id: APP_ID, environment: "production", counts: { created: 1, not_found: 1, updated: 0, unchanged: 0, failed: 0 } });
    expect(body.items[0]).toMatchObject({ transaction_id: "7000000002", app_user_id: "user-42", status: "created" });

    expect((await post(h, { transactions: [{ transaction_id: "abc" }] })).status).toBe(400);
    expect((await post(h, { transactions: [] })).status).toBe(400);

    await h.db.insert(schema.appleHistoryImports).values({ id: "ahi_1", projectId: "proj1", appId: APP_ID, trigger: "api", startDate: new Date(NOW - 180 * DAY), endDate: new Date(NOW), nextAttemptAt: new Date(NOW) });
    expect((await post(h, { transactions: [{ transaction_id: "7000000002" }] })).status).toBe(409);
  });

  it("needs the app's In-App Purchase key", async () => {
    h = await appleHarness({ credentials: {} });
    const res = await post(h, { transactions: [{ transaction_id: "7000000002" }] });
    expect(res.status).toBe(422);
  });
});

describe("App Store reconcile of chains an import wrote after their period ended", () => {
  const HOUR = 3_600_000;
  /** A RevenueCat migration import (no store version) of one App Store chain, run at the harness's now. */
  async function rcImport(harness: AppleHarness, user: string, t: AppleTransaction, o: { autoRenew?: boolean; billingIssue?: boolean } = {}) {
    const { key } = await createSecretKey(harness.db, "proj1", "import");
    const res = await harness.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: user, first_seen_at: t.originalPurchaseDate, last_seen_at: t.purchaseDate,
      subscriptions: [{ source_id: `sub_rc_${t.transactionId}`, app_id: APP_ID, store: "app_store", product_identifier: t.productId, environment: "production",
        starts_at: t.originalPurchaseDate, current_period_starts_at: t.purchaseDate, current_period_ends_at: t.expiresDate, status: "expired",
        auto_renewal_status: o.autoRenew === false ? "will_not_renew" : "will_renew", ...(o.billingIssue ? { billing_issues_detected_at: t.expiresDate } : {}),
        store_subscription_identifier: t.originalTransactionId, original_transaction_id: t.originalTransactionId, price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: t.transactionId, purchased_at: t.purchaseDate, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
  }
  const appleReads = (calls: string[]) => calls.filter((c) => c.startsWith("/inApps/")).length;

  it("reads it from Apple once, quietly, with the periods it missed in the sales ledger", async () => {
    // Billed monthly; the import (run 20 days after the period it has ended) never saw the renewal Apple billed then.
    const m1 = transaction({ transactionId: "8100000001", purchaseDate: NOW - 50 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW - 20 * DAY, signedDate: NOW - 50 * DAY });
    const m2 = transaction({ transactionId: "8100000002", originalTransactionId: "8100000001", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW + 10 * DAY, signedDate: NOW - 20 * DAY });
    const mock = mockApple([{ txs: [m1, m2], status: { "8100000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - HOUR);
    await rcImport(h, "user-m", m1);
    const deps = depsOf(h, mock.fetch);
    h.setNow(NOW);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 1, changed: 1 });
    const [s] = await subs(h);
    expect(s).toMatchObject({ storeTransactionId: "8100000002", expiresDate: new Date(NOW + 10 * DAY), expiredEventAt: null });
    expect((await txns(h)).find((x) => x.storeTransactionId === "8100000002")!.source).toBe(HISTORY_SOURCE);
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "RENEWAL")).toHaveLength(1);
    expect((await h.customerInfo("user-m")).subscriber.entitlements.pro?.expires_date).toBe(new Date(NOW + 10 * DAY).toISOString().replace(/\.\d{3}Z$/, "Z"));
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    // Once: Apple's answer is now the chain's state.
    const reads = appleReads(mock.calls);
    h.setNow(NOW + 2 * HOUR);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 0, changed: 0 });
    expect(appleReads(mock.calls)).toBe(reads);
  });

  it("reads a chain again when recording a missed period failed, so no sale is lost", async () => {
    const m1 = transaction({ transactionId: "8150000001", purchaseDate: NOW - 50 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW - 20 * DAY, signedDate: NOW - 50 * DAY });
    const m2 = transaction({ transactionId: "8150000002", originalTransactionId: "8150000001", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW + 10 * DAY, signedDate: NOW - 20 * DAY });
    // m0: a period before the imported one, which the import never had.
    const m0 = transaction({ transactionId: "8150000000", originalTransactionId: "8150000001", purchaseDate: NOW - 80 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW - 50 * DAY, signedDate: NOW - 80 * DAY });
    const mock = mockApple([{ txs: [m0, m1, m2], status: { "8150000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW - HOUR);
    await rcImport(h, "user-x", m1);
    // The first insert into the sales ledger fails once (the database went away mid-read).
    let failOnce = true;
    const db = new Proxy(h.db, { get(target, prop, recv) {
      if (prop === "insert") return (table: unknown) => {
        if (table === schema.transactions && failOnce) { failOnce = false; throw new Error("connection lost"); }
        return target.insert(table as typeof schema.transactions);
      };
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    } });
    const deps = { ...depsOf(h, mock.fetch), db } as Deps;
    h.setNow(NOW);
    await expect(reconcileAppleSubscriptions(deps, h.now())).rejects.toThrow("connection lost");
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 1, changed: 1 });
    const ids = (await txns(h)).map((x) => x.storeTransactionId);
    expect(ids).toEqual(expect.arrayContaining(["8150000000", "8150000001", "8150000002"]));
    expect(new Set(ids).size).toBe(ids.length);
  });

  for (const via of ["reconcile", "import by transaction id"] as const) {
    it(`records Apple's refund of the stored period it moves the chain past, once (${via})`, async () => {
      // The import has period n1; Apple renewed into n2 and then refunded n1 (10 days ago, outside the live window).
      const n1 = transaction({ transactionId: "9100000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
      const n2 = transaction({ transactionId: "9100000002", originalTransactionId: "9100000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
      const refunded = { ...n1, revocationDate: NOW - 10 * DAY + HOUR, revocationReason: 0 } as AppleTransaction;
      const mock = mockApple([{ txs: [refunded, n2], status: { "9100000001": { status: 1 } } }]);
      h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
      await withHook(h);
      h.setNow(NOW - HOUR);
      await rcImport(h, "user-n", n1);
      const deps = depsOf(h, mock.fetch);
      h.setNow(NOW);
      if (via === "reconcile") expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 1, changed: 1 });
      else expect((await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9100000001" }]))[0]).toMatchObject({ status: "updated" });
      const ledger = (await txns(h)).map((x) => [x.storeTransactionId, x.kind, x.revenueUsd]);
      expect(ledger.filter(([, kind]) => kind === "refund")).toEqual([["9100000001", "refund", -9.99]]);
      expect(ledger.filter(([id]) => id === "9100000002")).toHaveLength(1);
      // Again: nothing more.
      if (via === "import by transaction id") await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9100000001" }]);
      expect((await txns(h)).length).toBe(ledger.length);
      expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    });
  }

  it("records a change Apple made to the imported period before the import as history, and a recent refund as news", async () => {
    // Apple refunded c1 20 days before the import and d1 2 days ago; the import has neither refund.
    const c1 = transaction({ transactionId: "8200000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const d1 = transaction({ transactionId: "8250000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 40 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const revoked = (t: AppleTransaction, at: number) => ({ ...t, revocationDate: at, revocationReason: 0 }) as AppleTransaction;
    const mock = mockApple([
      { txs: [revoked(c1, NOW - 20 * DAY)], status: { "8200000001": { status: 5, renewal: renewalInfo({ originalTransactionId: "8200000001", autoRenewStatus: 0 }) } } },
      { txs: [revoked(d1, NOW - 2 * DAY)], status: { "8250000001": { status: 5, renewal: renewalInfo({ originalTransactionId: "8250000001", autoRenewStatus: 0 }) } } },
    ]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - HOUR);
    await rcImport(h, "user-c", c1);
    await rcImport(h, "user-d", d1);
    const deps = depsOf(h, mock.fetch);
    h.setNow(NOW);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 2, changed: 2 });
    const [c, d] = await subs(h);
    expect(c!.refundedAt?.getTime()).toBe(NOW - 20 * DAY);
    expect(d!.refundedAt?.getTime()).toBe(NOW - 2 * DAY);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    const refunds = (await h.db.select().from(schema.events)).filter((e) => e.type === "CANCELLATION");
    const delivered = new Set((await h.db.select().from(schema.webhookDeliveries)).map((x) => x.eventId));
    const of = (id: string) => refunds.filter((e) => (e.payload as any).event.original_transaction_id === id);
    expect(of("8200000001")).toHaveLength(1);
    expect(of("8250000001")).toHaveLength(1);
    expect(delivered.has(of("8200000001")[0]!.id)).toBe(false);
    expect(delivered.has(of("8250000001")[0]!.id)).toBe(true);
  });

  it("a RevenueCat import of a period Apple already signed keeps Apple's state: its refund, trial and price", async () => {
    // Apple: a free trial that ended, and an annual period Apple refunded. Both read from Apple by transaction id first.
    const trial = transaction({ transactionId: "9300000001", productId: "pro_annual", purchaseDate: NOW - 60 * DAY, originalPurchaseDate: NOW - 60 * DAY, expiresDate: NOW - 57 * DAY, offerType: 1, offerDiscountType: "FREE_TRIAL", price: 0, signedDate: NOW - 60 * DAY });
    const paid = transaction({ transactionId: "9400000001", productId: "pro_annual", purchaseDate: NOW - 90 * DAY, originalPurchaseDate: NOW - 90 * DAY, expiresDate: NOW + 275 * DAY, price: 39990, signedDate: NOW - 90 * DAY,
      revocationDate: NOW - 80 * DAY, revocationReason: 0 });
    const mock = mockApple([
      { txs: [trial], status: { "9300000001": { status: 2, renewal: renewalInfo({ originalTransactionId: "9300000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0, expirationIntent: 1 }) } } },
      { txs: [paid], status: { "9400000001": { status: 5 } } },
    ]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const res = await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9300000001", app_user_id: "user-t" }, { transaction_id: "9400000001", app_user_id: "user-r" }]);
    expect(res.map((r) => r.status)).toEqual(["created", "created"]);
    const before = await subs(h);
    expect(before.map((s) => [s.storeKey, s.periodType, s.refundedAt?.getTime() ?? null])).toEqual([["9300000001", "trial", null], ["9400000001", "normal", NOW - 80 * DAY]]);
    const ledger = (await txns(h)).map((t) => [t.storeTransactionId, t.kind, t.revenueUsd]);

    // RevenueCat's copy of the same periods: no trial, no refund, its own price.
    h.setNow(NOW + HOUR);
    await rcImport(h, "user-t", trial);
    await rcImport(h, "user-r", paid);
    const after = await subs(h);
    for (const [i, s] of after.entries()) {
      const b = before[i]!;
      expect({ ...s, updatedAt: null }).toEqual({ ...b, updatedAt: null });
    }
    // The sales ledger Apple's read wrote (a $0 trial; a sale and its refund) is exactly as it was: no paid twin of the trial.
    expect((await txns(h)).map((t) => [t.storeTransactionId, t.kind, t.revenueUsd])).toEqual(ledger);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("a RevenueCat import still writes a period no store signed yet, and a newer one than the stored", async () => {
    const m1 = transaction({ transactionId: "9500000001", purchaseDate: NOW - 50 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW - 20 * DAY, signedDate: NOW - 50 * DAY });
    const m2 = transaction({ transactionId: "9500000002", originalTransactionId: "9500000001", purchaseDate: NOW - 20 * DAY, originalPurchaseDate: NOW - 50 * DAY, expiresDate: NOW + 10 * DAY, signedDate: NOW - 20 * DAY });
    const mock = mockApple([{ txs: [m1], status: { "9500000001": { status: 2 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    // Unsigned (an earlier RevenueCat run): a second run with other data replaces it.
    await rcImport(h, "user-n", m1, { autoRenew: false });
    await rcImport(h, "user-n", m1, { billingIssue: true });
    expect((await subs(h))[0]!.billingIssuesDetectedAt?.getTime()).toBe(NOW - 20 * DAY);
    // Signed by Apple for m1, then RevenueCat knows the newer period m2: it is written.
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9500000001" }]);
    expect((await subs(h))[0]!.storeVersion).not.toBeNull();
    await rcImport(h, "user-n", m2);
    expect((await subs(h))[0]).toMatchObject({ purchaseDate: new Date(NOW - 20 * DAY), expiresDate: new Date(NOW + 10 * DAY), storeVersion: null });
    // m2 is the import's copy, not Apple's: the next import of it (auto-renew turned off since) still applies.
    h.setNow(NOW + HOUR);
    await rcImport(h, "user-n", m2, { autoRenew: false });
    expect((await subs(h))[0]!.unsubscribeDetectedAt).not.toBeNull();
  });

  it("a RevenueCat import of a period Apple signed books the earlier sales only RevenueCat lists, once", async () => {
    const p1 = transaction({ transactionId: "9700000001", purchaseDate: NOW - 70 * DAY, originalPurchaseDate: NOW - 70 * DAY, expiresDate: NOW - 40 * DAY, signedDate: NOW - 70 * DAY });
    const p2 = transaction({ transactionId: "9700000002", originalTransactionId: "9700000001", purchaseDate: NOW - 40 * DAY, originalPurchaseDate: NOW - 70 * DAY, expiresDate: NOW - 10 * DAY, signedDate: NOW - 40 * DAY });
    const p3 = transaction({ transactionId: "9700000003", originalTransactionId: "9700000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 70 * DAY, expiresDate: NOW + 20 * DAY, signedDate: NOW - 10 * DAY });
    const mock = mockApple([{ txs: [p1, p2, p3], status: { "9700000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9700000003", app_user_id: "user-l" }]);
    // As if Apple had told RevenueDot only about the latest period (a live notification): the earlier sales are not booked.
    await h.db.delete(schema.transactions).where(inArray(schema.transactions.storeTransactionId, ["9700000001", "9700000002"]));
    const [before] = await subs(h);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const rc = (id: string) => h!.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id, first_seen_at: p1.purchaseDate, last_seen_at: p3.purchaseDate,
      subscriptions: [{ source_id: "sub_rc_l", app_id: APP_ID, store: "app_store", product_identifier: p3.productId, environment: "production",
        starts_at: p1.purchaseDate, current_period_starts_at: p3.purchaseDate, current_period_ends_at: p3.expiresDate, status: "active", auto_renewal_status: "will_renew",
        store_subscription_identifier: "9700000003", original_transaction_id: "9700000001", price: { amount: 9.99, currency: "USD" },
        transactions: [p1, p2, p3].map((t) => ({ id: t.transactionId, purchased_at: t.purchaseDate, revenue_usd: 9.99 })) }],
    }] }) });
    expect((await rc("user-l")).status).toBe(200);
    expect((await rc("user-l")).status).toBe(200);
    expect((await txns(h)).map((t) => [t.storeTransactionId, t.kind, t.revenueUsd])).toEqual([
      ["9700000001", "purchase", 9.99], ["9700000002", "renewal", 9.99], ["9700000003", "renewal", 9.99],
    ]);
    const [after] = await subs(h);
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
  });

  it("with emit_events, a RevenueCat import of a period Apple signed keeps the chain's owner and state", async () => {
    const a1 = transaction({ transactionId: "9600000001", productId: "pro_annual", purchaseDate: NOW - 90 * DAY, originalPurchaseDate: NOW - 90 * DAY, expiresDate: NOW + 275 * DAY, price: 39990, signedDate: NOW - 90 * DAY,
      revocationDate: NOW - 80 * DAY, revocationReason: 0 });
    const mock = mockApple([{ txs: [a1], status: { "9600000001": { status: 5 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "9600000001", app_user_id: "user-e" }]);
    const [before] = await subs(h);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ emit_events: true, customers: [{
      id: "user-other", first_seen_at: a1.originalPurchaseDate, last_seen_at: a1.purchaseDate,
      subscriptions: [{ source_id: "sub_rc_e", app_id: APP_ID, store: "app_store", product_identifier: a1.productId, environment: "production",
        starts_at: a1.originalPurchaseDate, current_period_starts_at: a1.purchaseDate, current_period_ends_at: a1.expiresDate, status: "active", auto_renewal_status: "will_renew",
        store_subscription_identifier: "9600000001", original_transaction_id: "9600000001", price: { amount: 9.99, currency: "USD" },
        transactions: [{ id: "9600000001", purchased_at: a1.purchaseDate, revenue_usd: 9.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    const [after] = await subs(h);
    expect({ ...after, updatedAt: null }).toEqual({ ...before, updatedAt: null });
  });

  it("leaves a failed trial Apple agrees with as it is", async () => {
    const f1 = transaction({ transactionId: "8300000001", purchaseDate: NOW - 10 * DAY, originalPurchaseDate: NOW - 10 * DAY, expiresDate: NOW - 7 * DAY, offerType: 1, signedDate: NOW - 10 * DAY });
    const mock = mockApple([{ txs: [f1], status: { "8300000001": { status: 2, renewal: renewalInfo({ originalTransactionId: "8300000001", autoRenewStatus: 0, expirationIntent: 2 }) } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - HOUR);
    await rcImport(h, "user-f", f1, { autoRenew: false, billingIssue: true });
    const before = (await h.db.select().from(schema.events)).length;
    const deps = depsOf(h, mock.fetch);
    h.setNow(NOW);
    const r = await reconcileAppleSubscriptions(deps, h.now());
    expect(r.checked).toBe(1);
    expect((await subs(h))[0]!.storeCheckedAt).toEqual(h.now());
    expect((await h.db.select().from(schema.events)).filter((e) => e.type === "RENEWAL" || e.type === "INITIAL_PURCHASE").length).toBe(0);
    expect((await h.db.select().from(schema.events)).length - before).toBeLessThanOrEqual(1);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
  });

  it("applies a renewal billed within Apple's retry window live", async () => {
    const r1 = transaction({ transactionId: "8400000001", purchaseDate: NOW - 33 * DAY, originalPurchaseDate: NOW - 33 * DAY, expiresDate: NOW - 3 * DAY, signedDate: NOW - 33 * DAY });
    const r2 = transaction({ transactionId: "8400000002", originalTransactionId: "8400000001", purchaseDate: NOW - 3 * DAY, originalPurchaseDate: NOW - 33 * DAY, expiresDate: NOW + 27 * DAY, signedDate: NOW - 3 * DAY });
    const mock = mockApple([{ txs: [r1, r2], status: { "8400000001": { status: 1 } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - HOUR);
    await rcImport(h, "user-r", r1);
    const deps = depsOf(h, mock.fetch);
    h.setNow(NOW);
    expect(await reconcileAppleSubscriptions(deps, h.now())).toEqual({ checked: 1, changed: 1 });
    const renewal = (await h.db.select().from(schema.events)).find((e) => e.type === "RENEWAL");
    expect(renewal).toBeTruthy();
    expect((await h.db.select().from(schema.webhookDeliveries)).some((d) => d.eventId === renewal!.id)).toBe(true);
    expect((await txns(h)).find((x) => x.storeTransactionId === "8400000002")!.source).not.toBe(HISTORY_SOURCE);
  });
});

describe("import by transaction id: a correction of an imported chain is no news", () => {
  it("records a refund from 2023 that a RevenueCat import lacked as history, delivered nowhere, booked once", async () => {
    const HOUR = 3_600_000;
    const y1 = transaction({ transactionId: "8900000001", productId: "pro_annual", purchaseDate: NOW - 700 * DAY, originalPurchaseDate: NOW - 700 * DAY, expiresDate: NOW - 335 * DAY, price: 39990, revocationDate: NOW - 650 * DAY, revocationReason: 0, signedDate: NOW - 650 * DAY });
    const mock = mockApple([{ txs: [y1], status: { "8900000001": { status: 5, renewal: renewalInfo({ originalTransactionId: "8900000001", productId: "pro_annual", autoRenewProductId: "pro_annual", autoRenewStatus: 0 }) } } }]);
    h = await appleHarness({ credentials: creds(), fetch: mock.fetch });
    await withHook(h);
    h.setNow(NOW - HOUR);
    const { key } = await createSecretKey(h.db, "proj1", "import");
    const res = await h.request("/v2/projects/proj1/import/customers", { method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ customers: [{
      id: "user-y", first_seen_at: y1.purchaseDate, last_seen_at: y1.purchaseDate,
      subscriptions: [{ source_id: "sub_rc_y", app_id: APP_ID, store: "app_store", product_identifier: "pro_annual", environment: "production", starts_at: y1.purchaseDate,
        current_period_starts_at: y1.purchaseDate, current_period_ends_at: NOW - 650 * DAY, status: "expired", auto_renewal_status: "will_not_renew",
        store_subscription_identifier: "8900000001", original_transaction_id: "8900000001", price: { amount: 39.99, currency: "USD" },
        transactions: [{ id: "8900000001", purchased_at: y1.purchaseDate, revenue_usd: 39.99 }] }],
    }] }) });
    expect(res.status).toBe(200);
    h.setNow(NOW);
    const deps = depsOf(h, mock.fetch);
    const [r] = await importAppleTransactions(deps, await appRow(h, deps), [{ transaction_id: "8900000001" }]);
    expect(r).toMatchObject({ status: "updated" });
    const [s] = await subs(h);
    expect(s!.refundedAt?.getTime()).toBe(NOW - 650 * DAY);
    await tick(h.db, h.now(), mock.fetch as unknown as typeof fetch);
    expect(await h.db.select().from(schema.webhookDeliveries)).toEqual([]);
    const refunds = (await txns(h)).filter((t) => t.kind === "refund");
    expect(refunds).toHaveLength(1);
  });
});

