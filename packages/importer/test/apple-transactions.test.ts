import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appleTransactionsCommand, itemsFromRevenueCat, parseRevenueCatExport, parseTransactions, type TxResult } from "../src/apple-transactions.js";
import { main } from "../src/cli.js";
import { HttpError } from "../src/http.js";
import type { RevenueCatClient } from "../src/revenuecat.js";
import type { RevenueDotClient } from "../src/revenuedot.js";

describe("reading transaction ids", () => {
  it("takes a CSV with app user ids, a JSON array, or one id per line", () => {
    expect(parseTransactions("transaction_id,app_user_id\n7000000002,user-42\n7000000003,\n")).toEqual([
      { transaction_id: "7000000002", app_user_id: "user-42" }, { transaction_id: "7000000003", app_user_id: null },
    ]);
    expect(parseTransactions('[{"transaction_id":"7000000002","app_user_id":"u"}, "7000000004", 7000000005]')).toEqual([
      { transaction_id: "7000000002", app_user_id: "u" }, { transaction_id: "7000000004" }, { transaction_id: "7000000005" },
    ]);
    expect(parseTransactions("7000000002\n\n7000000003\n")).toEqual([{ transaction_id: "7000000002" }, { transaction_id: "7000000003" }]);
    expect(() => parseTransactions("transaction_id\nGPA.1234\n")).toThrow(/not an App Store transaction id/);
  });

  it("takes the app user ids of a RevenueCat customer export (semicolons, quoted)", () => {
    const csv = '"project_id";"email";"app_user_id";"status"\n"p";"";"user-1";"active"\n"p";"a;b";"$RCAnonymousID:abc";"cancelled"\n"p";"";"user-1";"active"\n';
    expect(parseRevenueCatExport(csv)).toEqual(["user-1", "$RCAnonymousID:abc"]);
    expect(() => parseRevenueCatExport("a,b\n1,2\n")).toThrow(/app_user_id/);
  });
});

describe("App Store purchases of RevenueCat customers", () => {
  it("keeps production App Store purchases that give access, and skips customers RevenueCat no longer has", async () => {
    const sub = (over: Record<string, unknown>) => ({ store: "app_store", environment: "production", gives_access: true, store_subscription_identifier: "7000000002", ...over });
    const rc = {
      subscriptions: async (id: string) => {
        if (id === "gone") throw new HttpError(404, "https://api.revenuecat.com/x", { message: "not found" });
        return id === "u1" ? [sub({}), sub({ gives_access: false, store_subscription_identifier: "7000000009" }), sub({ environment: "sandbox", store_subscription_identifier: "2000000001" }), sub({ store: "play_store", store_subscription_identifier: "GPA.1" })] : [];
      },
      purchases: async (id: string) => (id === "u2" ? [{ store: "app_store", environment: "production", status: "owned", store_purchase_identifier: "7100000001" }, { store: "app_store", environment: "production", status: "refunded", store_purchase_identifier: "7100000002" }] : []),
    } as unknown as RevenueCatClient;
    const items = await itemsFromRevenueCat(rc, ["u1", "gone", "u2"], { concurrency: 2 });
    expect(items.sort((a, b) => a.transaction_id.localeCompare(b.transaction_id))).toEqual([
      { transaction_id: "7000000002", app_user_id: "u1" }, { transaction_id: "7100000001", app_user_id: "u2" },
    ]);
  });
});

