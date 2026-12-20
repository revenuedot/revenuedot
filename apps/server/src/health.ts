// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: health endpoints for load balancers and uptime monitors, and the background job's heartbeat ping.
// Docs: https://revenuedot.app/docs/self-hosting

/**
 * `/healthz` (liveness: the process answers; never touches the database, so a database blip restarts no pod) and
 * `/readyz` (readiness: the database answers within 2 seconds and the replica is not draining). Null for other paths.
 * Both the Node server and RevenueDot Cloud's Worker answer them, on every host.
 */
export async function healthResponse(path: string, state: { draining: () => boolean; ping: () => Promise<unknown> }): Promise<Response | null> {
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (path === "/healthz") return new Response(JSON.stringify({ status: "ok" }), { headers });
  if (path !== "/readyz") return null;
  if (state.draining()) return new Response(JSON.stringify({ status: "draining" }), { status: 503, headers });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([state.ping(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), 2_000); })]);
    return new Response(JSON.stringify({ status: "ok" }), { headers });
  } catch {
    return new Response(JSON.stringify({ status: "database_unavailable" }), { status: 503, headers });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `REVENUEDOT_HEARTBEAT_URL`: a heartbeat monitor's URL (Better Stack, Healthchecks.io and others), pinged with GET after
 * background job runs that finished (the Worker's cron: every run; Node: at most once a minute), or `<url>/fail` after one
 * that failed, so the monitor alerts when the job stops running or keeps failing. Unset or not https: off. Never throws,
 * never waits more than 5 seconds.
 */
export function heartbeatUrl(raw: string | undefined): string | null {
  const url = raw?.trim();
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return null;
    u.pathname = u.pathname.replace(/\/+$/, "");
    return u.toString();
  } catch { return null; }
}

/** `<url>/fail` with the path extended, so a query string (Healthchecks.io's `?create=1`) stays a query string. */
export function failUrl(url: string): string {
  const u = new URL(url);
  u.pathname = `${u.pathname.replace(/\/+$/, "")}/fail`;
  return u.toString();
}

/**
 * A heartbeat that pings at most once per `everyMs` after runs that finished (the Node job also runs right after requests
 * queue work, and services such as Healthchecks.io drop more than a few pings a minute). A failed run pings at once.
 */
export function throttledHeartbeat(url: string | null, everyMs = 55_000, fetchFn: typeof fetch = fetch, clock: () => number = Date.now) {
  let last = -Infinity;
  return (ok: boolean): Promise<void> => {
    const t = clock();
    if (!url || (ok && t - last < everyMs)) return Promise.resolve();
    last = t;
    return pingHeartbeat(url, ok, fetchFn);
  };
}

export async function pingHeartbeat(url: string | null, ok: boolean, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!url) return;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5_000);
  try {
    const res = await fetchFn(ok ? url : failUrl(url), { method: "GET", signal: ctl.signal });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) console.error(`heartbeat answered ${res.status}`);
  } catch (e) {
    console.error("heartbeat failed", e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}
