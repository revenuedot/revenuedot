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
