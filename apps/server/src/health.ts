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
 * each background job run that finished, or `<url>/fail` after one that failed, so the monitor alerts when the job stops
 * running or keeps failing. Unset or not https: off. Never throws, never waits more than 5 seconds.
 */
export function heartbeatUrl(raw: string | undefined): string | null {
  const url = raw?.trim();
  if (!url) return null;
  try { return new URL(url).protocol === "https:" ? url.replace(/\/+$/, "") : null; } catch { return null; }
}

export async function pingHeartbeat(url: string | null, ok: boolean, fetchFn: typeof fetch = fetch): Promise<void> {
  if (!url) return;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5_000);
  try {
    const res = await fetchFn(ok ? url : `${url}/fail`, { method: "GET", signal: ctl.signal });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) console.error(`heartbeat answered ${res.status}`);
  } catch (e) {
    console.error("heartbeat failed", e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
  }
}
