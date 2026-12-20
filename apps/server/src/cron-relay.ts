// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: RevenueDot Cloud's every-minute cron, relayed through the Worker's own fetch handler so it runs next to Postgres.
// Docs: https://revenuedot.app/docs/self-hosting

/**
 * Cloudflare runs `scheduled()` handlers on any machine, ignoring the Worker's placement; only `fetch()` on the default
 * entrypoint is placed (https://developers.cloudflare.com/workers/configuration/placement/). From there each Postgres
 * round trip took 100 to 180 ms instead of about 30 ms, and the cron makes thousands. So the cron calls the Worker
 * through a service binding to itself (`SELF`), and that request does the work, next to the database. The request is
 * signed with the Worker's signing key for the current minute and uses a host no public route reaches.
 */
export const CRON_URL = "https://revenuedot.internal/__revenuedot/cron";
const HEADER = "x-revenuedot-cron";
const MINUTE = 60_000;

async function token(secret: string, minute: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`revenuedot-cron:${minute}`)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The signed request the cron sends to the Worker itself. */
export async function cronRequest(secret: string, nowMs: number): Promise<Request> {
  return new Request(CRON_URL, { method: "POST", headers: { [HEADER]: await token(secret, Math.floor(nowMs / MINUTE)) } });
}

/** Whether a request is the cron's own: the internal URL, signed for this minute or the one before. */
export async function isCronRequest(req: Request, secret: string | undefined, nowMs: number): Promise<boolean> {
  if (!secret || req.method !== "POST" || req.url !== CRON_URL) return false;
  const got = req.headers.get(HEADER);
  if (!got) return false;
  const minute = Math.floor(nowMs / MINUTE);
  for (const m of [minute, minute - 1]) if (equal(got, await token(secret, m))) return true;
  return false;
}

const equal = (a: string, b: string) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};

/**
 * The Worker's side: accepts at once (202) and runs the cron while the response streams, so the caller never mistakes a
 * run that started and then failed for one that never arrived (and runs the work a second time).
 */
export function serveCron(run: () => Promise<unknown>, waitUntil: (p: Promise<unknown>) => void): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const work = (async () => {
    const out = writable.getWriter();
    const say = (s: string) => out.write(new TextEncoder().encode(s)).catch(() => {});
    try { await run(); await say("done\n"); } catch (e) { console.error("cron failed", e); await say("failed\n"); } finally { await out.close().catch(() => {}); }
  })();
  waitUntil(work);
  return new Response(readable, { status: 202, headers: { "content-type": "text/plain" } });
}

/**
 * The cron's side: relays the work to the Worker itself and waits for it. Runs it here only when the relay never
 * started it (no binding or key, a throw before an answer, or any answer but 202, such as an older version's 404).
 * Returns where the work ran.
 */
export async function relayCron(self: { fetch: (req: Request) => Promise<Response> } | undefined, secret: string | undefined, nowMs: number, runHere: () => Promise<unknown>): Promise<"relayed" | "here"> {
  if (self && secret) {
    let res: Response | null = null;
    try { res = await self.fetch(await cronRequest(secret, nowMs)); } catch (e) { console.error("cron relay failed; running here", e); }
    if (res?.status === 202) {
      // Accepted: the Worker runs it, and it is never run again here. Waiting for its end keeps this invocation open, and
      // a run that failed or was cut fails this invocation too, so Cloudflare's cron history shows it.
      const said = await res.text().catch((e) => `cut: ${e instanceof Error ? e.message : String(e)}`);
      if (said !== "done\n") throw new Error(`cron relay: the relayed run did not finish (${said.trim() || "no answer"})`);
      return "relayed";
    }
    if (res) { console.error(`cron relay answered ${res.status}; running here`); await res.body?.cancel().catch(() => {}); }
  }
  await runHere();
  return "here";
}
