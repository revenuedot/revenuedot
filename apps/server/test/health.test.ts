import { describe, expect, it } from "vitest";
import { failUrl, healthResponse, heartbeatUrl, pingHeartbeat, throttledHeartbeat } from "../src/health.js";

describe("health endpoints", () => {
  it("/healthz never touches the database; /readyz answers 503 when the database does not answer in 2 seconds", async () => {
    const never = () => new Promise(() => {});
    expect((await healthResponse("/healthz", { draining: () => false, ping: () => { throw new Error("never called"); } }))!.status).toBe(200);
    const slow = await healthResponse("/readyz", { draining: () => false, ping: never });
    expect(slow!.status).toBe(503);
    expect(await slow!.json()).toEqual({ status: "database_unavailable" });
    expect(slow!.headers.get("cache-control")).toBe("no-store");
    expect((await healthResponse("/readyz", { draining: () => false, ping: async () => 1 }))!.status).toBe(200);
  }, 5_000);
});

describe("heartbeat", () => {
  it("accepts only https URLs and drops trailing slashes", () => {
    expect(heartbeatUrl(undefined)).toBeNull();
    expect(heartbeatUrl("  ")).toBeNull();
    expect(heartbeatUrl("http://hb.example.com/x")).toBeNull();
    expect(heartbeatUrl("not a url")).toBeNull();
    expect(heartbeatUrl(" https://uptime.betterstack.com/api/v1/heartbeat/abc/ ")).toBe("https://uptime.betterstack.com/api/v1/heartbeat/abc");
    expect(heartbeatUrl("https://hc-ping.com/key/job/?create=1")).toBe("https://hc-ping.com/key/job?create=1");
  });

  it("puts /fail on the path, keeping a query string", () => {
    expect(failUrl("https://hb.example.com/t")).toBe("https://hb.example.com/t/fail");
    expect(failUrl("https://hc-ping.com/key/job?create=1")).toBe("https://hc-ping.com/key/job/fail?create=1");
  });

  it("the throttled heartbeat pings at most once a minute after finished runs, and at once after a failed one", async () => {
    const seen: string[] = [];
    let now = 0;
    const beat = throttledHeartbeat("https://hb.example.com/t", 55_000, async (u) => { seen.push(String(u)); return new Response("ok"); }, () => now);
    await beat(true); now = 1_000; await beat(true); now = 2_000; await beat(false); now = 30_000; await beat(true); now = 60_000; await beat(true);
    expect(seen).toEqual(["https://hb.example.com/t", "https://hb.example.com/t/fail", "https://hb.example.com/t"]);
    await expect(throttledHeartbeat(null)(true)).resolves.toBeUndefined();
  });

  it("pings the URL after a finished run and <url>/fail after a failed one; never throws", async () => {
    const seen: string[] = [];
    const ok: typeof fetch = async (u) => { seen.push(String(u)); return new Response("ok"); };
    await pingHeartbeat("https://hb.example.com/t", true, ok);
    await pingHeartbeat("https://hb.example.com/t", false, ok);
    await pingHeartbeat(null, true, ok);
    expect(seen).toEqual(["https://hb.example.com/t", "https://hb.example.com/t/fail"]);
    await expect(pingHeartbeat("https://hb.example.com/t", true, async () => { throw new Error("offline"); })).resolves.toBeUndefined();
    await expect(pingHeartbeat("https://hb.example.com/t", true, async () => new Response("no", { status: 500 }))).resolves.toBeUndefined();
  });
});
