import { and, eq, gte, lt, sql } from "drizzle-orm";
import { schema, type DB } from "@revenuedot/db";
import { guardedFetch, OutboundRefused } from "../outbound.js";
import { unseal, type SecretKey } from "../secrets.js";
import { resyncAppleAdsNames } from "../../repo/attribution.js";

/**
 * Apple Search Ads (prd/integrations/PRD.md, "Apple Search Ads"). Attribution needs no setup: the SDK's AdServices token
 * is resolved with Apple and stored as `$appleAdsCampaignId`, `$appleAdsAdGroupId` … (services/attribution.ts).
 * This adds campaign reporting:
 * - `appleAdsReport`: customers first seen in a period, grouped by their Apple Search Ads campaign, with paying
 *   customers and revenue (USD, production) to date.
 * - `syncAppleAdsNames`: campaign and ad group names from the Apple Ads Platform API
 *   (https://developer.apple.com/documentation/apple-ads-platform-api), signed in with the API user's ES256 client
 *   secret, kept on the project's `apple_search_ads` connection. It replaced the Campaign Management API v5, which
 *   Apple turns off on January 26, 2027. The OAuth flow and `searchadsorg` scope are the same, so stored credentials
 *   keep working. Requests are scoped to an ad account, found with `GET /v1/acls`; the stored `org_id` (an
 *   organization ID under v5) may be an ad account ID or the organization ID that owns the ad accounts.
 */

export const APPLE_TOKEN_URL = "https://appleid.apple.com/auth/oauth2/token";
export const APPLE_ADS_API = "https://api.ads.apple.com/v1";
/** Query endpoints cap `pageSize` at 1000 (QueryPagination). */
const PAGE_SIZE = 1000;
/** At most this many pages per query, so a broken pagination answer can't loop forever. */
const MAX_PAGES = 50;

const I = schema.integrations;

export class AppleAdsError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

const b64url = (b: Uint8Array | string) => {
  const bytes = typeof b === "string" ? new TextEncoder().encode(b) : b;
  let s = "";
  for (const x of bytes) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  if (n < 0x100) return [0x81, n];
  return [0x82, n >> 8, n & 0xff];
}

/**
 * Apple's key file is SEC1 ("BEGIN EC PRIVATE KEY", from `openssl ecparam -genkey`); WebCrypto imports PKCS #8. A SEC1
 * key is wrapped as PrivateKeyInfo { version 0, { id-ecPublicKey, prime256v1 }, OCTET STRING(sec1) }.
 */
export function pemToPkcs8(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  let der: Uint8Array;
  try { der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0)); } catch { throw new AppleAdsError("The private key is not a PEM file."); }
  if (!/BEGIN EC PRIVATE KEY/.test(pem)) return Uint8Array.from(der);
  const algo = [0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07];
  const octet = [0x04, ...derLen(der.length), ...der];
  const inner = [0x02, 0x01, 0x00, ...algo, ...octet];
  return Uint8Array.from([0x30, ...derLen(inner.length), ...inner]);
}

