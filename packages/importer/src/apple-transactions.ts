// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: `npx revenuedot import apple --transactions | --rc-export`: import App Store purchases from Apple by transaction id.
// Docs: https://revenuedot.app/docs/guides/app-store#import-subscribers-from-apple
import { HttpError } from "./http.js";
import type { RevenueCatClient } from "./revenuecat.js";
import type { RevenueDotClient } from "./revenuedot.js";

export interface TxItem { transaction_id: string; app_user_id?: string | null }
export interface TxResult {
  transaction_id: string; status: "created" | "updated" | "unchanged" | "not_found" | "failed"; original_transaction_id: string | null;
  product_identifier: string | null; app_user_id: string | null; active: boolean | null; sales_added: number; error: string | null; retryable: boolean;
}
interface TxResponse { counts: Record<TxResult["status"], number>; items: TxResult[] }

/**
 * Purchases per call. The server takes up to 25, but reads each from Apple and writes it (about 2 s each on RevenueDot
 * Cloud, more for a new subscriber with years of renewals), so calls of 8 answer well within the 5-minute wait below.
 */
export const BATCH = 8;
/** How long one call may take before it is sent again (it is idempotent). */
const CALL_TIMEOUT_MS = 5 * 60_000;

/** Splits one CSV line (comma or semicolon separated, double quotes escaped by doubling). */
function cells(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

function csvRows(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = lines[0]!.includes(";") && !lines[0]!.includes(",") ? ";" : ",";
  const head = cells(lines[0]!, sep).map((h) => h.toLowerCase());
  return lines.slice(1).map((l) => Object.fromEntries(cells(l, sep).map((v, i) => [head[i] ?? `c${i}`, v])));
}

/**
 * `--transactions`: a CSV with a `transaction_id` column (and optionally `app_user_id`), a JSON array of
 * `{ transaction_id, app_user_id }` objects or of ids, or one transaction id per line.
 */
export function parseTransactions(text: string): TxItem[] {
  const t = text.trim();
  const items: TxItem[] = [];
  if (t.startsWith("[")) {
    for (const x of JSON.parse(t) as unknown[]) {
      if (typeof x === "string" || typeof x === "number") items.push({ transaction_id: String(x) });
      else if (x && typeof x === "object" && "transaction_id" in x) {
        const o = x as { transaction_id: unknown; app_user_id?: unknown };
        items.push({ transaction_id: String(o.transaction_id), app_user_id: typeof o.app_user_id === "string" && o.app_user_id ? o.app_user_id : null });
      }
    }
  } else if (/transaction_id/i.test(t.split(/\r?\n/, 1)[0]!)) {
    for (const r of csvRows(t)) if (r.transaction_id) items.push({ transaction_id: r.transaction_id, app_user_id: r.app_user_id || null });
  } else {
    for (const l of t.split(/\r?\n/)) if (l.trim()) items.push({ transaction_id: l.trim() });
  }
  const bad = items.find((i) => !/^[0-9]{1,30}$/.test(i.transaction_id));
  if (bad) throw new Error(`--transactions: "${bad.transaction_id}" is not an App Store transaction id (digits only).`);
  return items;
}

/** `--rc-export`: the app user ids of a RevenueCat customer export (Customers > an audience > Export all: active.csv). */
export function parseRevenueCatExport(text: string): string[] {
  const rows = csvRows(text);
  if (rows.length && !("app_user_id" in rows[0]!)) throw new Error("--rc-export: no app_user_id column; use the CSV inside RevenueCat's customer export zip.");
  return [...new Set(rows.map((r) => r.app_user_id ?? "").filter(Boolean))];
}

/**
 * Each customer's App Store purchases that give access now, by RevenueCat's record (API v2, a read-only key is enough):
 * subscriptions that are active, in a trial or in a grace period, and owned one-time purchases. Production only.
 */
export async function itemsFromRevenueCat(rc: RevenueCatClient, ids: string[], o: { concurrency?: number; progress?: (done: number) => void } = {}): Promise<TxItem[]> {
  const out: TxItem[] = [];
  const apple = (s: string) => s === "app_store" || s === "mac_app_store";
  let next = 0;
  let done = 0;
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 4, ids.length) }, async () => {
    for (let i = next++; i < ids.length; i = next++) {
      const id = ids[i]!;
      let subs: Awaited<ReturnType<RevenueCatClient["subscriptions"]>>;
      let buys: Awaited<ReturnType<RevenueCatClient["purchases"]>>;
      try {
        [subs, buys] = [await rc.subscriptions(id), await rc.purchases(id)];
      } catch (e) {
        // A customer deleted in RevenueCat since the export: nothing to import.
        if (e instanceof HttpError && e.status === 404) { done++; continue; }
        throw e;
      }
      for (const s of subs) {
        if (apple(s.store) && s.environment === "production" && s.gives_access && /^[0-9]+$/.test(s.store_subscription_identifier)) out.push({ transaction_id: s.store_subscription_identifier, app_user_id: id });
      }
      for (const p of buys) {
        if (apple(p.store) && p.environment === "production" && p.status === "owned" && /^[0-9]+$/.test(p.store_purchase_identifier)) out.push({ transaction_id: p.store_purchase_identifier, app_user_id: id });
      }
      if (++done % 100 === 0) o.progress?.(done);
    }
  }));
  return out;
}

