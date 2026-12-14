import { and, asc, desc, eq, getTableColumns, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { newId } from "@revenuedot/core";
import { schema, type ProductEditAvailability, type ProductEditOptions, type ProductEditStep, type ProductEditSteps } from "@revenuedot/db";
import type { Deps } from "../context.js";
import type { AppRow } from "../stores/types.js";
import { appleHttpFor } from "../stores/apple/index.js";
import { AppStoreConnectApi, ConnectError, ascToday, connectCredentials, type AvailabilityKind } from "../stores/apple/connect.js";
import { GoogleApiError, hasServiceAccount, microsMoney, moneyMicros, type PlayBasePlan, type PlaySubscription } from "../stores/google/api.js";
import { googleClientFor } from "../stores/google/index.js";
import type { AuditActor } from "../routes/v2/audit.js";
import { writeAudit } from "../routes/v2/audit.js";
import { openForStore, StoreOpError } from "./store-ops.js";
import { connectKeySet } from "./store-secrets.js";
import { listStoreProducts } from "./store-import.js";
import { decimalMicros, fromConnect, refreshStorePrices, type PricedListing } from "./store-prices.js";

/**
 * The product editor (prd/catalog/PRD.md "Product editor"): a CSV of store products and their prices per territory,
 * downloaded, edited and uploaded; validated against what the store has now; shown as a diff; then committed to App
 * Store Connect or Google Play row by row with each row's outcome, retried when rows failed, and audited.
 * The pure parts (CSV, validation) are exported for unit tests.
 */

type App = typeof schema.apps.$inferSelect;
export type EditRow = typeof schema.productEdits.$inferSelect;
export type EditLineRow = typeof schema.productEditRows.$inferSelect;
export interface Problem { line: number | null; message: string }

export const CSV_COLUMNS = ["store_identifier", "display_name", "type", "duration", "group", "territory", "currency", "price", "action"] as const;
const REQUIRED = ["store_identifier", "territory", "currency", "price"];
export const MAX_CSV_BYTES = 1_000_000;
export const MAX_CSV_ROWS = 20_000;
/** A price above this in any currency is a typo (the largest store prices are in Indonesian rupiah, below 100 million). */
const MAX_PRICE_MICROS = 100_000_000 * 1_000_000;
/** A commit request writes for at most this long; the rest stays pending for the next call. */
export const COMMIT_BUDGET_MS = 20_000;
const LOCK_MS = 120_000;

const APPLE = new Set(["app_store", "mac_app_store"]);
export const storeKind = (appType: string): "apple" | "play" | null => (APPLE.has(appType) ? "apple" : appType === "play_store" ? "play" : null);
const STORE_NAME = { apple: "App Store Connect", play: "Google Play" } as const;

// ---- CSV ------------------------------------------------------------------------------------------------------------

/**
 * RFC 4180 reader that keeps each record's first line number: quoted fields, doubled quotes, CRLF or LF, a UTF-8 BOM.
 * The delimiter is a comma, or a semicolon or tab when the header has one and no comma (spreadsheets in some locales).
 * Throws on an unterminated quote.
 */
export function readCsv(text: string): { line: number; cells: string[] }[] {
  const src = text.replace(/^\uFEFF/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  const delim = firstLine.includes(",") ? "," : firstLine.includes(";") ? ";" : firstLine.includes("\t") ? "\t" : ",";
  const out: { line: number; cells: string[] }[] = [];
  let row: string[] = [], cell = "", q = false, line = 1, start = 1, quotedFrom = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (q) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else { if (ch === "\n") line++; cell += ch; }
    } else if (ch === '"' && cell === "") { q = true; quotedFrom = line; }
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell); out.push({ line: start, cells: row }); row = []; cell = ""; line++; start = line;
    } else cell += ch;
  }
  if (q) throw new Error(`The quote opened on line ${quotedFrom} is never closed.`);
  if (cell !== "" || row.length) { row.push(cell); out.push({ line: start, cells: row }); }
  return out;
}