/** The ES256 client secret Apple's token endpoint takes for an Apple Search Ads API user. */
export async function appleAdsClientSecret(o: { clientId: string; teamId: string; keyId: string; privateKeyPem: string; nowMs: number }): Promise<string> {
  let key: CryptoKey;
  try { key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(o.privateKeyPem), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]); } catch (e) {
    if (e instanceof AppleAdsError) throw e;
    throw new AppleAdsError("The private key could not be read. Paste the P-256 key you generated for the API user (private-key.pem).");
  }
  const iat = Math.floor(o.nowMs / 1000);
  const input = `${b64url(JSON.stringify({ alg: "ES256", kid: o.keyId }))}.${b64url(JSON.stringify({ sub: o.clientId, aud: "https://appleid.apple.com", iat, exp: iat + 3600, iss: o.teamId }))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input)));
  return `${input}.${b64url(sig)}`;
}

async function appleJson(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<any> {
  let res: Response;
  try { res = await guardedFetch(fetchFn, url, init); } catch (e) { throw new AppleAdsError(e instanceof OutboundRefused ? e.message : `Apple could not be reached: ${e instanceof Error ? e.message : String(e)}`); }
  const text = await res.text().catch(() => "");
  let j: any = null;
  try { j = text ? JSON.parse(text) : null; } catch { j = null; }
  // Token errors are OAuth `{ error, error_description }`. API errors are documented as `{ error: { code, message, details[] } }`,
  // but the live API (checked 2026-12-04 with a bad token) answers `{ data, pagination, error: { errors: [{ messageCode, message }] } }`.
  const err = j?.error && typeof j.error === "object" ? j.error : null;
  const first = Array.isArray(err?.errors) ? err.errors[0] : null;
  const raw = j?.error_description ?? err?.details?.[0]?.message ?? first?.message ?? err?.message ?? first?.messageCode ?? err?.code;
  const why = typeof raw === "string" ? raw.trim().replace(/\.+$/, "") : "";
  if (!res.ok) throw new AppleAdsError(`Apple answered HTTP ${res.status}${why ? `: ${why}` : ""}.`, res.status);
  const code = err?.code ?? first?.messageCode;
  if (code) throw new AppleAdsError(`Apple answered ${code}${why && why !== code ? `: ${why}` : ""}.`);
  return j;
}

/** The answer's body: `result` in Apple's Platform API docs, `data` in the envelope the live API also uses. */
const payloadOf = (j: any): any => j?.result ?? j?.data;

/** Every row of a `POST …/query` endpoint, page by page (QueryRequest, QueryPaginationResult). */
async function queryAll(fetchFn: typeof fetch, url: string, headers: Record<string, string>, filters: unknown[]): Promise<{ id?: number | string; name?: string }[]> {
  const rows: { id?: number | string; name?: string }[] = [];
  for (let page = 0, offset = 0; page < MAX_PAGES; page++) {
    const body = { filters, pagination: { offset, pageSize: PAGE_SIZE, fetchTotalCount: true } };
    const j = await appleJson(fetchFn, url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
    const list = payloadOf(j);
    const result = Array.isArray(list) ? list : [];
    rows.push(...result);
    // `pagination.pageSize` is the number of rows returned; Apple says to compare offset + pageSize with totalCount.
    const got = typeof j?.pagination?.pageSize === "number" ? j.pagination.pageSize : result.length;
    const total = j?.pagination?.totalCount;
    offset += got;
    if (!result.length || got <= 0 || (typeof total === "number" ? offset >= total : result.length < PAGE_SIZE)) break;
  }
  return rows;
}

/**
 * The ad accounts to read: every account in the organization when the stored ID is an organization ID, else the one ad
 * account with that ID, or every account when none is stored. An organization's ID is often also the ID of one of its
 * ad accounts, so the organization wins.
 */
async function adAccountIds(fetchFn: typeof fetch, auth: Record<string, string>, stored: string | undefined): Promise<string[]> {
  const j = await appleJson(fetchFn, `${APPLE_ADS_API}/acls`, { headers: auth });
  const p = payloadOf(j);
  const acls = (Array.isArray(p?.acls) ? p.acls : Array.isArray(p) ? p : []) as { adAccount?: { id?: number | string; orgId?: number | string }; orgId?: number | string }[];
  const accounts = acls
    .map((a) => a.adAccount ?? (a.orgId !== undefined ? { id: a.orgId, orgId: a.orgId } : undefined)).filter((a): a is { id: number | string; orgId?: number | string } => a?.id !== undefined && a?.id !== null);
  if (!accounts.length) throw new AppleAdsError("This Apple Ads API user has no ad accounts.");
  const want = stored?.trim();
  if (!want) return accounts.map((a) => String(a.id));
  const own = accounts.filter((a) => String(a.id) === want);
  const inOrg = accounts.filter((a) => String(a.orgId) === want);
  const pick = inOrg.length ? inOrg : own;
  if (!pick.length) throw new AppleAdsError(`Apple Ads ID ${want} is neither an ad account nor an organization this API user can read. Its ad accounts: ${accounts.map((a) => a.id).join(", ")}.`);
  return pick.map((a) => String(a.id));
}

/** Loads campaign and ad group names into the connection. Returns how many campaigns were named. */
export async function syncAppleAdsNames(d: { db: DB; fetch: typeof fetch; now: () => Date; secretKey: SecretKey | null }, projectId: string): Promise<number> {
  const [row] = await d.db.select().from(I).where(and(eq(I.projectId, projectId), eq(I.kind, "apple_search_ads"))).limit(1);
  if (!row) throw new AppleAdsError("Apple Search Ads is not set up for this project.");
  const s = row.settings as Record<string, any>;
  const secrets = await unseal(row.secrets, d.secretKey);
  if (!s.client_id || !s.team_id || !s.key_id || !secrets.private_key) throw new AppleAdsError("Enter the client ID, team ID, key ID and private key of an Apple Ads API user to load campaign names.");
  const now = d.now();
  try {
    const clientSecret = await appleAdsClientSecret({ clientId: s.client_id, teamId: s.team_id, keyId: s.key_id, privateKeyPem: secrets.private_key, nowMs: now.getTime() });
    const q = new URLSearchParams({ grant_type: "client_credentials", client_id: s.client_id, client_secret: clientSecret, scope: "searchadsorg" });
    const tok = await appleJson(d.fetch, `${APPLE_TOKEN_URL}?${q}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } });
    if (typeof tok?.access_token !== "string") throw new AppleAdsError("Apple returned no access token.");
    const auth = { authorization: `Bearer ${tok.access_token}`, accept: "application/json" };
    const campaigns: Record<string, string> = {}, adGroups: Record<string, string> = {};
    const keep = (into: Record<string, string>) => (r: { id?: number | string; name?: string }) => { if (r.id !== undefined && r.id !== null && r.name) into[String(r.id)] = r.name; };
    // Apple answers 403 for an ad account the API can't read (a Basic account, checked live 2026-12-07); skip it, and fail
    // only when no account could be read.
    let read = 0, forbidden: AppleAdsError | undefined;
    for (const account of await adAccountIds(d.fetch, auth, s.org_id === undefined || s.org_id === null ? undefined : String(s.org_id))) {
      const headers = { ...auth, "x-ap-context": `adAccountId=${account}` };
      const c: Record<string, string> = {}, g: Record<string, string> = {};
      try {
        // Deleted campaigns and ad groups come back only when a filter asks for them; customers may still be attributed to them.
        (await queryAll(d.fetch, `${APPLE_ADS_API}/campaigns/query`, headers, [{ field: "deleted", operator: "IN", value: [false, true] }])).forEach(keep(c));
        (await queryAll(d.fetch, `${APPLE_ADS_API}/adgroups/query`, headers, [])).forEach(keep(g));
        (await queryAll(d.fetch, `${APPLE_ADS_API}/adgroups/query`, headers, [{ field: "deleted", operator: "EQUALS", value: true }])).forEach(keep(g));
      } catch (e) {
        if (e instanceof AppleAdsError && e.status === 403) { forbidden ??= new AppleAdsError(`Ad account ${account}: ${e.message}`, 403); continue; }
        throw e;
      }
      Object.assign(campaigns, c); Object.assign(adGroups, g); read++;
    }
    if (!read && forbidden) throw forbidden;
    await d.db.update(I).set({ settings: { ...row.settings, names: { campaigns, ad_groups: adGroups }, last_sync_at: now.getTime(), last_sync_error: null }, lastError: null, consecutiveFailures: 0, lastDeliveredAt: now }).where(eq(I.id, row.id));
    // Customers attributed to these campaigns now carry the names (customer_attribution, charts, audiences).
    await resyncAppleAdsNames(d.db, projectId, now);
    return Object.keys(campaigns).length;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await d.db.update(I).set({ settings: { ...row.settings, last_sync_at: now.getTime(), last_sync_error: message.slice(0, 500) }, lastError: message.slice(0, 500) }).where(eq(I.id, row.id));
    throw e instanceof AppleAdsError ? e : new AppleAdsError(message);
  }
}

