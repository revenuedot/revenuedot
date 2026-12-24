// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: a client for the RevenueDot server the migration writes to (REST API v2 plus the import endpoints).
// Docs: https://revenuedot.app/docs/migrate
import { HttpError, realSleep, requestJson, type HttpOptions } from "./http.js";
import type { RcApp, RcList, RcOffering, RcPackage, RcProduct, RcSubscription } from "./revenuecat.js";
import type { ImportCustomer } from "./convert.js";

export interface RdEntitlement { id: string; lookup_key: string; display_name: string; state?: string; products?: RcList<RcProduct> }
export interface RdOffering extends RcOffering { packages?: RcList<RcPackage> }
export interface ImportResult {
  object: "import_result";
  customers: { id: string; status: "created" | "updated" | "merged"; subscriptions: number; purchases: number; needs_token_refresh: number; notes: string[] }[];
}
/** A store subscription RevenueDot holds (GET /v2/projects/{id}/import/store_chains). */
export interface StoreChain {
  id: string; store: string; product_identifier: string; store_key: string; original_transaction_id: string | null; store_transaction_id: string | null;
  access_ends_at: number | null; customer_id: string; app_user_ids: string[]; owner_seen_in_app: boolean;
}
export interface ImportStatus {
  customers: number; subscriptions: number; needs_token_refresh: number; needs_token_refresh_by_app: Record<string, number>;
  /** When the first customers were imported into the project (ms); null before any. Servers before 2026-12-20 leave it out. */
  imported_at?: number | null;
}

export class RevenueDotClient {
  readonly base: string;
  projectId: string | null;

  constructor(private o: { url: string; apiKey: string; projectId?: string | null; http?: HttpOptions }) {
    this.base = o.url.replace(/\/+$/, "");
    this.projectId = o.projectId ?? null;
  }

  private req<T>(method: string, path: string, body?: unknown, http: HttpOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.apiKey}`, Accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    return requestJson<T>(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { ...this.o.http, ...http });
  }

  private p(path = "") {
    if (!this.projectId) throw new Error("RevenueDot project is not resolved yet; call project() first.");
    return `/v2/projects/${encodeURIComponent(this.projectId)}${path}`;
  }

  /** A secret key belongs to one project; `GET /v2/projects` names it. */
  async project(): Promise<{ id: string; name: string }> {
    const list = await this.req<RcList<{ id: string; name: string }>>("GET", "/v2/projects");
    const hit = this.projectId ? list.items.find((x) => x.id === this.projectId) : list.items[0];
    if (!hit) throw new Error(this.projectId ? `The RevenueDot key cannot see project ${this.projectId}.` : "The RevenueDot key cannot see any project.");
    this.projectId = hit.id;
    return hit;
  }

  async all<T>(path: string, query = ""): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = `${this.p(path)}?limit=100${query ? `&${query}` : ""}`;
    while (url) {
      const page: RcList<T> = await this.req<RcList<T>>("GET", url);
      out.push(...page.items);
      url = page.next_page ? new URL(page.next_page, this.base).pathname + new URL(page.next_page, this.base).search : null;
    }
    return out;
  }

  get<T>(path: string) { return this.req<T>("GET", this.p(path)); }
  post<T>(path: string, body: unknown, http: HttpOptions = {}) { return this.req<T>("POST", this.p(path), body, http); }

  apps() { return this.all<RcApp & { id: string }>("/apps"); }
  /**
   * Creates an app. The server takes two apps with the same bundle id, so a create whose answer was lost (timeout, dropped
   * connection, 5xx) is never just sent again: `made` first looks for the app in a fresh list.
   */
  async createApp(body: Record<string, unknown>, made: (apps: RcApp[]) => RcApp | undefined): Promise<RcApp> {
    const sleep = this.o.http?.sleep ?? realSleep;
    for (let attempt = 0; ; attempt++) {
      try { return await this.post<RcApp>("/apps", body, { maxRetries: 0 }); } catch (e) {
        if (e instanceof HttpError && e.status < 500) throw e;
        const waitMs = Math.min(30_000, 1000 * 2 ** attempt);
        this.o.http?.onRetry?.({ url: `${this.base}${this.p("/apps")}`, status: e instanceof HttpError ? e.status : null, waitMs, attempt: attempt + 1 });
        await sleep(waitMs);
        const hit = made(await this.apps());
        if (hit) return hit;
        if (attempt >= (this.o.http?.maxRetries ?? 5)) throw e;
      }
    }
  }
  products() { return this.all<RcProduct>("/products"); }
  entitlements() { return this.all<RdEntitlement>("/entitlements", "expand=items.product"); }
  offerings() { return this.all<RdOffering>("/offerings", "expand=items.package.product"); }
  /** A page that timed out is tried once more: a page too big for the time limit will not fit on a third try either. */
  importCustomers(customers: ImportCustomer[], opts: { emitEvents?: boolean; keepStored?: boolean } = {}) {
    return this.req<ImportResult>("POST", this.p("/import/customers"), { customers, emit_events: opts.emitEvents ?? false, ...(opts.keepStored ? { keep_stored: true } : {}) }, { timeoutRetries: 1 });
  }
  setPublicKey(appId: string, key: string) { return this.post(`/import/apps/${encodeURIComponent(appId)}/public_key`, { public_key: key }); }
  importStatus() { return this.get<ImportStatus>("/import/status"); }
  /** Production App Store and Google Play subscriptions with their owners; with `accessSince` (ms), only those with access since then. */
  async storeChains(accessSince: number | null): Promise<StoreChain[]> {
    const out: StoreChain[] = [];
    let url: string | null = `${this.p("/import/store_chains")}?limit=1000${accessSince === null ? "" : `&access_since=${accessSince}`}`;
    while (url) {
      const page: RcList<StoreChain> = await this.req<RcList<StoreChain>>("GET", url);
      out.push(...page.items);
      url = page.next_page ? new URL(page.next_page, this.base).pathname + new URL(page.next_page, this.base).search : null;
    }
    return out;
  }
  customer(id: string) { return this.get<{ id: string; active_entitlements: RcList<{ entitlement_id: string; expires_at: number | null }> }>(`/customers/${encodeURIComponent(id)}`); }
  subscriptions(id: string) { return this.all<RcSubscription>(`/customers/${encodeURIComponent(id)}/subscriptions`); }
  customersPage(after: string | null) {
    return this.req<RcList<{ id: string }>>("GET", `${this.p("/customers")}?limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`);
  }
}