/** A spreadsheet would run a cell starting with = + - @ as a formula: text cells get a leading apostrophe. */
const guard = (s: string) => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s);
const unguard = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s);
function cell(v: string | null | undefined): string {
  const s = v ?? "";
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function writeCsv(rows: (string | null | undefined)[][]): string {
  return `${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}

/** How many decimals a currency's prices have (JPY 0, USD 2, KWD 3). */
export function currencyDigits(currency: string): number {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2; } catch { return 2; }
}

/** 9_990_000 micros of USD → "9.99"; 1_740_000_000 of JPY → "1740". */
export function microsText(micros: number, currency: string): string {
  const digits = currencyDigits(currency);
  if (micros % 10 ** (6 - digits) === 0) return (micros / 1_000_000).toFixed(digits);
  return (micros / 1_000_000).toFixed(6).replace(/0+$/, "");
}

// ---- Export ---------------------------------------------------------------------------------------------------------

/** The CSV of the chosen products (or all editable ones): one row per product and territory, base territory first. */
export function buildCsv(items: PricedListing[], identifiers: Set<string> | null): { csv: string; products: number; rows: number } {
  const rows: string[][] = [[...CSV_COLUMNS]];
  let products = 0;
  for (const it of items) {
    if (!it.editable || (identifiers && !identifiers.has(it.store_identifier))) continue;
    products++;
    const ordered = [...it.prices].sort((a, b) => (a.territory === it.base?.territory ? -1 : b.territory === it.base?.territory ? 1 : a.territory.localeCompare(b.territory)));
    const product = [it.store_identifier, guard(it.display_name ?? ""), it.type, it.duration ?? "", guard(it.group?.name ?? "")];
    if (!ordered.length) rows.push([...product, "", "", "", ""]);
    for (const p of ordered) rows.push([...product, p.territory, p.currency, microsText(p.amount_micros, p.currency), ""]);
  }
  return { csv: writeCsv(rows), products, rows: rows.length - 1 };
}

// ---- Validation -----------------------------------------------------------------------------------------------------

export interface ChangeInput {
  kind: "price_change" | "new_product";
  line: number;
  store_identifier: string;
  territory: string;
  currency: string;
  old_micros: number | null;
  new_micros: number;
  product: { type: string; duration: string | null; display_name: string; group: string | null } | null;
}

/** `products`: every product the file names (existing ones that can be edited, and new ones) with its first line. */
export interface Validation { errors: Problem[]; warnings: Problem[]; changes: ChangeInput[]; summary: Record<string, number>; products: { store_identifier: string; new: boolean; line: number }[] }

const APPLE_TYPES = new Set(["subscription", "consumable", "non_consumable", "non_renewing_subscription"]);
const APPLE_DURATIONS = new Set(["P1W", "P1M", "P2M", "P3M", "P6M", "P1Y"]);
const PLAY_DURATIONS = new Set(["P1W", "P1M", "P2M", "P3M", "P4M", "P6M", "P1Y"]);
const BIG_CHANGE = 0.5;

/** A price cell as micros of its currency, or why it is not one. */
export function parsePrice(raw: string, currency: string): { micros: number } | { error: string } {
  const t = raw.trim().replace(/^\$/, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return { error: `price "${raw.trim()}" is not a number such as 9.99.${/,/.test(t) ? " Use a dot for decimals and no thousands separators." : ""}` };
  const digits = currencyDigits(currency);
  const decimals = t.includes(".") ? t.split(".")[1]!.replace(/0+$/, "").length : 0;
  if (decimals > digits) return { error: digits === 0 ? `${currency} prices have no decimals; "${t}" has ${decimals}.` : `${currency} prices have at most ${digits} decimals; "${t}" has ${decimals}.` };
  const micros = decimalMicros(t);
  if (micros === null) return { error: `price "${t}" is not a number such as 9.99.` };
  if (micros <= 0) return { error: "price must be above 0." };
  if (micros > MAX_PRICE_MICROS) return { error: `price ${t} is above the largest price RevenueDot accepts (100,000,000).` };
  return { micros };
}

/**
 * Checks a product file against what the store has (`live`) and the store's territories and currencies, and returns
 * every problem with its line, the warnings, and the changes to commit. Pure.
 */
export function validateFile(kind: "apple" | "play", text: string, live: PricedListing[], territories: Map<string, string>): Validation {
  const errors: Problem[] = [], warnings: Problem[] = [];
  const store = STORE_NAME[kind];
  const fail = (line: number | null, message: string) => { if (errors.length < 500) errors.push({ line, message }); };
  const empty: Validation = { errors, warnings, changes: [], summary: {}, products: [] };
  const named = new Map<string, { new: boolean; line: number }>();
  let records: { line: number; cells: string[] }[];
  try { records = readCsv(text); } catch (e) { fail(null, `This is not a valid CSV file: ${(e as Error).message}`); return empty; }
  records = records.filter((r) => r.cells.some((c) => c.trim() !== ""));
  if (!records.length) { fail(null, "The file is empty. Download a CSV first, change its prices, and upload it."); return empty; }
  const header = records[0]!.cells.map((c) => c.trim().toLowerCase());
  const col = new Map<string, number>();
  header.forEach((h, i) => {
    if (!h) return;
    if (col.has(h)) fail(records[0]!.line, `The column ${h} appears twice.`);
    else col.set(h, i);
  });
  const missing = REQUIRED.filter((c) => !col.has(c));
  if (missing.length) {
    fail(records[0]!.line, `The first line must name the columns; ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} missing. Expected: ${CSV_COLUMNS.join(", ")}.`);
    return empty;
  }
  for (const h of col.keys()) if (!(CSV_COLUMNS as readonly string[]).includes(h)) warnings.push({ line: records[0]!.line, message: `The column ${h} is not used.` });
  const data = records.slice(1);
  if (data.length > MAX_CSV_ROWS) { fail(null, `The file has ${data.length.toLocaleString("en-US")} rows; upload at most ${MAX_CSV_ROWS.toLocaleString("en-US")} at a time.`); return empty; }
  if (!data.length) { fail(null, "The file has a header but no rows."); return empty; }

  const get = (r: { cells: string[] }, name: string) => { const i = col.get(name); return i === undefined ? "" : (r.cells[i] ?? "").trim(); };
  const byId = new Map(live.map((l) => [l.store_identifier, l]));
  const seen = new Map<string, number>();
  const changes: ChangeInput[] = [];
  const newProducts = new Map<string, { line: number; product: NonNullable<ChangeInput["product"]> }>();
  const ignoredWarned = new Set<string>();
  let unchanged = 0, blank = 0;
  const bigChanges: { line: number; text: string }[] = [];
  const territoryCode = kind === "apple" ? /^[A-Z]{3}$/ : /^[A-Z]{2}$/;

  for (const r of data) {
    const line = r.line;
    const id = get(r, "store_identifier");
    const action = get(r, "action").toLowerCase();
    if (!id) { fail(line, "store_identifier is empty."); continue; }
    if (/\s/.test(id)) { fail(line, `store_identifier "${id}" has a space in it.`); continue; }
    if (action && action !== "update" && action !== "create") { fail(line, `action "${action}" is not one of: create, update, or empty.`); continue; }
    const territory = get(r, "territory").toUpperCase();
    const currency = get(r, "currency").toUpperCase();
    const rawPrice = get(r, "price");
    const existing = byId.get(id);

    // Rows of new products.
    if (action === "create") {
      if (existing) { fail(line, `${id} already exists in ${store}. Leave action empty to change its prices.`); continue; }
      const product = {
        type: get(r, "type").toLowerCase(), duration: get(r, "duration").toUpperCase() || null,
        display_name: unguard(get(r, "display_name")), group: unguard(get(r, "group")) || null,
      };
      const known = newProducts.get(id);
      if (known) {
        // Later rows may leave the product columns empty; a different value is a conflict.
        for (const k of ["type", "duration", "display_name", "group"] as const) {
          if (product[k] && product[k] !== known.product[k]) fail(line, `${k} "${product[k]}" of ${id} conflicts with "${known.product[k] ?? ""}" on line ${known.line}.`);
        }
      } else {
        const problem = newProductProblem(kind, id, product);
        if (problem) { fail(line, problem); newProducts.set(id, { line, product }); continue; }
        newProducts.set(id, { line, product });
      }
    } else if (!existing) {
      const sub = kind === "play" ? id.split(":")[0]! : null;
      const hint = kind === "play" && !id.includes(":") && live.some((l) => l.store_identifier.startsWith(`${id}:`)) ? ` Google Play subscriptions are named subscription:base_plan, such as ${live.find((l) => l.store_identifier.startsWith(`${id}:`))!.store_identifier}.` : "";
      fail(line, `${id} is not in ${store} for this app.${hint || ` Check the identifier, or set action to create to add it as a new product${sub && live.some((l) => l.store_identifier.startsWith(`${sub}:`)) ? " (a new base plan of an existing subscription)" : ""}.`}`);
      continue;
    } else if (!existing.editable) {
      fail(line, kind === "play" && existing.type === "one_time"
        ? `${id} is a Google Play one-time product. Play Store one-time purchases aren't supported yet; change their prices in Play Console.`
        : `${id} cannot be changed with the product editor.${existing.note ? ` ${existing.note}` : ""}`);
      continue;
    }
    if (!named.has(id)) named.set(id, { new: action === "create", line });

    // Territory, currency and price.
    if (!territory && !currency && !rawPrice) { if (action === "create") fail(line, `${id} needs a territory, currency and price.`); else blank++; continue; }
    if (!territoryCode.test(territory)) { fail(line, `territory "${get(r, "territory")}" is not ${kind === "apple" ? "a three-letter App Store territory code such as USA" : "a two-letter Google Play region code such as US"}.`); continue; }
    const territoryCurrency = territories.get(territory);
    if (!territoryCurrency) { fail(line, `territory ${territory} is not ${kind === "apple" ? "an App Store territory" : "a region Google Play sells in"}.`); continue; }
    if (currency !== territoryCurrency) { fail(line, currency ? `The currency of ${territory} is ${territoryCurrency}, not ${currency}.` : `currency is empty; ${territory} uses ${territoryCurrency}.`); continue; }
    if (!rawPrice) {
      if (action === "create") fail(line, `price is empty; a new product needs a price in ${territory}.`);
      else { blank++; warnings.push({ line, message: `${id} in ${territory} has no price; nothing changes for it.` }); }
      continue;
    }
    const key = `${id}|${territory}`;
    const dup = seen.get(key);
    if (dup !== undefined) { fail(line, `${id} in ${territory} is on lines ${dup} and ${line}. Keep one of them.`); continue; }
    seen.set(key, line);
    const price = parsePrice(rawPrice, currency);
    if ("error" in price) {
      // A price as downloaded is unchanged even when the editor could not write it (more decimals than the currency has).
      if (action !== "create" && existing?.prices.some((p) => p.territory === territory && p.amount_micros === decimalMicros(rawPrice.replace(/^\$/, "")))) { unchanged++; continue; }
      fail(line, price.error);
      continue;
    }

    if (action === "create") {
      changes.push({ kind: "new_product", line, store_identifier: id, territory, currency, old_micros: null, new_micros: price.micros, product: newProducts.get(id)!.product });
      continue;
    }
    // An existing product: only prices change.
    const ex = existing!;
    if (!ignoredWarned.has(id)) {
      const differs = [
        ["display_name", unguard(get(r, "display_name")), ex.display_name ?? ""], ["type", get(r, "type").toLowerCase(), ex.type],
        ["duration", get(r, "duration").toUpperCase(), ex.duration ?? ""], ["group", unguard(get(r, "group")), ex.group?.name ?? ""],
      ].filter(([name, v, was]) => v && v !== was && !(name === "group" && kind === "play"));
      if (differs.length) {
        ignoredWarned.add(id);
        warnings.push({ line, message: `The product editor changes prices only: the new ${differs.map(([n]) => n).join(", ")} of ${id} ${differs.length > 1 ? "are" : "is"} ignored. Change ${differs.length > 1 ? "them" : "it"} in ${store}.` });
      }
    }
    const current = ex.prices.find((p) => p.territory === territory);
    if (current && current.amount_micros === price.micros) { unchanged++; continue; }
    if (current && current.currency !== currency) { fail(line, `${id} is priced in ${current.currency} in ${territory}, not ${currency}.`); continue; }
    changes.push({ kind: "price_change", line, store_identifier: id, territory, currency, old_micros: current?.amount_micros ?? null, new_micros: price.micros, product: null });
    if (kind === "apple" && ex.type !== "subscription" && territory === (ex.storeBase ?? ex.base?.territory)) {
      warnings.push({ line, message: `${territory} is the base territory of ${id}: Apple also moves its automatic prices in every territory without a manual price.` });
    }
    if (current && Math.abs(price.micros / current.amount_micros - 1) > BIG_CHANGE) {
      const pct = Math.round((price.micros / current.amount_micros - 1) * 1000) / 10;
      bigChanges.push({ line, text: `${id} in ${territory} changes by ${pct > 0 ? "+" : ""}${pct}% (${microsText(current.amount_micros, currency)} → ${microsText(price.micros, currency)}). Check it is not a typo.` });
    }
  }

  // Changes of more than half: each one when there are a few, else one line that names them.
  if (bigChanges.length <= 10) for (const b of bigChanges) warnings.push({ line: b.line, message: b.text });
  else warnings.push({ line: bigChanges[0]!.line, message: `${bigChanges.length} prices change by more than 50% (lines ${bigChanges.slice(0, 12).map((b) => b.line).join(", ")}${bigChanges.length > 12 ? " …" : ""}). Check they are not typos.` });

  // New products: the base price, and where they will be sold.
  // Counted once per product: a file of 20,000 new products must not scan every change for each of them.
  const priced = new Map<string, number>();
  for (const c of changes) priced.set(c.store_identifier, (priced.get(c.store_identifier) ?? 0) + 1);
  const errorLines = new Set(errors.map((e) => e.line));
  for (const [id, np] of newProducts) {
    const count = priced.get(id) ?? 0;
    if (!count && !errorLines.has(np.line)) fail(np.line, `${id} has no price. A new product needs at least one territory with a price.`);
    if (count && np.product.type === "subscription" && territories.size > count) {
      warnings.push({ line: np.line, message: `${id} gets a price in ${count} of ${territories.size} territories; ${kind === "apple" ? "the App Store" : "Google Play"} sells it only where it has one.` });
    }
  }
  if (!errors.length && !changes.length) {
    // App Store: a file whose prices all match can still set where its products are sold (a product made without
    // availability is finished this way), so it is ready with a note instead of an error.
    if (kind === "apple" && named.size) warnings.push({ line: null, message: `The file changes no prices: every price matches ${store}. Commit it only to set where its products are sold (Availability, including existing products).` });
    else fail(null, `The file changes nothing: every price matches ${store}${blank ? ` (${blank} rows have no price)` : ""}.`);
  }
  const products = new Set(changes.map((c) => c.store_identifier));
  return {
    products: errors.length ? [] : [...named].map(([store_identifier, p]) => ({ store_identifier, ...p })),
    errors, warnings, changes: errors.length ? [] : changes,
    summary: {
      price_changes: changes.filter((c) => c.kind === "price_change").length, new_products: newProducts.size,
      new_product_prices: changes.filter((c) => c.kind === "new_product").length, unchanged, products: products.size, rows: data.length,
    },
  };
}