/**
 * Customers first seen in [start, end) with an Apple Search Ads campaign, by campaign: customers, paying customers and
 * production revenue to date (USD; refunds negative), with names when they have been loaded.
 */
export async function appleAdsReport(db: DB, projectId: string, start: Date, end: Date) {
  const A = schema.customerAttributes, C = schema.customers, T = schema.transactions;
  const rows = await db.select({
    campaignId: A.value, customers: sql<number>`count(distinct ${C.id})::int`,
    paying: sql<number>`count(distinct ${T.customerId}) filter (where ${T.revenueUsd} > 0)::int`,
    revenue: sql<number>`coalesce(sum(${T.revenueUsd}), 0)::float8`,
  }).from(A).innerJoin(C, eq(C.id, A.customerId)).leftJoin(T, and(eq(T.customerId, C.id), eq(T.isSandbox, false)))
    .where(and(eq(C.projectId, projectId), eq(A.key, "$appleAdsCampaignId"), gte(C.firstSeen, start), lt(C.firstSeen, end)))
    .groupBy(A.value);
  const [conn] = await db.select({ settings: I.settings }).from(I).where(and(eq(I.projectId, projectId), eq(I.kind, "apple_search_ads"))).limit(1);
  const names = ((conn?.settings as Record<string, any> | undefined)?.names?.campaigns ?? {}) as Record<string, string>;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return rows.filter((r) => r.campaignId).map((r) => ({
    campaign_id: r.campaignId!, name: names[r.campaignId!] ?? null, customers: Number(r.customers), paying_customers: Number(r.paying),
    revenue: r2(Number(r.revenue)), revenue_per_customer: Number(r.customers) ? r2(Number(r.revenue) / Number(r.customers)) : 0,
  })).sort((a, b) => b.revenue - a.revenue || b.customers - a.customers);
}
