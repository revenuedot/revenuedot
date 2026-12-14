/**
 * The running build's source revision (prd/build-info/PRD.md, issue #208), answered by GET /v1/version and shown in the
 * dashboard (Account settings → General → Build). The values are set when the build is made, never looked up:
 * scripts/deploy-cloud.sh passes them to the Worker as text bindings, the Dockerfile takes them as build args. Anything
 * missing or malformed is "unknown". Only these four facts: no environment, hosts or secrets.
 */
export interface BuildInfo {
  /** The release tag the build was made from (v2026.12.07), or "unknown". */
  version: string;
  /** The full 40-character Git commit SHA, or "unknown". */
  commit: string;
  /** Its first 7 characters, or "unknown". */
  commit_short: string;
  /** When the build was made (ISO 8601, UTC), or "unknown". */
  built_at: string;
  /** The commit on GitHub, or null when the commit is unknown. */
  commit_url: string | null;
}

export const UNKNOWN = "unknown";
export const SOURCE_REPO = "https://github.com/revenuedot/revenuedot";

/** Reads REVENUEDOT_BUILD_COMMIT, REVENUEDOT_BUILD_VERSION and REVENUEDOT_BUILD_TIME. */
export function buildInfoFrom(env: Record<string, unknown> | undefined): BuildInfo {
  const get = (k: string) => (typeof env?.[k] === "string" ? (env[k] as string).trim() : "");
  const sha = get("REVENUEDOT_BUILD_COMMIT").toLowerCase();
  const commit = /^[0-9a-f]{40}$/.test(sha) ? sha : UNKNOWN;
  const v = get("REVENUEDOT_BUILD_VERSION");
  const version = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v) && v !== UNKNOWN ? v : UNKNOWN;
  const t = get("REVENUEDOT_BUILD_TIME");
  const ms = /^\d{4}-\d{2}-\d{2}T/.test(t) ? Date.parse(t) : NaN;
  const built_at = Number.isFinite(ms) ? new Date(ms).toISOString() : UNKNOWN;
  return {
    version,
    commit,
    commit_short: commit === UNKNOWN ? UNKNOWN : commit.slice(0, 7),
    built_at,
    commit_url: commit === UNKNOWN ? null : `${SOURCE_REPO}/commit/${commit}`,
  };
}
