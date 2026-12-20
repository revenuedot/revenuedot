import { describe, expect, it } from "vitest";
import { CRON_URL, cronRequest, isCronRequest, relayCron, serveCron } from "../src/cron-relay.js";

const SECRET = "c2lnbmluZy1zZWVkLWZvci10ZXN0cy1vbmx5LTEyMzQ1Ng==";
const NOW = Date.parse("2026-12-20T05:00:30Z");

describe("cron relay", () => {
  it("accepts the cron's own request for this minute and the one before", async () => {
    const req = await cronRequest(SECRET, NOW);
    expect(req.url).toBe(CRON_URL);
    expect(await isCronRequest(req, SECRET, NOW)).toBe(true);
    expect(await isCronRequest(await cronRequest(SECRET, NOW), SECRET, NOW + 60_000)).toBe(true);
  });

  it("refuses an old, unsigned, wrongly signed, public-host or GET request", async () => {
    expect(await isCronRequest(await cronRequest(SECRET, NOW), SECRET, NOW + 2 * 60_000)).toBe(false);
    expect(await isCronRequest(new Request(CRON_URL, { method: "POST" }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(await cronRequest("another-secret", NOW), SECRET, NOW)).toBe(false);
    const signed = await cronRequest(SECRET, NOW);
    expect(await isCronRequest(new Request("https://api.revenuedot.app/__revenuedot/cron", { method: "POST", headers: signed.headers }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(new Request(CRON_URL, { method: "GET", headers: signed.headers }), SECRET, NOW)).toBe(false);
    expect(await isCronRequest(signed, undefined, NOW)).toBe(false);
  });
});

describe("relaying the cron", () => {
  const counter = () => { let n = 0; return { run: async () => { n++; }, get n() { return n; } }; };

  it("the Worker accepts at once and runs the work once, even when it fails after starting", async () => {
    const ran = counter();
    const pending: Promise<unknown>[] = [];
    const res = serveCron(async () => { await ran.run(); throw new Error("closing the connection failed"); }, (p) => pending.push(p));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("failed\n");
    await Promise.all(pending);
    expect(ran.n).toBe(1);
  });

  it("an accepted relay is never run again here; a run that failed or was cut fails the cron", async () => {
    const here = counter();
    const cut = new ReadableStream({ start(c) { c.error(new Error("the placed run was stopped")); } });
    await expect(relayCron({ fetch: async () => new Response(cut, { status: 202 }) }, SECRET, NOW, here.run)).rejects.toThrow(/did not finish \(cut: the placed run was stopped\)/);
    await expect(relayCron({ fetch: async () => new Response("failed\n", { status: 202 }) }, SECRET, NOW, here.run)).rejects.toThrow(/did not finish \(failed\)/);
    expect(here.n).toBe(0);
    expect(await relayCron({ fetch: async () => new Response("done\n", { status: 202 }) }, SECRET, NOW, here.run)).toBe("relayed");
  });

  it("the work runs here when the relay never started it", async () => {
    for (const self of [
      undefined,
      { fetch: async () => { throw new Error("binding unavailable"); } },
      { fetch: async () => new Response("Not found", { status: 404 }) },
    ]) {
      const here = counter();
      expect(await relayCron(self, SECRET, NOW, here.run)).toBe("here");
      expect(here.n).toBe(1);
    }
    const here = counter();
    expect(await relayCron({ fetch: async () => new Response(null, { status: 202 }) }, undefined, NOW, here.run)).toBe("here");
    expect(here.n).toBe(1);
  });

  it("the request the relay sends is one the Worker accepts", async () => {
    let seen: Request | null = null;
    const self = { fetch: async (req: Request) => { seen = req; return new Response("done\n", { status: 202 }); } };
    expect(await relayCron(self, SECRET, NOW, async () => {})).toBe("relayed");
    expect(await isCronRequest(seen!, SECRET, NOW)).toBe(true);
  });
});
