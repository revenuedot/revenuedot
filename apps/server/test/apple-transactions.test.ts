import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { Deps } from "../src/context.js";
import { createSecretKey } from "../src/services/auth.js";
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

describe("what Apple may still announce is news", () => {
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
