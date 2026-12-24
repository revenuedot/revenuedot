// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: copies apps, public SDK keys, products, entitlements, offerings and packages from RevenueCat to RevenueDot.
// Docs: https://revenuedot.app/docs/migrate
import { HttpError } from "./http.js";
import type { RevenueCatClient, RcApp, RcPackage, RcProduct } from "./revenuecat.js";
import type { RevenueDotClient } from "./revenuedot.js";
import { addProblem, emptyCatalog, type CatalogMap, type PendingCatalog, type Problem } from "./state.js";

export interface CatalogCounts { created: number; matched: number; updated: number }
export type CatalogReport = Record<"apps" | "publicKeys" | "products" | "entitlements" | "offerings" | "packages", CatalogCounts>;

const counts = (): CatalogCounts => ({ created: 0, matched: 0, updated: 0 });
export const emptyCatalogReport = (): CatalogReport => ({ apps: counts(), publicKeys: counts(), products: counts(), entitlements: counts(), offerings: counts(), packages: counts() });

const SUPPORTED_APPS = new Set(["app_store", "mac_app_store", "play_store", "amazon", "stripe", "rc_billing", "roku", "paddle", "test_store"]);
const ID_FIELD: Record<string, string> = { app_store: "bundle_id", mac_app_store: "bundle_id", play_store: "package_name", amazon: "package_name" };

export const appIdentifier = (a: RcApp): string | null => {
  const f = ID_FIELD[a.type];
  const block = a[a.type] as Record<string, unknown> | null | undefined;
  return f && typeof block?.[f] === "string" ? (block[f] as string) : null;
};

/** What to re-enter in RevenueDot for each store: store secrets cannot be read back from RevenueCat. */
export function credentialsNeeded(type: string): string | null {
  switch (type) {
    case "app_store": case "mac_app_store":
      return "the App Store In-App Purchase key (.p8 file, key ID, issuer ID); add the app-specific shared secret too if older app versions send StoreKit 1 receipts";
    case "play_store": return "the Google Play service account JSON (with View financial data, so purchase tokens can be looked up)";
    case "amazon": return "the Amazon Appstore shared key";
    case "stripe": return "the Stripe secret key";
    case "paddle": return "the Paddle API key";
    case "roku": return "the Roku Pay API key";
    default: return null;
  }
}

/** Whether the app's store credentials are set (the flags RevenueCat and RevenueDot both return on apps). */
export const credentialsConfigured = (a: RcApp) => {
  const b = (a[a.type] ?? {}) as Record<string, unknown>;
  if (a.type === "app_store") return b.subscription_key_configured === true;
  if (a.type === "play_store") return b.play_service_account_credentials_configured === true;
  return false;
};

interface Opts {
  dryRun: boolean; publicKeys: boolean; log: (m: string) => void;
  /**
   * RevenueDot already holds an import of this project (a re-run): the catalog there is the user's now. What RevenueCat
   * has that RevenueDot lacks is added; nothing RevenueDot already has is renamed, re-ordered, re-attached, archived or
   * made current. Off for a first import, which makes RevenueDot's catalog match RevenueCat's.
   */
  keepExisting?: boolean;
  /** The catalog map an earlier run saved (state file): an object it mapped that RevenueDot no longer has was deleted there, and stays deleted. */
  previous?: CatalogMap | null;
  /** Report each difference from RevenueCat that a re-run keeps (off for `import owners`, which only reads the catalog). */
  noteKept?: boolean;
  /** RevenueCat ids of objects an earlier run created before it stopped in the catalog step (state file). */
  pending?: PendingCatalog | null;
  /** Called before each object this run creates, so the state file can list it until the catalog step finishes. */
  onCreated?: (kind: keyof PendingCatalog, rcId: string) => void | Promise<void>;
  /** Called when RevenueDot refused such a create, so nothing was made and the state file stops listing it. */
  onRefused?: (kind: keyof PendingCatalog, rcId: string) => void | Promise<void>;
}