function newProductProblem(kind: "apple" | "play", id: string, p: { type: string; duration: string | null; display_name: string; group: string | null }): string | null {
  // A file saved in another encoding than UTF-8 (Excel's plain "CSV" on Windows) reads accented letters as U+FFFD.
  if (/\uFFFD/.test(`${p.display_name}${p.group ?? ""}`)) return `The name of ${id} has characters that could not be read (shown as \uFFFD). Save the file as "CSV UTF-8" and upload it again.`;
  if (kind === "apple") {
    if (!/^[A-Za-z0-9._]+$/.test(id) || id.length > 100) return `${id} is not a valid App Store product ID: use letters, digits, periods and underscores.`;
    if (!APPLE_TYPES.has(p.type)) return `type "${p.type}" of new product ${id} is not one of: subscription, consumable, non_consumable, non_renewing_subscription.`;
    if (p.type === "subscription") {
      if (!p.duration || !APPLE_DURATIONS.has(p.duration)) return `New subscription ${id} needs a duration of P1W, P1M, P2M, P3M, P6M or P1Y${p.duration ? `, not ${p.duration}` : ""}.`;
      if (!p.group) return `New subscription ${id} needs a group: the subscription group's reference name, created when it does not exist.`;
    }
    if (!p.display_name) return `New product ${id} needs a display_name (its reference name in App Store Connect).`;
    if (p.display_name.length > 64) return `display_name of ${id} has ${p.display_name.length} characters; App Store Connect allows 64.`;
    return null;
  }
  if (p.type === "one_time" || p.type === "consumable" || p.type === "non_consumable") return `${id} is a one-time product. Play Store one-time purchases aren't supported yet; create it in Play Console.`;
  const [sub, plan, extra] = id.split(":");
  if (!plan || extra !== undefined) return `${id} must be subscription_id:base_plan_id, such as pro:monthly.`;
  if (!/^[a-z0-9][a-z0-9._]{0,39}$/.test(sub!)) return `Subscription ID "${sub}" must start with a lowercase letter or digit and use lowercase letters, digits, periods and underscores (40 at most).`;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(plan)) return `Base plan ID "${plan}" must start with a lowercase letter or digit and use lowercase letters, digits and hyphens (63 at most).`;
  if (p.type !== "subscription") return `type "${p.type}" of new product ${id} must be subscription.`;
  if (!p.duration || !PLAY_DURATIONS.has(p.duration)) return `New base plan ${id} needs a duration of P1W, P1M, P2M, P3M, P4M, P6M or P1Y${p.duration ? `, not ${p.duration}` : ""}.`;
  if (!p.display_name) return `New subscription ${id} needs a display_name (its title in Play Console).`;
  if (p.display_name.length > 55) return `display_name of ${id} has ${p.display_name.length} characters; Google Play allows 55.`;
  return null;
}

// ---- Store context --------------------------------------------------------------------------------------------------

function requireCredentials(app: App, kind: "apple" | "play", writing: boolean) {
  if (kind === "apple" && !connectKeySet(app)) {
    throw new StoreOpError("credentials", `${writing ? "Changing" : "Reading"} prices in App Store Connect needs the app's App Store Connect API key: a team key with the App Manager role (.p8 file, key ID and issuer ID). The In-App Purchase key cannot list or change prices.`);
  }
  if (kind === "play" && !hasServiceAccount(app)) {
    throw new StoreOpError("credentials", `${writing ? "Changing" : "Reading"} prices in Google Play needs the app's service account JSON${writing ? ", with the \"Manage store presence\" permission in Play Console" : ""}.`);
  }
}

const ascApi = (deps: Deps, app: App) => {
  const { fetchFn, now } = appleHttpFor(deps.stores, deps.fetch, deps.now);
  return new AppStoreConnectApi(connectCredentials(app)!, fetchFn, now);
};

/** Every territory the store sells in, with its currency: App Store Connect's list; Google Play's regions seen on the app's base plans, else pricing.convertRegionPrices. */
async function territoriesFor(deps: Deps, app: App, kind: "apple" | "play", live: PricedListing[], need: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  for (const l of live) for (const p of l.prices) map.set(p.territory, p.currency);
  if (need.every((t) => map.has(t))) return map;
  try {
    if (kind === "apple") {
      for (const [t, c] of await ascApi(deps, app).territories()) if (c) map.set(t, c);
    } else {
      const { client } = googleClientFor(deps.stores, deps.fetch);
      const r = await client.convertRegionPrices(app as AppRow, { currencyCode: "USD", units: "1" });
      for (const [region, v] of Object.entries(r.convertedRegionPrices ?? {})) if (v.price?.currencyCode) map.set(v.regionCode ?? region, v.price.currencyCode);
    }
  } catch (e) {
    throw kind === "apple" ? fromConnect(e) : fromGoogle(e);
  }
  return map;
}

function fromGoogle(e: unknown): unknown {
  if (!(e instanceof GoogleApiError)) return e;
  if (e.kind === "credentials") return new StoreOpError("credentials", `Google Play refused the service account: ${e.message} Changing prices needs the "Manage store presence" permission.`);
  if (e.kind === "transient") return new StoreOpError("unavailable", `Google Play could not be reached: ${e.message}`);
  return new StoreOpError("invalid", `Google Play refused the request: ${e.message}`);
}

// ---- Edits ----------------------------------------------------------------------------------------------------------

export async function exportCsv(deps: Deps, row: App, identifiers: string[] | null) {
  const app = await openForStore(deps, row);
  const kind = storeKind(app.type);
  if (!kind) throw new StoreOpError("unsupported", `The product editor works with App Store and Google Play apps; this is a ${app.type} app.`);
  requireCredentials(app, kind, false);
  const read = await refreshStorePrices(deps, app);
  const set = identifiers ? new Set(identifiers) : null;
  if (set) {
    const unknown = [...set].filter((id) => !read.items.some((i) => i.store_identifier === id));
    if (unknown.length) throw new StoreOpError("invalid", `Not in ${STORE_NAME[kind]} for this app: ${unknown.slice(0, 5).join(", ")}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ""}.`, "store_identifiers");
    const blocked = read.items.filter((i) => set.has(i.store_identifier) && !i.editable);
    if (blocked.length) throw new StoreOpError("invalid", `${blocked.map((b) => b.store_identifier).join(", ")} cannot be edited here${kind === "play" ? ": Play Store one-time purchases aren't supported yet" : ""}.`, "store_identifiers");
  }
  return buildCsv(read.items, set);
}

/** Uploads a file: reads the store, validates, and keeps the edit (status `ready`, or `invalid` with its errors). */
export async function createEdit(deps: Deps, row: App, input: { fileName: string; csv: string; preserveCurrentPrice?: boolean; createdBy: string | null }) {
  const app = await openForStore(deps, row);
  const kind = storeKind(app.type);
  if (!kind) throw new StoreOpError("unsupported", `The product editor works with App Store and Google Play apps; this is a ${app.type} app.`);
  requireCredentials(app, kind, true);
  const read = await refreshStorePrices(deps, app);
  let records: { line: number; cells: string[] }[] = [];
  try { records = readCsv(input.csv).filter((r) => r.cells.some((c) => c.trim() !== "")); } catch { /* validateFile reports it */ }
  const tCol = (records[0]?.cells ?? []).findIndex((c) => c.trim().toLowerCase() === "territory");
  const need = tCol < 0 ? [] : [...new Set(records.slice(1).map((r) => (r.cells[tCol] ?? "").trim().toUpperCase()).filter(Boolean))];
  const territories = await territoriesFor(deps, app, kind, read.items, need);
  const v = validateFile(kind, input.csv, read.items, territories);
  const now = deps.now();
  const id = newId("pedit", 14);
  const edit = await deps.db.transaction(async (tx) => {
    const [row] = await tx.insert(schema.productEdits).values({
      id, projectId: app.projectId, appId: app.id, store: app.type, status: v.errors.length ? "invalid" : "ready", fileName: input.fileName.slice(0, 200) || "products.csv",
      csv: input.csv, errors: v.errors, warnings: v.warnings.slice(0, 500), summary: v.summary,
      // Availability is never implied: null until the user chooses it (options route).
      options: kind === "apple" ? { preserve_current_price: input.preserveCurrentPrice ?? true, availability: null } : {}, createdBy: input.createdBy, createdAt: now, updatedAt: now,
      steps: kind === "apple" ? Object.fromEntries(v.products.map((p) => [p.store_identifier, p.new ? { new: true, line: p.line, create: { status: "pending" as const } } : { new: false, line: p.line }])) : {},
    }).returning();
    // The edit and its rows land together: a ready edit never misses rows.
    for (let i = 0; i < v.changes.length; i += 500) {
      await tx.insert(schema.productEditRows).values(v.changes.slice(i, i + 500).map((c, j) => ({
        editId: id, idx: i + j, kind: c.kind, line: c.line, storeIdentifier: c.store_identifier, territory: c.territory, currency: c.currency,
        oldMicros: c.old_micros, newMicros: c.new_micros, product: c.product,
      })));
    }
    return row!;
  });
  return edit;
}

