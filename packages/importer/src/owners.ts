// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: `import owners`: finds the RevenueCat customer behind each store subscription RevenueDot holds, so the
// import brings that customer over (its app user ids and attributes such as $firebaseAppInstanceId, $idfa or $email),
// even when RevenueCat's customer list leaves it out or RevenueDot first met the subscription through the store.
// Docs: https://revenuedot.app/docs/migrate
import type { RevenueCatClient, RcSubscription } from "./revenuecat.js";
import type { RevenueDotClient, StoreChain } from "./revenuedot.js";

export interface OwnerConflict { chain: string; revenuedot: string[]; revenuecat: string }

export interface OwnersReport {
  /** Store subscriptions RevenueDot holds in the window. */
  chains: number;
  /** RevenueCat knows them, under a customer RevenueDot already has (attributes and ids are refreshed). */
  same: number;
  /** RevenueDot holds them on a customer no app ever used (a replay of store history made it): RevenueCat's customer takes them. */
  adopted: number;
  /** RevenueCat does not know them (bought after the switch, or never sent to RevenueCat). */
  unknown: number;
  /** Held here by another customer an app has used: the import leaves them with that customer (`keep_app_users`), so it never undoes a restore or transfer. */
  conflicts: OwnerConflict[];
  /** RevenueCat customer ids to import. */
  ids: string[];
}

const ANON = "$RCAnonymousID:";
const STORE: Record<string, string> = { app_store: "app_store", mac_app_store: "mac_app_store", play_store: "play_store" };

/** The ids RevenueCat can search a chain by: any App Store transaction id of it, or any Google Play order id. */
export function searchIds(c: StoreChain): string[] {
  const apple = c.store === "app_store" || c.store === "mac_app_store";
  return [...new Set([c.original_transaction_id, apple ? c.store_key : null, c.store_transaction_id].filter((x): x is string => !!x))];
}

/**
 * Walks RevenueDot's store subscriptions (those with access since `accessSince`, or all with null), finds each one's
 * customer in RevenueCat (Search subscriptions, by store id) and decides whose import it needs. Reads only.
 */
export async function findOwners(rc: RevenueCatClient, rd: RevenueDotClient, o: { accessSince: number | null; concurrency?: number; progress?: (m: string) => void }): Promise<OwnersReport> {
  const progress = o.progress ?? (() => {});
  const chains = await rd.storeChains(o.accessSince);
  const report: OwnersReport = { chains: chains.length, same: 0, adopted: 0, unknown: 0, conflicts: [], ids: [] };
  const wanted = new Set<string>();
  const aliasCache = new Map<string, Promise<string[]>>();
  const aliasesOf = (id: string) => {
    if (!aliasCache.has(id)) aliasCache.set(id, rc.aliases(id).then((xs) => [id, ...xs.map((x) => x.id)]).catch(() => [id]));
    return aliasCache.get(id)!;
  };
  let next = 0;
  let done = 0;
  const one = async (c: StoreChain) => {
    let hit: RcSubscription | undefined;
    for (const id of searchIds(c)) {
      const found = await rc.searchSubscriptions(id);
      hit = found.find((s) => s.store === STORE[c.store] && s.environment === "production") ?? found.find((s) => s.environment === "production");
      if (hit) break;
    }
    if (!hit) { report.unknown++; return; }
    const owner = hit.customer_id;
    const here = new Set(c.app_user_ids);
    if (here.has(owner) || (await aliasesOf(owner)).some((a) => here.has(a))) { report.same++; wanted.add(owner); return; }
    if (!c.owner_seen_in_app && c.app_user_ids.every((a) => a.startsWith(ANON))) { report.adopted++; wanted.add(owner); return; }
    report.conflicts.push({ chain: c.store_key, revenuedot: c.app_user_ids, revenuecat: owner });
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 4, chains.length) }, async () => {
    while (next < chains.length) {
      const c = chains[next++]!;
      await one(c);
      if (++done % 50 === 0 || done === chains.length) progress(`owners: ${done} of ${chains.length} store subscriptions looked up in RevenueCat`);
    }
  }));
  // Conflicting chains need no import; every other subscription and purchase of an imported customer that another app
  // user holds here is also kept with that holder by the server (keep_app_users), in or out of the window.
  report.ids = [...wanted].sort();
  report.conflicts.sort((x, y) => x.chain.localeCompare(y.chain));
  return report;
}

export function formatOwners(r: OwnersReport): string {
  const out = [
    `Store subscriptions checked: ${r.chains}`,
    `  ${r.same} held by the same customer in RevenueCat (its ids and attributes are refreshed)`,
    `  ${r.adopted} held here by a customer no app ever used: RevenueCat's customer takes them`,
    `  ${r.unknown} unknown to RevenueCat (bought after the switch, or never sent to RevenueCat)`,
    `  ${r.conflicts.length} held here by another customer an app has used: left with that customer`,
    `RevenueCat customers to import: ${r.ids.length}`,
  ];
  for (const c of r.conflicts.slice(0, 20)) out.push(`  - ${c.chain}: RevenueDot ${c.revenuedot.join(", ")}; RevenueCat ${c.revenuecat}`);
  if (r.conflicts.length > 20) out.push(`  ... and ${r.conflicts.length - 20} more (use --json for all)`);
  return out.join("\n");
}