/**
 * Sends the purchases to the server in calls of 8, which reads each from Apple and saves it on the customer named.
 * What Apple's rate limit or an outage stopped is sent again after a wait, up to `rounds` times. Returns the exit code:
 * 0 when every purchase was imported or Apple does not know it, 1 when some failed.
 */
export async function appleTransactionsCommand(rd: RevenueDotClient, o: { app?: string; items: TxItem[]; json?: boolean; rounds?: number; waitMs?: number; sleep?: (ms: number) => Promise<void> },
  io: { out: (s: string) => void; err: (s: string) => void }): Promise<number> {
  const project = await rd.project();
  const apps = (await rd.apps()).filter((a) => (a.type === "app_store" || a.type === "mac_app_store") && (!o.app || a.id === o.app));
  if (!apps.length) { io.err(o.app ? `${o.app} is not an App Store app of project ${project.id}.` : `Project ${project.id} has no App Store app.`); return 1; }
  if (apps.length > 1) { io.err(`Project ${project.id} has ${apps.length} App Store apps; pick one with --app (${apps.map((a) => a.id).join(", ")}).`); return 2; }
  const app = apps[0]!;
  const name = app.name ?? app.id;
  const unique = [...new Map(o.items.map((i) => [i.transaction_id, i] as const)).values()];
  const results = new Map<string, TxResult>();
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let pending = unique;
  for (let round = 0; pending.length && round <= (o.rounds ?? 5); round++) {
    if (round) {
      if (!o.json) io.out(`${name}: ${pending.length} stopped by Apple's rate limit or an outage; trying again in ${Math.round((o.waitMs ?? 60_000) / 1000)} s`);
      await sleep(o.waitMs ?? 60_000);
    }
    const again: TxItem[] = [];
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      const res = await rd.post<TxResponse>(`/apps/${encodeURIComponent(app.id)}/actions/import_apple_transactions`, { transactions: batch }, { timeoutMs: CALL_TIMEOUT_MS, timeoutRetries: 2 });
      for (const r of res.items) {
        results.set(r.transaction_id, r);
        if (r.status === "failed" && r.retryable) again.push(batch.find((b) => b.transaction_id === r.transaction_id)!);
      }
      if (!o.json && (i / BATCH) % 10 === 9) io.out(`${name}: ${Math.min(i + BATCH, pending.length)} of ${pending.length} sent`);
    }
    pending = again;
  }
  const all = [...results.values()];
  const count = (s: TxResult["status"]) => all.filter((r) => r.status === s).length;
  if (o.json) io.out(JSON.stringify({ app_id: app.id, counts: { created: count("created"), updated: count("updated"), unchanged: count("unchanged"), not_found: count("not_found"), failed: count("failed") }, items: all }, null, 2));
  else {
    io.out(`${name}: ${unique.length} purchases read from Apple: ${count("created")} created, ${count("updated")} updated, ${count("unchanged")} unchanged, ${count("not_found")} unknown to Apple, ${count("failed")} failed; ${all.filter((r) => r.active).length} give access now`);
    for (const r of all.filter((x) => x.status === "failed" || x.status === "not_found").slice(0, 20)) io.err(`  ${r.transaction_id}${r.app_user_id ? ` (${r.app_user_id})` : ""}: ${r.error ?? r.status}`);
  }
  return count("failed") ? 1 : 0;
}