/**
 * Brings the catalog over. Existing RevenueDot objects are matched by their natural keys, so a re-run creates nothing twice,
 * and with `keepExisting` it never undoes a change made in RevenueDot after the first import.
 */
export async function importCatalog(rc: RevenueCatClient, rd: RevenueDotClient, o: Opts): Promise<{ map: CatalogMap; report: CatalogReport; problems: Problem[] }> {
  const map = emptyCatalog();
  const report = emptyCatalogReport();
  const problems: Problem[] = [];
  const write = async <T>(fn: () => Promise<T>): Promise<T | null> => (o.dryRun ? null : fn());
  const keep = !!o.keepExisting;
  const kept = (message: string) => { if (o.noteKept !== false) addProblem(problems, { kind: "note", message }); };
  // An id an earlier run mapped that RevenueDot no longer has: deleted in RevenueDot. Its id stays in the map, so the next
  // run knows too; nothing is ever attached to it.
  const deletedId = (prev: { id: string | null } | undefined, exists: (id: string) => boolean) => (keep && prev?.id && !exists(prev.id) ? prev.id : null);
  const gone = new Set<string>();
  // Importer-added on a re-run: this run created it, or an earlier run created it and stopped before the catalog step finished
  // (the state file lists it as pending); what that run left out (attachments, packages, archiving) is finished now.
  const pending = (kind: keyof PendingCatalog, rcId: string) => keep && !!o.pending?.[kind]?.includes(rcId);
  // Recorded before the request: a create whose answer is lost (and whose retry then meets "already exists") is still known.
  // A refusal (4xx other than 409) created nothing, so the record is dropped again.
  const created = async <T>(kind: keyof PendingCatalog, rcId: string, fn: () => Promise<T>): Promise<T | null> => {
    if (!o.dryRun) await o.onCreated?.(kind, rcId);
    try {
      return await write(fn);
    } catch (e) {
      if (e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 409) await o.onRefused?.(kind, rcId);
      throw e;
    }
  };

  // Apps: matched by store and bundle id / package name. An app without one matches by name; for stores that have no
  // such id (Stripe, Paddle, Roku, Test Store), also the only app of that store.
  const rcApps = await rc.apps();
  const ours = await rd.apps();
  const skippedApps = new Set<string>();
  // Store ids RevenueCat's apps carry: an id-less app never takes over a RevenueDot app that is another app's.
  const claimed = new Set(rcApps.map((x) => (appIdentifier(x) ? `${x.type}:${appIdentifier(x)}` : "")).filter(Boolean));
  for (const a of rcApps) {
    const identifier = appIdentifier(a);
    map.apps[a.id] = { id: null, type: a.type, name: a.name, identifier };
    if (!SUPPORTED_APPS.has(a.type)) {
      addProblem(problems, { kind: "skipped", message: `App "${a.name}" (${a.type}) is a store RevenueDot does not support yet; its products and purchases are skipped.` });
      continue;
    }
    const sameType = ours.filter((x) => x.type === a.type);
    const free = (x: RcApp) => { const id = appIdentifier(x); return !id || !claimed.has(`${x.type}:${id}`); };
    let hit = identifier ? sameType.find((x) => appIdentifier(x) === identifier)
      : sameType.find((x) => x.name === a.name && free(x)) ?? (sameType.length === 1 && !ID_FIELD[a.type] ? sameType[0] : undefined);
    const deletedApp = hit ? null : deletedId(o.previous?.apps[a.id], (id) => ours.some((x) => x.id === id));
    if (hit) report.apps.matched++;
    else if (deletedApp) {
      map.apps[a.id]!.id = deletedApp;
      kept(`App "${a.name}" (${a.type}) was deleted in RevenueDot after an earlier import, so it stays deleted and its products and purchases are skipped.`);
      skippedApps.add(a.id);
      continue;
    } else if (ID_FIELD[a.type] && !identifier) {
      // RevenueCat lets an app exist without its bundle id or package name (an app added and never set up); RevenueDot
      // needs it to create the app. Skip it rather than stop the whole import.
      addProblem(problems, { kind: "skipped", message: `App "${a.name}" (${a.type}) has no ${ID_FIELD[a.type]} in RevenueCat, so it was not created; its products and purchases are skipped. To bring them over, add the app in RevenueDot with the same name ("${a.name}") and its ${ID_FIELD[a.type]}, then run the import again.` });
      skippedApps.add(a.id);
      continue;
    } else {
      const body: Record<string, unknown> = { name: a.name, type: a.type };
      if (identifier) body[a.type] = { [ID_FIELD[a.type]!]: identifier };
      // Roku's channel id and name and Paddle's sandbox flag are not secret, so they come over too.
      const block = (a[a.type] ?? {}) as Record<string, unknown>;
      if (a.type === "roku") body.roku = Object.fromEntries(["roku_channel_id", "roku_channel_name"].filter((k) => typeof block[k] === "string" && block[k]).map((k) => [k, block[k]]));
      if (a.type === "paddle" && block.paddle_is_sandbox === true) body.paddle = { paddle_is_sandbox: true };
      const known = new Set(ours.map((x) => x.id));
      hit = (await write(() => rd.createApp(body, (apps) => apps.find((x) => !known.has(x.id) && x.type === a.type && (identifier ? appIdentifier(x) === identifier : x.name === a.name.trim()))))) ?? undefined;
      if (hit) ours.push(hit);
      report.apps.created++;
      o.log(`  app ${a.name} (${a.type}${identifier ? ` ${identifier}` : ""}) ${o.dryRun ? "would be created" : "created"}`);
    }
    map.apps[a.id]!.id = hit?.id ?? null;
    const need = credentialsNeeded(a.type);
    if (need && !(hit && credentialsConfigured(hit))) addProblem(problems, { kind: "credentials", message: `${a.name} (${a.type}${identifier ? `, ${identifier}` : ""}): enter ${need}.${credentialsConfigured(a) ? " RevenueCat has them, but store secrets cannot be exported." : ""}` });
    if (a.type === "rc_billing") addProblem(problems, { kind: "note", message: `${a.name} uses RevenueCat Billing: current access is imported, but those subscriptions keep renewing through RevenueCat.` });

    // The SDK key shipped in existing app binaries keeps working when RevenueDot uses the same string.
    if (o.publicKeys && hit?.id !== undefined) {
      const keys = await rc.publicKeys(a.id).catch((e) => { addProblem(problems, { kind: "note", message: `Could not read the public SDK keys of ${a.name}: ${e.message}` }); return []; });
      const key = keys.find((k) => k.environment === "production") ?? keys[0];
      if (key) {
        try {
          await write(() => rd.setPublicKey(hit!.id, key.key));
          report.publicKeys.updated++;
        } catch (e) {
          addProblem(problems, { kind: "note", message: `${a.name}: kept RevenueDot's own SDK key (${e instanceof HttpError && e.status === 409 ? "RevenueCat's key is already used by another RevenueDot app" : e instanceof Error ? e.message : e}).` });
        }
        if (keys.filter((k) => k.environment !== key.environment).length) addProblem(problems, { kind: "note", message: `${a.name}: only the ${key.environment} SDK key is kept; RevenueDot has one key per app.` });
      }
    } else if (o.publicKeys && o.dryRun) report.publicKeys.updated++;
  }

  // Products: matched by app and store identifier.
  const ourProducts = await rd.products();
  const madeProducts = new Set<string>(); // RevenueDot ids of the importer-added products (see `pending`)
  for (const p of await rc.products()) {
    if (skippedApps.has(p.app_id)) continue;
    const app = map.apps[p.app_id];
    map.products[p.id] = { id: null, storeIdentifier: p.store_identifier, appId: app?.id ?? null, rcAppId: p.app_id, type: p.type };
    if (!app || !SUPPORTED_APPS.has(app.type)) continue;
    let hit = app.id ? ourProducts.find((x) => x.app_id === app.id && x.store_identifier === p.store_identifier) : undefined;
    const deleted = hit ? null : deletedId(o.previous?.products[p.id], (id) => ourProducts.some((x) => x.id === id));
    if (hit) { report.products.matched++; if (pending("products", p.id)) madeProducts.add(hit.id); }
    else if (deleted) {
      map.products[p.id]!.id = deleted;
      gone.add(deleted);
      kept(`Product ${p.store_identifier} (${app.name}) was deleted in RevenueDot after an earlier import, so it stays deleted.`);
      continue;
    } else {
      const body: Record<string, unknown> = { store_identifier: p.store_identifier, app_id: app.id, type: p.type, display_name: p.display_name ?? null };
      if (p.type === "subscription" && p.subscription?.duration) body.subscription = { duration: p.subscription.duration };
      hit = (app.id ? await created("products", p.id, () => rd.post<RcProduct>("/products", body)) : null) ?? undefined;
      if (hit) { ourProducts.push(hit); madeProducts.add(hit.id); }
      report.products.created++;
    }
    map.products[p.id]!.id = hit?.id ?? null;
    if (hit && p.state === "inactive" && hit.state !== "inactive") {
      if (!keep || madeProducts.has(hit.id)) { await write(() => rd.post(`/products/${hit!.id}/actions/archive`, {})); report.products.updated++; }
      else kept(`Product ${p.store_identifier} (${app.name}) is archived in RevenueCat and active in RevenueDot; kept RevenueDot's.`);
    }
  }
  const attachable = (id: string | null | undefined): id is string => !!id && !gone.has(id);

  // Entitlements: matched by lookup key; product attachments added (never removed). On a re-run an entitlement RevenueDot
  // already has only gains the products this run created, so customers of a new product get access.
  const ourEnts = await rd.entitlements();
  for (const e of await rc.entitlements()) {
    let hit = ourEnts.find((x) => x.lookup_key === e.lookup_key);
    let made = !!hit && pending("entitlements", e.id);
    const deleted = hit ? null : deletedId(o.previous?.entitlements[e.id], (id) => ourEnts.some((x) => x.id === id));
    if (hit) report.entitlements.matched++;
    else if (deleted) {
      map.entitlements[e.id] = { id: deleted, lookupKey: e.lookup_key };
      kept(`Entitlement ${e.lookup_key} was deleted in RevenueDot after an earlier import, so it stays deleted.`);
      continue;
    } else {
      hit = (await created("entitlements", e.id, () => rd.post<typeof ourEnts[number]>("/entitlements", { lookup_key: e.lookup_key, display_name: e.display_name }))) ?? undefined;
      report.entitlements.created++;
      made = true;
    }
    map.entitlements[e.id] = { id: hit?.id ?? null, lookupKey: e.lookup_key };
    const want = (await rc.entitlementProducts(e.id)).map((p) => map.products[p.id]?.id).filter(attachable);
    const have = new Set((hit?.products?.items ?? []).map((p) => p.id));
    const absent = [...new Set(want)].filter((id) => !have.has(id));
    const missing = keep && !made ? absent.filter((id) => madeProducts.has(id)) : absent;
    if (absent.length > missing.length) kept(`Entitlement ${e.lookup_key}: RevenueCat attaches ${absent.length - missing.length} product(s) RevenueDot's does not; kept RevenueDot's.`);
    for (let i = 0; i < missing.length && hit; i += 50) {
      await write(() => rd.post(`/entitlements/${hit!.id}/actions/attach_products`, { product_ids: missing.slice(i, i + 50) }));
    }
    if (missing.length) report.entitlements.updated++;
    if (hit && e.state === "inactive" && hit.state !== "inactive") {
      if (!keep || made) await write(() => rd.post(`/entitlements/${hit!.id}/actions/archive`, {}));
      else kept(`Entitlement ${e.lookup_key} is archived in RevenueCat and active in RevenueDot; kept RevenueDot's.`);
    }
  }

  // Offerings and packages: matched by lookup key. A first import makes metadata, positions, product attachments and the
  // current offering follow RevenueCat; a re-run adds new offerings (with their packages) and leaves the others as they are.
  const ourOfferings = await rd.offerings();
  const rcOfferings = await rc.offerings();
  const packageProducts = async (pk: RcPackage) =>
    pk.products?.next_page ? rc.packageProducts(pk.id) : pk.products?.items ?? rc.packageProducts(pk.id);
  for (const off of rcOfferings) {
    let hit = ourOfferings.find((x) => x.lookup_key === off.lookup_key);
    let made = !!hit && pending("offerings", off.id);
    const deleted = hit ? null : deletedId(o.previous?.offerings[off.id], (id) => ourOfferings.some((x) => x.id === id));
    if (deleted) {
      map.offerings[off.id] = { id: deleted, lookupKey: off.lookup_key };
      gone.add(deleted);
      kept(`Offering ${off.lookup_key} was deleted in RevenueDot after an earlier import, so it stays deleted.`);
      continue;
    }
    const rcPackages = await rc.packages(off.id);
    if (hit && keep && !made) {
      report.offerings.matched++;
      map.offerings[off.id] = { id: hit.id, lookupKey: off.lookup_key };
      const ourPkgs = hit.packages?.items ?? [];
      const differs: string[] = [];
      if (hit.display_name !== off.display_name || JSON.stringify(hit.metadata ?? null) !== JSON.stringify(off.metadata ?? null)) differs.push("name or metadata");
      for (const [i, pk] of rcPackages.entries()) {
        const ph = ourPkgs.find((x) => x.lookup_key === pk.lookup_key);
        map.packages[pk.id] = { id: ph?.id ?? o.previous?.packages[pk.id]?.id ?? null, lookupKey: pk.lookup_key };
        if (!ph) { if (!differs.includes("packages")) differs.push("packages"); continue; }
        report.packages.matched++;
        if (ph.display_name !== pk.display_name || ph.position !== (pk.position ?? i)) { if (!differs.includes("package names or positions")) differs.push("package names or positions"); }
        // A product this run added (for an app added since) joins the package when the package has none for its app yet.
        const rcProducts = await packageProducts(pk);
        const apps = new Set((ph.products?.items ?? []).map((x) => x.product.app_id));
        const attach = rcProducts.flatMap((x) => {
          const added = ourProducts.find((y) => y.id === map.products[x.product.id]?.id && madeProducts.has(y.id));
          return added && !apps.has(added.app_id) ? [{ product_id: added.id, eligibility_criteria: x.eligibility_criteria }] : [];
        });
        const pair = (id: string | null | undefined, elig: string) => `${id ?? "(not in RevenueDot)"}:${elig}`;
        const theirs = new Set(rcProducts.map((x) => pair(map.products[x.product.id]?.id, x.eligibility_criteria)));
        const ours2 = new Set([...(ph.products?.items ?? []).map((x) => pair(x.product.id, x.eligibility_criteria)), ...attach.map((x) => pair(x.product_id, x.eligibility_criteria))]);
        if (theirs.size !== ours2.size || [...theirs].some((x) => !ours2.has(x))) { if (!differs.includes("package products")) differs.push("package products"); }
        if (attach.length) {
          try {
            await write(() => rd.post(`/packages/${ph.id}/actions/attach_products`, { products: attach }));
            report.packages.updated++;
          } catch (err) {
            addProblem(problems, { kind: "note", message: `Package ${pk.lookup_key} in offering ${off.lookup_key}: could not attach products (${err instanceof Error ? err.message : err}).` });
          }
        }
      }
      if (off.state === "inactive" && hit.state !== "inactive") differs.push("archived state");
      if (differs.length) kept(`Offering ${off.lookup_key}: its ${differs.join(", ")} differ from RevenueCat; kept RevenueDot's. A re-run never changes an offering RevenueDot already has.`);
      continue;
    }
    if (hit) {
      report.offerings.matched++;
      const changed = hit.display_name !== off.display_name || JSON.stringify(hit.metadata ?? null) !== JSON.stringify(off.metadata ?? null);
      if (changed) { await write(() => rd.post(`/offerings/${hit!.id}`, { display_name: off.display_name, metadata: off.metadata ?? null })); report.offerings.updated++; }
    } else {
      hit = (await created("offerings", off.id, () => rd.post<typeof ourOfferings[number]>("/offerings", { lookup_key: off.lookup_key, display_name: off.display_name, metadata: off.metadata ?? null }))) ?? undefined;
      report.offerings.created++;
      made = true;
    }
    map.offerings[off.id] = { id: hit?.id ?? null, lookupKey: off.lookup_key };
    const ourPkgs = hit?.packages?.items ?? [];
    for (const [i, pk] of rcPackages.entries()) {
      let ph = ourPkgs.find((x) => x.lookup_key === pk.lookup_key);
      const position = pk.position ?? i;
      if (ph) {
        report.packages.matched++;
        if (ph.display_name !== pk.display_name || ph.position !== position) { await write(() => rd.post(`/packages/${ph!.id}`, { display_name: pk.display_name, position })); report.packages.updated++; }
      } else {
        ph = hit ? (await write(() => rd.post<typeof ourPkgs[number]>(`/offerings/${hit!.id}/packages`, { lookup_key: pk.lookup_key, display_name: pk.display_name, position }))) ?? undefined : undefined;
        report.packages.created++;
      }
      map.packages[pk.id] = { id: ph?.id ?? null, lookupKey: pk.lookup_key };
      const rcProducts = await packageProducts(pk);
      const have = new Map((ph?.products?.items ?? []).map((x) => [x.product.id, x.eligibility_criteria]));
      const attach = rcProducts.flatMap((x) => {
        const id = map.products[x.product.id]?.id;
        return attachable(id) && have.get(id) !== x.eligibility_criteria ? [{ product_id: id, eligibility_criteria: x.eligibility_criteria }] : [];
      });
      if (attach.length && ph) {
        try {
          await write(() => rd.post(`/packages/${ph!.id}/actions/attach_products`, { products: attach }));
        } catch (e) {
          addProblem(problems, { kind: "note", message: `Package ${pk.lookup_key} in offering ${off.lookup_key}: could not attach products (${e instanceof Error ? e.message : e}).` });
        }
      }
    }
    if (hit && off.state === "inactive" && hit.state !== "inactive" && !off.is_current && (!keep || made)) await write(() => rd.post(`/offerings/${hit!.id}/actions/archive`, {}));
  }
  // The current offering follows RevenueCat on a first import. On a re-run it is set only when RevenueDot has none yet:
  // a current offering chosen in RevenueDot stays current.
  const current = rcOfferings.find((x) => x.is_current);
  const ourCurrent = current ? map.offerings[current.id]?.id : null;
  const rdCurrent = ourOfferings.find((x) => x.is_current);
  if (current && rdCurrent?.lookup_key !== current.lookup_key) {
    if (keep && rdCurrent) kept(`RevenueDot's current offering is ${rdCurrent.lookup_key}, RevenueCat's is ${current.lookup_key}; kept RevenueDot's.`);
    else if (ourCurrent && !gone.has(ourCurrent)) {
      await write(() => rd.post(`/offerings/${ourCurrent}`, { is_current: true }));
      report.offerings.updated++;
    }
  }
  return { map, report, problems };
}
