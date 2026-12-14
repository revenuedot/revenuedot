/**
 * Source revisions for Account settings → General → Build (issue #208, prd/build-info/PRD.md). The API's comes from the
 * running server (GET /v1/version); the dashboard bundle's own is baked in by vite.config.ts at build time. Same rules
 * as the server's apps/server/src/build-info.ts: anything missing or malformed is "unknown", never guessed.
 */
declare const __REVENUEDOT_DASHBOARD_BUILD__: { commit?: string; version?: string; built_at?: string } | undefined;

export interface Build { version: string; commit: string; commit_short: string; built_at: string; commit_url: string | null }

export const UNKNOWN = "unknown";
const REPO = "https://github.com/revenuedot/revenuedot";

/** A build from loose values (the baked-in define, or an API answer that may be partial). */
export function toBuild(raw: { commit?: unknown; version?: unknown; built_at?: unknown } | null | undefined): Build {
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const sha = s(raw?.commit).toLowerCase();
  const commit = /^[0-9a-f]{40}$/.test(sha) ? sha : UNKNOWN;
  const v = s(raw?.version);
  const version = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v) && v !== UNKNOWN ? v : UNKNOWN;
  const t = s(raw?.built_at);
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(t) ? Date.parse(t) : NaN;
  return {
    version,
    commit,
    commit_short: commit === UNKNOWN ? UNKNOWN : commit.slice(0, 7),
    built_at: Number.isFinite(ms) ? new Date(ms).toISOString() : UNKNOWN,
    commit_url: commit === UNKNOWN ? null : `${REPO}/commit/${commit}`,
  };
}

export const DASHBOARD_BUILD: Build = toBuild(typeof __REVENUEDOT_DASHBOARD_BUILD__ === "undefined" ? undefined : __REVENUEDOT_DASHBOARD_BUILD__);

/**
 * The rows to show: always the API (unknown when it did not answer); the dashboard too when its bundle carries a commit
 * that is not the API's (deployed separately, or a stale cached bundle).
 */
export function buildRows(api: Build | null, dashboard: Build = DASHBOARD_BUILD): { label: "API" | "Dashboard"; build: Build }[] {
  const a = api ?? toBuild(null);
  const rows: { label: "API" | "Dashboard"; build: Build }[] = [{ label: "API", build: a }];
  if (dashboard.commit !== UNKNOWN && dashboard.commit !== a.commit) rows.push({ label: "Dashboard", build: dashboard });
  return rows;
}
