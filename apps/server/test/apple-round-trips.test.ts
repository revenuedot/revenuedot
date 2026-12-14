// Guards the number of sequential round trips on the two App Store paths that must answer fast (issues #209, #211):
// a receipt post for a customer with a long history and a resubscribe notification. On RevenueDot Cloud each database
// query costs one round trip to Postgres (about 30 ms from the Worker's placement, cloudflare.config.ts), and Apple
// gives up on a notification after a few seconds. A change that adds queries per transaction or per page fails here.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { setAppleRootsForTesting } from "../src/stores/apple/index.js";
import type { FetchFn } from "../src/stores/apple/api.js";
import {
  DAY, appleHarness, makeP8, makePki, notificationBody, renewalInfo, signJws, transaction, type AppleHarness, type Pki,
} from "./apple-fixtures.js";

let pki: Pki;
let h: AppleHarness | undefined;
beforeAll(async () => { pki = await makePki(); setAppleRootsForTesting([pki.rootPem]); });
afterAll(() => setAppleRootsForTesting(null));
afterEach(async () => { await h?.close(); h = undefined; });

/** Records every SQL statement the harness's database runs (drizzle's logger, on PGlite and on real Postgres). */
function countQueries(db: unknown): string[] {
  const log: string[] = [];
  const session = (db as { session: { logger: unknown; options?: { logger?: unknown } } }).session;
  session.logger = { logQuery: (q: string) => log.push(q) };
  return log;
}

const WEEK = 7 * DAY;
const T = Date.parse("2026-09-01T12:00:00Z");

/** 167 transactions like the sandbox account in #209: a weekly chain renewed 160 times and 7 one-time purchases. */
function history() {
  const txs = [];
  for (let i = 0; i < 160; i++) {
    txs.push(transaction({ transactionId: String(2000000001 + i), originalTransactionId: "2000000001", purchaseDate: T + i * WEEK, originalPurchaseDate: T, expiresDate: T + (i + 1) * WEEK, signedDate: T + i * WEEK, environment: "Sandbox" }));
  }
  for (let i = 0; i < 7; i++) {
    txs.push(transaction({ transactionId: String(3000000001 + i), productId: i === 0 ? "lifetime" : "coins_100", type: i === 0 ? "Non-Consumable" : "Consumable", expiresDate: undefined, purchaseDate: T + i * DAY, originalPurchaseDate: T + i * DAY, environment: "Sandbox" }));
  }
  return txs.sort((a, b) => a.purchaseDate - b.purchaseDate);
}

describe("round trips on the App Store paths", () => {
  it("a receipt with 167 history transactions: 9 history pages and 1 status call to Apple, a bounded number of queries", async () => {
    const txs = history();
    const signed = await Promise.all(txs.map((t) => signJws(t, pki)));
    const last = txs.filter((t) => t.originalTransactionId === "2000000001").at(-1)!;
    const statuses = { data: [{ lastTransactions: [{ originalTransactionId: "2000000001", status: 1, signedTransactionInfo: await signJws(last, pki), signedRenewalInfo: await signJws(renewalInfo({ signedDate: last.signedDate }), pki) }] }] };
    const apple: string[] = [];
    // Apple's page size: 20 transactions.
    const fetchFn: FetchFn = async (url) => {
      const u = new URL(url);
      apple.push(u.pathname);
      if (u.pathname.startsWith("/inApps/v2/history/")) {
        const start = Number(u.searchParams.get("revision") ?? 0);
        return Response.json({ signedTransactions: signed.slice(start, start + 20), hasMore: start + 20 < signed.length, revision: String(start + 20) });
      }
      if (u.pathname.startsWith("/inApps/v1/subscriptions/")) return Response.json(statuses);
      return new Response("{}", { status: 404 });
    };
    h = await appleHarness({ credentials: { key_id: "KEY123", issuer_id: "issuer-uuid", private_key: await makeP8() }, fetch: fetchFn });
    h.setNow(last.purchaseDate + 60_000);
    const queries = countQueries(h.db);

    const first = await h.postReceipt("user1", signed.at(-1)!);
    expect(first.status).toBe(200);
    expect((await first.json()).subscriber.entitlements.pro).toBeTruthy();
    expect(apple.filter((p) => p.startsWith("/inApps/v2/history/"))).toHaveLength(9);
    expect(apple.filter((p) => p.startsWith("/inApps/v1/subscriptions/"))).toHaveLength(1);
    // A new customer with 8 purchases (one chain, 7 one-time purchases) and their 8 events: 135 queries today.
    expect(queries.length).toBeLessThanOrEqual(150);

    // A restore of the same history: nothing changed, so far fewer queries (49 today).
    queries.length = 0;
    expect((await h.postReceipt("user1", signed.at(-1)!)).status).toBe(200);
    expect(queries.length).toBeLessThanOrEqual(60);
  });

  it("a resubscribe notification is acknowledged after a bounded number of queries", async () => {
    h = await appleHarness();
    const lapsed = transaction({ environment: "Sandbox" });
    expect((await h.postReceipt("user1", await signJws(lapsed, pki))).status).toBe(200);
    const back = transaction({ transactionId: "2000000002", originalTransactionId: "2000000001", purchaseDate: lapsed.expiresDate! + DAY, expiresDate: lapsed.expiresDate! + DAY + 30 * DAY, signedDate: lapsed.expiresDate! + DAY, environment: "Sandbox" });
    h.setNow(back.purchaseDate + 1000);
    const body = await notificationBody(pki, "SUBSCRIBED", "RESUBSCRIBE", back, renewalInfo({ signedDate: back.signedDate }));
    const queries = countQueries(h.db);
    expect((await h.notify(body)).status).toBe(200);
    // 34 today: about 1 s at 30 ms each, inside Apple's few seconds. Each added query adds a round trip before the 200.
    expect(queries.length).toBeLessThanOrEqual(40);
    expect((await h.customerInfo("user1")).subscriber.entitlements.pro.expires_date).toBe(new Date(back.expiresDate!).toISOString().replace(/\.\d{3}Z$/, "Z"));
  });
});