describe("npx revenuedot import apple --transactions", () => {
  const result = (id: string, over: Partial<TxResult> = {}): TxResult => ({
    transaction_id: id, status: "created", original_transaction_id: id, product_identifier: "pro_annual", app_user_id: null, active: true, sales_added: 0, error: null, retryable: false, ...over,
  });

  it("sends 8 per call with a 5-minute wait, sends what Apple's rate limit stopped again after a wait, and sums up", async () => {
    const calls: { path: string; ids: string[] }[] = [];
    const timeouts: (number | undefined)[] = [];
    let limited = false;
    const rd = {
      project: async () => ({ id: "proj1", name: "Scanner" }),
      apps: async () => [{ id: "app_ios", name: "Scanner iOS", type: "app_store" }, { id: "app_play", name: "Scanner Android", type: "play_store" }],
      post: async (path: string, body: { transactions: { transaction_id: string }[] }, http: { timeoutMs?: number }) => {
        const ids = body.transactions.map((t) => t.transaction_id);
        calls.push({ path, ids });
        timeouts.push(http?.timeoutMs);
        return { counts: {}, items: ids.map((id) => {
          if (id === "7000000030" && !limited) { limited = true; return result(id, { status: "failed", retryable: true, error: "rate limit" }); }
          if (id === "7000000031") return result(id, { status: "not_found", error: "unknown", active: null });
          return result(id, { status: id === "7000000001" ? "unchanged" : "created" });
        }) };
      },
    } as unknown as RevenueDotClient;
    const items = Array.from({ length: 31 }, (_, i) => ({ transaction_id: `70000000${String(i + 1).padStart(2, "0")}`, app_user_id: `u${i}` }));
    const out: string[] = [];
    const err: string[] = [];
    const waits: number[] = [];
    const code = await appleTransactionsCommand(rd, { items: [...items, items[0]!], sleep: async (ms) => { waits.push(ms); } }, { out: (s) => out.push(s), err: (s) => err.push(s) });
    expect(code).toBe(0);
    expect(calls.map((c) => c.ids.length)).toEqual([8, 8, 8, 7, 1]);
    expect(calls.every((c) => c.path === "/apps/app_ios/actions/import_apple_transactions")).toBe(true);
    expect(timeouts.every((t) => t === 300_000)).toBe(true);
    expect(calls[4]!.ids).toEqual(["7000000030"]);
    expect(waits).toEqual([60_000]);
    expect(out.at(-1)).toBe("Scanner iOS: 31 purchases read from Apple: 29 created, 0 updated, 1 unchanged, 1 unknown to Apple, 0 failed; 30 give access now");
    expect(err.join("\n")).toMatch(/7000000031/);
  });

  it("fails on purchases that still fail, and asks for --app when a project has two App Store apps", async () => {
    const rd = {
      project: async () => ({ id: "proj1", name: "Scanner" }),
      apps: async () => [{ id: "app_ios", name: "Scanner iOS", type: "app_store" }],
      post: async () => ({ counts: {}, items: [result("7000000001", { status: "failed", retryable: false, error: "could not be saved" })] }),
    } as unknown as RevenueDotClient;
    const io = { out: () => {}, err: () => {} };
    expect(await appleTransactionsCommand(rd, { items: [{ transaction_id: "7000000001" }] }, io)).toBe(1);
    const two = { ...rd, apps: async () => [{ id: "a1", type: "app_store" }, { id: "a2", type: "mac_app_store" }] } as unknown as RevenueDotClient;
    expect(await appleTransactionsCommand(two, { items: [{ transaction_id: "7000000001" }] }, io)).toBe(2);
  });

  it("needs --rc-project with --rc-export, and refuses a file of other ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rd-apple-tx-"));
    const csv = join(dir, "active.csv");
    writeFileSync(csv, '"app_user_id"\n"u1"\n');
    const bad = join(dir, "ids.txt");
    writeFileSync(bad, "GPA.1234-5678\n");
    const err: string[] = [];
    const io = { out: () => {}, err: (s: string) => err.push(s), env: { REVENUEDOT_API_KEY: "sk_x" } };
    expect(await main(["import", "apple", "--to", "http://localhost:1", "--rc-export", csv], io)).toBe(2);
    expect(err.at(-1)).toMatch(/Missing --rc-project/);
    expect(await main(["import", "apple", "--to", "http://localhost:1", "--transactions", bad], io)).toBe(2);
    expect(err.at(-1)).toMatch(/not an App Store transaction id/);
  });
});