export async function editRows(deps: Deps, editId: string) {
  return deps.db.select().from(schema.productEditRows).where(eq(schema.productEditRows.editId, editId)).orderBy(asc(schema.productEditRows.idx));
}

export async function findEdit(deps: Deps, projectId: string, id: string) {
  const [e] = await deps.db.select().from(schema.productEdits).where(and(eq(schema.productEdits.projectId, projectId), eq(schema.productEdits.id, id))).limit(1);
  return e ?? null;
}

/** The files of a project (or one app), newest first, without their CSV text (up to 1 MB each). */
export async function listEdits(deps: Deps, projectId: string, appId?: string) {
  const E = schema.productEdits;
  const { csv: _, ...columns } = getTableColumns(E);
  return deps.db.select(columns).from(E).where(and(eq(E.projectId, projectId), ...(appId ? [eq(E.appId, appId)] : []))).orderBy(desc(E.createdAt), desc(E.id)).limit(200);
}

// ---- Commit ---------------------------------------------------------------------------------------------------------

const COMMITTABLE = ["ready", "committing", "partially_committed", "failed"];

/** A row's result; null when the row was not attempted (the time budget ran out) and stays pending. */
/** `unchanged`: the store already had the new price, so nothing was written (audited as "unchanged", not "succeeded"). */
interface Outcome { ok: boolean; error?: string; note?: string; unchanged?: boolean }
type MaybeOutcome = Outcome | null;
/**
 * The store refused the key: the commit stops and every row left fails with this message. `done` keeps the outcomes of
 * the group's rows that were written before the refusal, so their success is recorded and audited as it happened.
 */
class FatalStoreError extends Error { constructor(message: string, public done: MaybeOutcome[] = []) { super(message); } }
/** The time budget ran out between two store calls: the group's rows stay pending for the next commit call. */
class OutOfTime extends Error {}

/** Whether the edit's availability applies to a product: every new product, and existing ones when chosen. */
export const availabilityTarget = (options: ProductEditOptions, s: ProductEditSteps | undefined) => !!options.availability && !!s && (s.new || !!options.availability.include_existing);

/** An App Store edit's products and steps; edits uploaded before steps existed get them from their rows. */
export function stepsOf(edit: Pick<EditRow, "store" | "steps" | "created">, rows: EditLineRow[]): Record<string, ProductEditSteps> {
  if (storeKind(edit.store) !== "apple") return {};
  const out: Record<string, ProductEditSteps> = structuredClone(edit.steps ?? {});
  for (const r of rows) {
    if (out[r.storeIdentifier]) continue;
    out[r.storeIdentifier] = r.kind === "new_product" ? { new: true, line: r.line ?? undefined, create: { status: edit.created[r.storeIdentifier] ? "succeeded" : "pending" } } : { new: false, line: r.line ?? undefined };
  }
  // In file order (Postgres keeps jsonb keys in its own order).
  return Object.fromEntries(Object.entries(out).sort(([a, x], [b, y]) => (x.line ?? Infinity) - (y.line ?? Infinity) || a.localeCompare(b)));
}

/** Why an App Store edit cannot be committed as it is: new products with no availability chosen, or nothing to do. */
function commitProblem(edit: EditRow, rows: EditLineRow[], steps: Record<string, ProductEditSteps>): string | null {
  if (storeKind(edit.store) !== "apple") return null;
  // Checked before the first commit only: files uploaded before availability existed carry on as they started.
  const unchosen = edit.status !== "ready" ? [] : Object.entries(steps).filter(([, s]) => s.new && s.availability?.status !== "succeeded").map(([id]) => id);
  if (unchosen.length && !edit.options.availability) {
    return `Choose where ${unchosen.length === 1 ? "the new product is" : "the new products are"} sold before committing (Availability): ${unchosen.slice(0, 5).join(", ")}${unchosen.length > 5 ? ` and ${unchosen.length - 5} more` : ""}. A price is not a choice of territories.`;
  }
  if (edit.status === "ready" && !rows.length && !Object.values(steps).some((s) => availabilityTarget(edit.options, s))) {
    return "Nothing to commit: the file changes no prices. Set availability for its existing products, or upload a file with changes.";
  }
  return null;
}

/**
 * Commits an edit's pending rows to the store, one product at a time, for at most `budgetMs`. Rows sharing a store call
 * share its outcome. App Store products run create → availability → prices, each step recorded on the edit. Returns
 * the edit after the run; `committing` means rows or steps are left for the next call.
 */
export async function commitEdit(deps: Deps, edit: EditRow, actor: AuditActor, opts: { budgetMs?: number; retry?: boolean } = {}): Promise<EditRow> {
  const row = (await deps.db.select().from(schema.apps).where(eq(schema.apps.id, edit.appId)).limit(1))[0];
  if (!row) throw new StoreOpError("not_found", "The edit's app was deleted.");
  const kind = storeKind(row.type)!;
  if (!COMMITTABLE.includes(edit.status)) {
    throw new StoreOpError("conflict", edit.status === "invalid" ? "This file has errors. Fix them and upload it again." : edit.status === "committed" ? "This edit is already committed." : `This edit is ${edit.status} and cannot be committed.`, "status");
  }
  const before = await editRows(deps, edit.id);
  const problem = commitProblem(edit, before, stepsOf(edit, before));
  if (problem) throw new StoreOpError("conflict", problem, "availability");
  requireCredentials(row, kind, true);
  const now = deps.now();
  const E = schema.productEdits, R = schema.productEditRows;
  // One commit per app at a time: price schedules and Play subscriptions are read, changed and written back whole, so two
  // files of one app committing together could undo each other (and one edit never commits twice at once). The check and
  // the lock are one transaction under a per-app advisory lock: two files' checks can never both pass.
  const locked = await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('product_edit_commit'), hashtext(${edit.appId}))`);
    const other = await tx.select({ id: E.id }).from(E).where(and(eq(E.appId, edit.appId), ne(E.id, edit.id), gt(E.lockedUntil, now))).limit(1);
    if (other.length) throw new StoreOpError("conflict", "Another product file of this app is being committed right now. Wait for it to finish.", "locked");
    const [row] = await tx.update(E).set({ lockedUntil: new Date(now.getTime() + LOCK_MS), status: "committing", updatedAt: now })
      .where(and(eq(E.id, edit.id), inArray(E.status, COMMITTABLE), or(isNull(E.lockedUntil), lt(E.lockedUntil, now)))).returning();
    if (!row) throw new StoreOpError("conflict", "This edit is being committed right now. Wait for it to finish.", "locked");
    return row;
  });
  // The store key is sealed (services/store-secrets.ts); a key this server cannot open releases the lock and fails the call.
  let app: App;
  try { app = await openForStore(deps, row); } catch (e) {
    await deps.db.update(E).set({ status: edit.status, lockedUntil: null, updatedAt: now }).where(eq(E.id, edit.id));
    throw e;
  }
  if (opts.retry) await deps.db.update(R).set({ status: "pending", error: null, updatedAt: now }).where(and(eq(R.editId, edit.id), eq(R.status, "failed")));

  const started = Date.now();
  const budget = opts.budgetMs ?? COMMIT_BUDGET_MS;
  const allRows = await editRows(deps, edit.id);
  const pending = allRows.filter((r) => r.status === "pending");
  // App Store steps: failed ones go back to pending on retry; availability becomes a step of every product it applies to.
  const steps = stepsOf(locked, allRows);
  for (const s of Object.values(steps)) {
    for (const k of ["create", "availability"] as const) if (opts.retry && s[k]?.status === "failed") s[k] = { status: "pending" };
    if (availabilityTarget(locked.options, s) && !s.availability) s.availability = { status: "pending" };
  }
  const groups = new Map<string, EditLineRow[]>();
  // App Store products in file order, also those with only steps left (availability of an existing product).
  if (kind === "apple") for (const [id, s] of Object.entries(steps)) if (stepPending(s)) groups.set(id, []);
  for (const r of pending) {
    const key = kind === "play" ? r.storeIdentifier.split(":")[0]! : r.storeIdentifier;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const firstRow = new Map<string, EditLineRow>();
  for (const r of allRows) if (!firstRow.has(r.storeIdentifier)) firstRow.set(r.storeIdentifier, r);
  const ctx: CommitContext = { deps, app, edit: locked, actor, created: { ...locked.created }, steps, pricePoints: new Map(), deadline: started + budget };
  await deps.db.update(E).set({ steps }).where(eq(E.id, edit.id));
  let fatal: string | null = null;
  try {
    for (const [key, rows] of groups) {
      if (Date.now() - started > budget) break;
      if (fatal) { await failSteps(ctx, key, fatal); await finish(ctx, rows, rows.map(() => ({ ok: false, error: fatal! }))); continue; }
      let outcomes: MaybeOutcome[];
      try {
        outcomes = kind === "apple" ? await commitApple(ctx, key, rows, firstRow.get(key)) : await commitPlay(ctx, key, rows);
      } catch (e) {
        if (e instanceof OutOfTime) break;
        const msg = storeMessage(kind, e);
        if (e instanceof FatalStoreError || isCredentialError(e)) fatal = msg;
        await failSteps(ctx, key, msg);
        const done = e instanceof FatalStoreError ? e.done : [];
        outcomes = rows.map((_, i) => done[i] ?? { ok: false, error: msg });
      }
      await finish(ctx, rows, outcomes);
    }
  } finally {
    const all = await editRows(deps, edit.id);
    const states = [...all.map((r) => r.status), ...Object.values(ctx.steps).flatMap((s) => [s.create?.status, s.availability?.status].filter((x): x is ProductEditStep["status"] => !!x))];
    const left = states.filter((x) => x === "pending").length;
    const ok = states.filter((x) => x === "succeeded").length;
    const failed = states.filter((x) => x === "failed").length;
    const status = left ? "committing" : failed && ok ? "partially_committed" : failed ? "failed" : "committed";
    const end = deps.now();
    await deps.db.update(E).set({ status, lockedUntil: null, created: ctx.created, steps: ctx.steps, updatedAt: end, ...(left ? {} : { committedAt: end }) }).where(eq(E.id, edit.id));
  }
  // The cache shows what the store has now (best effort: the commit already happened).
  const after = (await findEdit(deps, edit.projectId, edit.id))!;
  if (after.status !== "committing") await refreshStorePrices(deps, app).catch(() => undefined);
  return after;
}

const stepPending = (s: ProductEditSteps) => s.create?.status === "pending" || s.availability?.status === "pending";

/** Records a step of a product and keeps it on the edit at once, so an interrupted commit never repeats a done step. */
async function setStep(ctx: CommitContext, id: string, step: "create" | "availability", value: ProductEditStep) {
  const s = (ctx.steps[id] ??= { new: false });
  s[step] = { ...value, at: ctx.deps.now().getTime() };
  await ctx.deps.db.update(schema.productEdits).set({ steps: ctx.steps }).where(eq(schema.productEdits.id, ctx.edit.id));
}

/** A product's steps left pending fail with this message (the store refused, or an earlier step failed). */
async function failSteps(ctx: CommitContext, id: string, msg: string) {
  const s = ctx.steps[id];
  if (!s) return;
  if (s.create?.status === "pending") await setStep(ctx, id, "create", { status: "failed", error: msg });
  if (s.availability?.status === "pending") await setStep(ctx, id, "availability", { status: "failed", error: s.create?.status === "failed" ? `Not set: the product was not created. ${msg}` : msg });
}

interface CommitContext {
  deps: Deps;
  app: App;
  edit: EditRow;
  actor: AuditActor;
  /** Store ids of products this edit created (kept on the edit, so a retry does not create them twice). */
  created: Record<string, string>;
  /** App Store: each product's create and availability steps (kept on the edit). */
  steps: Record<string, ProductEditSteps>;
  /** App Store Connect's territories, read once per commit when availability is "all". */
  territories?: string[];
  pricePoints: Map<string, { id: string; customerPrice: string }[]>;
  /** Date.now() after which no new store write starts. */
  deadline: number;
}

const isCredentialError = (e: unknown) => (e instanceof ConnectError && e.kind === "credentials") || (e instanceof GoogleApiError && e.kind === "credentials");

function storeMessage(kind: "apple" | "play", e: unknown): string {
  if (e instanceof FatalStoreError) return e.message;
  if (e instanceof ConnectError) {
    if (e.kind === "credentials") return `App Store Connect refused the API key (${e.status || "no answer"}). Changing prices needs a team key with the App Manager role.`;
    return /^App Store Connect/.test(e.message) ? e.message : `App Store Connect: ${e.message}`;
  }
  if (e instanceof GoogleApiError) {
    if (e.kind === "credentials") return `Google Play refused the service account: ${e.message} Changing prices needs the "Manage store presence" permission.`;
    if (e.kind === "transient") return `Google Play could not be reached (${e.message}). Retry later.`;
    return `Google Play: ${e.message.replace(/^\d{3} /, "")}`;
  }
  if (e instanceof StoreOpError) return e.message;
  console.error("product editor: commit failed", e);
  return `${kind === "apple" ? "App Store Connect" : "Google Play"} could not be updated: ${e instanceof Error ? e.message : String(e)}`;
}

async function finish(ctx: CommitContext, rows: EditLineRow[], outcomes: MaybeOutcome[]) {
  const { deps } = ctx;
  const now = deps.now();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!, o = outcomes[i];
    if (!o) continue;
    await deps.db.update(schema.productEditRows).set({ status: o.ok ? "succeeded" : "failed", error: o.ok ? o.note ?? null : (o.error ?? "Failed.").slice(0, 2000), attempts: r.attempts + 1, updatedAt: now })
      .where(and(eq(schema.productEditRows.editId, r.editId), eq(schema.productEditRows.idx, r.idx)));
    await writeAudit(deps, ctx.app.projectId, ctx.actor, {
      actionType: "store_price_changed", targetType: "product", targetIdentifier: r.storeIdentifier,
      data: {
        app_id: ctx.app.id, store: ctx.app.type, edit_id: r.editId, line: r.line, territory: r.territory, currency: r.currency,
        old_amount_micros: r.oldMicros, new_amount_micros: r.newMicros, result: o.ok ? (o.unchanged ? "unchanged" : "succeeded") : "failed", ...(o.ok ? {} : { error: o.error }),
      },
    });
  }
}

async function productCreated(ctx: CommitContext, storeIdentifier: string, storeId: string, product: Record<string, string | null>) {
  const { deps, app } = ctx;
  ctx.created[storeIdentifier] = storeId;
  await deps.db.update(schema.productEdits).set({ created: ctx.created }).where(eq(schema.productEdits.id, ctx.edit.id));
  // Like an import: the new store product is in the catalog too.
  await deps.db.insert(schema.products).values({
    id: newId("prod", 14), projectId: app.projectId, appId: app.id, storeIdentifier, type: product.type ?? "subscription",
    displayName: product.display_name ?? null, duration: product.type === "subscription" ? product.duration ?? null : null, createdAt: deps.now(),
  }).onConflictDoNothing();
  await writeAudit(deps, app.projectId, ctx.actor, {
    actionType: "store_product_created", targetType: "product", targetIdentifier: storeIdentifier,
    data: { app_id: app.id, store: app.type, edit_id: ctx.edit.id, store_id: storeId, type: product.type, duration: product.duration, display_name: product.display_name },
  });
}

// ---- App Store Connect writes ---------------------------------------------------------------------------------------

const ASC_PERIOD: Record<string, string> = { P1W: "ONE_WEEK", P1M: "ONE_MONTH", P2M: "TWO_MONTHS", P3M: "THREE_MONTHS", P6M: "SIX_MONTHS", P1Y: "ONE_YEAR" };
const ASC_IAP: Record<string, "CONSUMABLE" | "NON_CONSUMABLE" | "NON_RENEWING_SUBSCRIPTION"> = { consumable: "CONSUMABLE", non_consumable: "NON_CONSUMABLE", non_renewing_subscription: "NON_RENEWING_SUBSCRIPTION" };

/**
 * Price points of these territories (cached for the commit), fetched 20 territories a call. Throws OutOfTime when the
 * budget runs out between two calls, so a long list never holds the commit lock past its time.
 */
async function pointsFor(ctx: CommitContext, api: AppStoreConnectApi, sub: boolean, ref: string, territories: string[]) {
  const key = (t: string) => `${sub ? "s" : "i"}|${ref}|${t}`;
  const missing = [...new Set(territories)].filter((t) => !ctx.pricePoints.has(key(t)));
  for (let i = 0; i < missing.length; i += 20) {
    if (Date.now() > ctx.deadline) throw new OutOfTime();
    const chunk = missing.slice(i, i + 20);
    const got = sub ? await api.subscriptionPricePoints(ref, chunk) : await api.inAppPurchasePricePoints(ref, chunk);
    for (const t of chunk) ctx.pricePoints.set(key(t), got.get(t) ?? []);
  }
  return (t: string) => ctx.pricePoints.get(key(t)) ?? [];
}

/** The price point with exactly this price, or a message naming the nearest ones. */
function matchPoint(points: { id: string; customerPrice: string }[], micros: number, territory: string, currency: string): { id: string } | { error: string } {
  const exact = points.find((p) => decimalMicros(p.customerPrice) === micros);
  if (exact) return exact;
  if (!points.length) return { error: `App Store Connect has no price points in ${territory} for this product.` };
  const near = [...points].sort((a, b) => Math.abs((decimalMicros(a.customerPrice) ?? 0) - micros) - Math.abs((decimalMicros(b.customerPrice) ?? 0) - micros)).slice(0, 2)
    .map((p) => p.customerPrice).sort((a, b) => Number(a) - Number(b));
  return { error: `The App Store has no price of ${microsText(micros, currency)} ${currency} in ${territory}. The nearest App Store prices are ${near.join(" and ")}.` };
}

/**
 * A price change whose store price moved since the upload (it is neither the file's current price nor its new one) is
 * not written: someone changed it in the store meanwhile, and the reviewed diff no longer says what the commit does.
 */
function movedSinceUpload(kind: "apple" | "play", r: EditLineRow, nowMicros: number | null): Outcome | null {
  if (r.kind !== "price_change" || nowMicros === r.oldMicros || nowMicros === r.newMicros) return null;
  const text = (m: number | null) => (m === null ? "no price" : `${microsText(m, r.currency)} ${r.currency}`);
  return { ok: false, error: `The price in ${r.territory} changed in ${STORE_NAME[kind]} after this file was uploaded (${text(nowMicros)} now, ${text(r.oldMicros)} in the file). Upload a new file to change it.` };
}

/** The territories an availability choice names: every current App Store territory minus `exclude`, or exactly `territories`. */
export function availabilityTerritories(a: ProductEditAvailability, all: string[]): { territories: string[] } | { error: string } {
  const known = new Set(all);
  const unknown = [...(a.territories ?? []), ...(a.exclude ?? [])].filter((t) => !known.has(t));
  if (unknown.length) return { error: `${unknown.slice(0, 5).join(", ")} ${unknown.length === 1 ? "is not an App Store territory" : "are not App Store territories"}.` };
  const exclude = new Set(a.exclude ?? []);
  const territories = a.mode === "all" ? all.filter((t) => !exclude.has(t)) : [...new Set(a.territories ?? [])];
  if (!territories.length) return { error: "The availability names no territory: choose at least one." };
  return { territories: territories.sort() };
}

/**
 * Sets a product's availability as the edit chose it, unless App Store Connect already has exactly that. Records the
 * step (with the territories added and removed) and audits the write. A refused key stops the commit.
 */
async function applyAvailability(ctx: CommitContext, api: AppStoreConnectApi, id: string, kind: AvailabilityKind, ref: string): Promise<ProductEditStep> {
  const choice = ctx.edit.options.availability!;
  const audit = (step: ProductEditStep) => writeAudit(ctx.deps, ctx.app.projectId, ctx.actor, {
    actionType: "store_availability_changed", targetType: "product", targetIdentifier: id,
    data: {
      app_id: ctx.app.id, store: ctx.app.type, edit_id: ctx.edit.id, store_id: ref, territories: step.territories ?? null, available_in_new_territories: choice.available_in_new_territories,
      added: step.added ?? [], removed: step.removed ?? [], result: step.status === "failed" ? "failed" : step.note ? "unchanged" : "succeeded", ...(step.error ? { error: step.error } : {}),
    },
  });
  let step: ProductEditStep;
  try {
    if (choice.mode === "all" && !ctx.territories) ctx.territories = [...(await api.territories()).keys()];
    const want = availabilityTerritories(choice, ctx.territories ?? (choice.territories ?? []));
    if ("error" in want) step = { status: "failed", error: want.error };
    else {
      const now = await api.availability(kind, ref);
      const had = new Set(now?.territories ?? []);
      const added = want.territories.filter((t) => !had.has(t));
      const removed = now ? now.territories.filter((t) => !want.territories.includes(t)) : [];
      const base = { territories: want.territories.length, added, removed, available_in_new_territories: choice.available_in_new_territories };
      if (now && !now.truncated && !added.length && !removed.length && now.availableInNewTerritories === choice.available_in_new_territories) {
        step = { status: "succeeded", note: "Already available in these territories.", ...base };
      } else {
        await api.setAvailability(kind, ref, want.territories, choice.available_in_new_territories);
        step = { status: "succeeded", ...base };
      }
    }
  } catch (e) {
    const msg = storeMessage("apple", e);
    await setStep(ctx, id, "availability", { status: "failed", error: msg });
    await audit({ status: "failed", error: msg });
    if (isCredentialError(e)) throw new FatalStoreError(msg);
    return { status: "failed", error: msg };
  }
  await setStep(ctx, id, "availability", step);
  await audit(step);
  return step;
}

/**
 * One App Store product: create (new products), then availability (when the edit's availability applies to it), then
 * prices. Prices wait for availability: Apple refuses subscription prices where the product is not available, and a
 * price row is never taken as consent to sell in a territory. `meta` is any row of the product (its type and name).
 */
async function commitApple(ctx: CommitContext, id: string, rows: EditLineRow[], meta: EditLineRow | undefined): Promise<MaybeOutcome[]> {
  const { deps, app } = ctx;
  const api = ascApi(deps, app);
  const today = ascToday(deps.now());
  const st = (ctx.steps[id] ??= { new: meta?.kind === "new_product" });
  let ref: string | null = ctx.created[id] ?? null;
  let isSub: boolean;
  if (st.new) {
    const p = meta?.product ?? {};
    isSub = p.type === "subscription";
    if (!ref) {
      try {
        // Only new products need the App Store Connect app: the other products of the file still commit.
        if (!app.bundleId) throw new StoreOpError("invalid", "The app has no bundle ID. Add it in the app's settings.");
        const ascApp = await api.appByBundleId(app.bundleId);
        if (!ascApp) throw new StoreOpError("invalid", `App Store Connect has no app with bundle ID ${app.bundleId} that this API key can see.`);
        const name = (p.display_name ?? id).slice(0, 64);
        try {
          const created = isSub
            ? await api.createSubscription(await api.subscriptionGroup(ascApp.id, p.group ?? "Subscriptions"), { name, productId: id, subscriptionPeriod: ASC_PERIOD[p.duration ?? ""] ?? "ONE_MONTH" })
            : await api.createInAppPurchase(ascApp.id, { name, productId: id, inAppPurchaseType: ASC_IAP[p.type ?? ""] ?? "NON_CONSUMABLE" });
          ref = created.data.id;
        } catch (e) {
          // An earlier attempt's create went through at Apple but its answer never arrived: Apple now refuses the product
          // id as taken, so the retry carries on with the product that attempt made.
          if (!(e instanceof ConnectError && e.kind === "conflict") || !rows.some((r) => r.attempts > 0)) throw e;
          const made = (await listStoreProducts(deps, app)).items.find((i) => i.store_identifier === id && i.ref?.kind === (isSub ? "asc_subscription" : "asc_iap"));
          if (!made?.ref || !("id" in made.ref)) throw e;
          ref = made.ref.id;
        }
      } catch (e) {
        await setStep(ctx, id, "create", { status: "failed", error: storeMessage("apple", e) });
        throw e;
      }
      await productCreated(ctx, id, ref, p);
    }
    if (st.create?.status !== "succeeded") await setStep(ctx, id, "create", { status: "succeeded", note: `App Store Connect id ${ref}` });
  } else {
    const [listing] = await deps.db.select().from(schema.storeListings).where(and(eq(schema.storeListings.appId, app.id), eq(schema.storeListings.storeIdentifier, id))).limit(1);
    ref = listing?.storeRef ?? null;
    if (!ref) {
      await failSteps(ctx, id, `${id} is no longer in App Store Connect.`);
      return rows.map(() => ({ ok: false, error: `${id} is no longer in App Store Connect.` }));
    }
    isSub = listing!.type === "subscription";
  }

  if (Date.now() > ctx.deadline) return rows.map(() => null);
  if (st.availability?.status === "pending") {
    const done = await applyAvailability(ctx, api, id, isSub ? "subscription" : "iap", ref);
    if (done.status !== "succeeded") return rows.map(() => ({ ok: false, error: `Not priced: availability did not save, and prices wait for it. ${done.error ?? ""}`.trim() }));
  } else if (st.availability?.status === "failed") {
    return rows.map(() => ({ ok: false, error: "Not priced: availability did not save, and prices wait for it. Retry to finish this product." }));
  }
  if (!rows.length) return [];
  if (Date.now() > ctx.deadline) return rows.map(() => null);
  if (isSub) {
    const preserve = ctx.edit.options.preserve_current_price !== false;
    // A row may have gone through in a run that was cut off: read the current prices first and skip rows already at
    // their price. Apple keeps one scheduled change per territory and a new price replaces it, so territories with a
    // change scheduled for later are left alone. Then the price points of every territory of the product in a few calls.
    const schedule = await api.subscriptionPriceSchedule(ref, today);
    if (schedule.truncated) return rows.map(() => ({ ok: false, error: `${id} has more prices than RevenueDot reads at once; change its prices in App Store Connect.` }));
    const scheduled = new Set(schedule.scheduled);
    const points = await pointsFor(ctx, api, true, ref, rows.filter((r) => !scheduled.has(r.territory)).map((r) => r.territory));
    const out: MaybeOutcome[] = [];
    for (const r of rows) {
      if (scheduled.has(r.territory)) {
        out.push({ ok: false, error: `${id} has a price change scheduled in App Store Connect in ${r.territory}. A new price would replace it: change the price in App Store Connect, or remove the scheduled change and retry.` });
        continue;
      }
      if (Date.now() > ctx.deadline) { out.push(null); continue; }
      const now = schedule.current.find((p) => p.territory === r.territory);
      const nowMicros = now ? decimalMicros(now.customerPrice) : null;
      if (nowMicros !== null && nowMicros === r.newMicros) { out.push({ ok: true, unchanged: true, note: "Already at this price." }); continue; }
      const moved = movedSinceUpload("apple", r, nowMicros);
      if (moved) { out.push(moved); continue; }
      try {
        const m = matchPoint(points(r.territory), r.newMicros, r.territory, r.currency);
        if ("error" in m) { out.push({ ok: false, error: m.error }); continue; }
        await api.createSubscriptionPrice(ref, r.territory, m.id, preserve);
        out.push({ ok: true });
      } catch (e) {
        // The rows written before the refusal keep their success.
        if (isCredentialError(e)) throw new FatalStoreError(storeMessage("apple", e), out);
        out.push({ ok: false, error: storeMessage("apple", e) });
      }
    }
    return out;
  }

  // In-app purchases: one schedule for the product, keeping the manual prices nobody changed. Writing a schedule replaces
  // the whole one, so a product with a price scheduled for a later date, or a list RevenueDot could not read to the end,
  // is left alone rather than losing those prices.
  const schedule = await api.inAppPurchaseSchedule(ref, today);
  if (schedule?.scheduled.length) {
    return rows.map(() => ({ ok: false, error: `${id} has a price change scheduled in App Store Connect (${schedule.scheduled.join(", ")}). Writing its prices would remove it: change the prices in App Store Connect, or remove the scheduled change and retry.` }));
  }
  if (schedule?.truncated) return rows.map(() => ({ ok: false, error: `${id} has more manual prices than RevenueDot reads at once; change its prices in App Store Connect.` }));
  const manual = new Map<string, string>();
  for (const p of schedule?.manual ?? []) if (p.pricePointId) manual.set(p.territory, p.pricePointId);
  const points = await pointsFor(ctx, api, false, ref, rows.map((r) => r.territory));
  if (Date.now() > ctx.deadline) return rows.map(() => null);
  // Each territory's price now: its manual price, else Apple's automatic one.
  const nowPrice = new Map<string, number | null>();
  for (const p of [...(schedule?.automatic ?? []), ...(schedule?.manual ?? [])]) nowPrice.set(p.territory, decimalMicros(p.customerPrice));
  const out: Outcome[] = [];
  const applied: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const moved = movedSinceUpload("apple", r, nowPrice.get(r.territory) ?? null);
    if (moved) { out[i] = moved; continue; }
    const m = matchPoint(points(r.territory), r.newMicros, r.territory, r.currency);
    if ("error" in m) { out[i] = { ok: false, error: m.error }; continue; }
    manual.set(r.territory, m.id);
    applied.push(i);
  }
  if (!applied.length) return out;
  const baseTerritory = schedule?.baseTerritory ?? (rows.some((r) => r.territory === "USA") ? "USA" : rows[applied[0]!]!.territory);
  if (!manual.has(baseTerritory)) {
    for (const i of applied) out[i] = { ok: false, error: `${id} needs a price in its base territory ${baseTerritory} first.` };
    return out;
  }
  try {
    await api.setInAppPurchaseSchedule(ref, baseTerritory, [...manual.values()].map((pricePointId) => ({ pricePointId })));
    for (const i of applied) out[i] = { ok: true };
  } catch (e) {
    if (isCredentialError(e)) throw e;
    const msg = storeMessage("apple", e);
    for (const i of applied) out[i] = { ok: false, error: msg };
  }
  return out;
}

// ---- Google Play writes ---------------------------------------------------------------------------------------------

async function commitPlay(ctx: CommitContext, subscriptionId: string, rows: EditLineRow[]): Promise<MaybeOutcome[]> {
  const { deps, app } = ctx;
  const { client } = googleClientFor(deps.stores, deps.fetch);
  const row = app as AppRow;
  let sub: PlaySubscription | null;
  try { sub = await client.getSubscription(row, subscriptionId); } catch (e) {
    if (e instanceof GoogleApiError && e.status === 404) sub = null;
    else throw e;
  }
  const planOf = (r: EditLineRow) => r.storeIdentifier.split(":")[1]!;
  const newPlans = new Map<string, EditLineRow[]>();
  for (const r of rows) if (r.kind === "new_product") newPlans.set(planOf(r), [...(newPlans.get(planOf(r)) ?? []), r]);
  const regional = (rs: EditLineRow[]) => rs.map((r) => ({ regionCode: r.territory, newSubscriberAvailability: true, price: microsMoney(r.newMicros, r.currency) }));
  const planFor = (bp: string, rs: EditLineRow[]): PlayBasePlan => ({ basePlanId: bp, autoRenewingBasePlanType: { billingPeriodDuration: rs[0]!.product?.duration ?? "P1M" }, regionalConfigs: regional(rs) });
  const out: MaybeOutcome[] = rows.map(() => null);
  const settle = (match: (r: EditLineRow) => boolean, o: Outcome) => rows.forEach((r, i) => { if (!out[i] && match(r)) out[i] = o; });

  if (!sub) {
    // A new subscription: created with its base plans (as drafts), then each plan is activated below.
    if (rows.some((r) => r.kind !== "new_product")) return rows.map(() => ({ ok: false, error: `${subscriptionId} is no longer in Google Play.` }));
    const title = (rows[0]!.product?.display_name ?? subscriptionId).slice(0, 55);
    const languageCode = await client.defaultLanguage(row);
    await client.createSubscriptionWithBasePlans(row, subscriptionId, { languageCode, title }, [...newPlans].map(([bp, rs]) => planFor(bp, rs)));
  } else {
    // Changes to existing base plans, plus base plans this edit adds; skip rows whose price is already there (a retry).
    const plans: PlayBasePlan[] = (sub.basePlans ?? []).map((b) => ({ ...b, regionalConfigs: (b.regionalConfigs ?? []).map((c) => ({ ...c })) }));
    let changed = false;
    for (const [bp, rs] of [...newPlans]) {
      const existing = plans.find((b) => b.basePlanId === bp);
      if (!existing) { plans.push(planFor(bp, rs)); changed = true; continue; }
      // A base plan this file adds that is already in Play: written by an earlier attempt of this edit (recorded, or a
      // row was sent before), or made elsewhere after the upload. Someone else's plan is left alone: its prices are not
      // overwritten and it is not activated.
      if (!ctx.created[`${subscriptionId}:${bp}`] && !rs.some((r) => r.attempts > 0)) {
        settle((r) => r.kind === "new_product" && planOf(r) === bp, { ok: false, error: `Base plan ${bp} of ${subscriptionId} was created in Google Play after this file was uploaded, so the product editor leaves it alone. Upload a new file to change its prices.` });
        newPlans.delete(bp);
        continue;
      }
      for (const r of rs) changed = setRegion(existing, r) || changed;
    }
    rows.forEach((r, i) => {
      if (r.kind !== "price_change") return;
      const plan = plans.find((b) => b.basePlanId === planOf(r));
      if (!plan) { out[i] = { ok: false, error: `Base plan ${planOf(r)} is no longer in Google Play.` }; return; }
      const cfg = plan.regionalConfigs!.find((c) => c.regionCode === r.territory);
      if (cfg && moneyMicros(cfg.price) === r.newMicros && cfg.price?.currencyCode === r.currency) { out[i] = { ok: true, unchanged: true, note: "Already at this price." }; return; }
      const moved = movedSinceUpload("play", r, cfg ? moneyMicros(cfg.price) : null);
      if (moved) { out[i] = moved; return; }
      changed = setRegion(plan, r) || changed;
    });
    if (changed) {
      try {
        await client.patchSubscriptionBasePlans(row, { ...sub, basePlans: plans });
      } catch (e) {
        if (isCredentialError(e)) throw new FatalStoreError(storeMessage("play", e), out);
        // Rows already at their price keep that outcome; the others share Play's refusal.
        const msg = storeMessage("play", e);
        return rows.map((_, i) => out[i] ?? { ok: false, error: msg });
      }
    }
    settle((r) => r.kind === "price_change", { ok: true });
  }

  // The new base plans are in Play now: all of them join the catalog (once), then each goes on sale.
  for (const [bp, rs] of newPlans) if (!ctx.created[`${subscriptionId}:${bp}`]) await productCreated(ctx, `${subscriptionId}:${bp}`, `${subscriptionId}:${bp}`, rs[0]!.product ?? {});
  for (const bp of newPlans.keys()) {
    let o: Outcome = { ok: true };
    try { await client.activateBasePlan(row, subscriptionId, bp); } catch (e) {
      if (isCredentialError(e)) throw new FatalStoreError(storeMessage("play", e), out);
      // Already active (a retry) is fine: Play's own state decides, not the wording of its error.
      const now = await client.getSubscription(row, subscriptionId).catch(() => null);
      if (now?.basePlans?.find((b) => b.basePlanId === bp)?.state !== "ACTIVE") o = { ok: false, error: `The base plan was created but not activated: ${storeMessage("play", e)} Activate it in Play Console.` };
    }
    settle((r) => r.kind === "new_product" && planOf(r) === bp, o);
  }
  return rows.map((_, i) => out[i] ?? { ok: true });
}

function setRegion(plan: PlayBasePlan, r: EditLineRow): boolean {
  const configs = plan.regionalConfigs ?? (plan.regionalConfigs = []);
  const cfg = configs.find((c) => c.regionCode === r.territory);
  const price = microsMoney(r.newMicros, r.currency);
  if (cfg) {
    if (moneyMicros(cfg.price) === r.newMicros && cfg.price?.currencyCode === r.currency) return false;
    cfg.price = price;
  } else configs.push({ regionCode: r.territory, newSubscriberAvailability: true, price });
  return true;
}

// ---- Answers --------------------------------------------------------------------------------------------------------

export function editShape(e: Omit<EditRow, "csv">, rows?: EditLineRow[]) {
  const counts = rows ? { pending: rows.filter((r) => r.status === "pending").length, succeeded: rows.filter((r) => r.status === "succeeded").length, failed: rows.filter((r) => r.status === "failed").length } : undefined;
  return {
    object: "product_edit" as const, id: e.id, app_id: e.appId, store: e.store, status: e.status, file_name: e.fileName,
    created_at: e.createdAt.getTime(), updated_at: e.updatedAt.getTime(), committed_at: e.committedAt?.getTime() ?? null, created_by: e.createdBy,
    errors: e.errors, warnings: e.warnings, summary: e.summary, options: { ...e.options, ...(storeKind(e.store) === "apple" ? { availability: e.options.availability ?? null } : {}) },
    ...(counts ? { results: counts } : {}),
    ...(rows && storeKind(e.store) === "apple" ? { products: productsShape(e, rows) } : {}),
    ...(rows ? { rows: rows.map(rowShape) } : {}),
  };
}

type StepOut = { status: string; error?: string | null; note?: string | null; territories?: number; added?: string[]; removed?: string[]; available_in_new_territories?: boolean; updated_at?: number | null };
const stepOut = (x: ProductEditStep): StepOut => ({
  status: x.status, error: x.error ?? null, note: x.note ?? null,
  ...(x.territories !== undefined ? { territories: x.territories, added: x.added ?? [], removed: x.removed ?? [], available_in_new_territories: x.available_in_new_territories } : {}),
  updated_at: x.at ?? null,
});

/**
 * Each App Store product of an edit with its three steps, apart from the price diff: `create` (new products),
 * `availability` (where it is sold: `not_chosen` until the user chooses, `not_needed` for existing products left as they
 * are) and `price` (its rows).
 */
export function productsShape(e: Pick<EditRow, "store" | "steps" | "created" | "options">, rows: EditLineRow[]) {
  const steps = stepsOf(e, rows);
  const byId = new Map<string, EditLineRow[]>();
  for (const r of rows) { const l = byId.get(r.storeIdentifier); if (l) l.push(r); else byId.set(r.storeIdentifier, [r]); }
  return Object.entries(steps).map(([id, s]) => {
    const rs = byId.get(id) ?? [];
    const n = (st: string) => rs.filter((r) => r.status === st).length;
    const price = { status: !rs.length ? "not_needed" : n("pending") ? "pending" : n("failed") ? "failed" : "succeeded", succeeded: n("succeeded"), failed: n("failed"), pending: n("pending") };
    const availability: StepOut = s.availability ? stepOut(s.availability) : availabilityTarget(e.options, s) ? { status: "pending" } : { status: s.new ? "not_chosen" : "not_needed" };
    return {
      object: "product_edit_product" as const, store_identifier: id, new: s.new, store_id: e.created[id] ?? null,
      create: s.new ? stepOut(s.create ?? { status: "pending" }) : { status: "not_needed" }, availability, price,
    };
  });
}

/** Failed App Store steps of an edit (Retry sets them back to pending). */
export const failedSteps = (e: Pick<EditRow, "steps">) => Object.values(e.steps ?? {}).flatMap((s) => [s.create, s.availability]).filter((x) => x?.status === "failed").length;

/** App Store Connect's territories with their currency, for the availability picker. */
export async function storeTerritories(deps: Deps, row: App): Promise<{ id: string; currency: string }[]> {
  const app = await openForStore(deps, row);
  if (storeKind(app.type) !== "apple") throw new StoreOpError("unsupported", "Territory availability is set for App Store products only; Google Play base plans are sold where they have a price.");
  requireCredentials(app, "apple", false);
  try {
    return [...(await ascApi(deps, app).territories())].map(([id, currency]) => ({ id, currency })).sort((a, b) => a.id.localeCompare(b.id));
  } catch (e) { throw fromConnect(e); }
}

export function rowShape(r: EditLineRow) {
  return {
    object: "product_edit_row" as const, idx: r.idx, kind: r.kind, line: r.line, store_identifier: r.storeIdentifier, territory: r.territory, currency: r.currency,
    old_amount_micros: r.oldMicros, new_amount_micros: r.newMicros,
    change_percent: r.oldMicros ? Math.round((r.newMicros / r.oldMicros - 1) * 1000) / 10 : null,
    product: r.product ?? null, status: r.status, error: r.error, attempts: r.attempts, updated_at: r.updatedAt?.getTime() ?? null,
  };
}

// ---- Read-only setup inspection -------------------------------------------------------------------------------------

type Part<T> = { status: "configured"; value: T } | { status: "not_configured" } | { status: "no_access"; message: string };

/**
 * What App Store Connect has for one product, read live and changing nothing: the product and its group, its current
 * price schedule, and where it is sold. An empty part (`not_configured`) is told apart from one this key may not read
 * (`no_access`), so a missing availability is never mistaken for a permission problem.
 */
export async function productSetup(deps: Deps, row: App, storeIdentifier: string) {
  const app = await openForStore(deps, row);
  if (storeKind(app.type) !== "apple") throw new StoreOpError("unsupported", "Product setup is read for App Store products only.");
  requireCredentials(app, "apple", false);
  const api = ascApi(deps, app);
  let item;
  try { item = (await listStoreProducts(deps, app)).items.find((i) => i.store_identifier === storeIdentifier); } catch (e) { throw fromConnect(e); }
  const ref = item?.ref && "id" in item.ref ? item.ref : null;
  if (!item || !ref) throw new StoreOpError("not_found", `${storeIdentifier} is not in App Store Connect for this app.`, "store_identifier");
  const isSub = ref.kind === "asc_subscription";
  const today = ascToday(deps.now());
  const part = async <T>(read: () => Promise<T | null>): Promise<Part<T>> => {
    try {
      const value = await read();
      return value === null ? { status: "not_configured" } : { status: "configured", value };
    } catch (e) {
      if (e instanceof ConnectError && e.kind === "credentials") return { status: "no_access", message: `App Store Connect refused this read (${e.status}). Reading prices and availability needs a team key with the App Manager role.` };
      throw fromConnect(e);
    }
  };
  const price = (p: { territory: string; currency: string | null; customerPrice: string; startDate: string | null; manual?: boolean }) => ({ territory: p.territory, currency: p.currency, customer_price: p.customerPrice, start_date: p.startDate, ...(p.manual !== undefined ? { manual: p.manual } : {}) });
  const prices = await part(async () => {
    if (isSub) {
      const s = await api.subscriptionPriceSchedule(ref.id, today);
      return s.current.length || s.scheduled.length ? { base_territory: null, prices: s.current.map(price), scheduled_territories: s.scheduled, truncated: s.truncated } : null;
    }
    const s = await api.inAppPurchaseSchedule(ref.id, today);
    return s ? { base_territory: s.baseTerritory, prices: [...s.manual, ...s.automatic].map(price).sort((a, b) => a.territory.localeCompare(b.territory)), scheduled_territories: s.scheduled, truncated: s.truncated } : null;
  });
  const availability = await part(() => api.availability(isSub ? "subscription" : "iap", ref.id));
  const flat = <T extends object>(p: Part<T>) => (p.status === "configured" ? { status: p.status, ...p.value } : p);
  return {
    object: "app_store_product_setup" as const, app_id: app.id, store_identifier: item.store_identifier, store_id: ref.id, type: item.type,
    display_name: item.display_name, duration: item.duration, store_state: item.store_state, group: item.group,
    price_schedule: flat(prices),
    availability: availability.status === "configured"
      ? { status: "configured" as const, available_in_new_territories: availability.value.availableInNewTerritories, territory_count: availability.value.territories.length, territories: availability.value.territories, truncated: availability.value.truncated }
      : availability,
  };
}
