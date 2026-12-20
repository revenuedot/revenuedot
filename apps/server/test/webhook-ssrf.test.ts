// Webhook URLs may not reach the server's own network: cloud metadata addresses are refused everywhere, loopback and
// private networks on Cloud; the check runs when a webhook is saved and again before every attempt, and a redirect is a
// failed attempt whose answer is never kept (services/outbound.ts, services/webhooks.ts).
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import { harness, type Harness } from "../../../packages/contract/src/harness.js";
import { createApp } from "../src/app.js";
import type { Deps } from "../src/context.js";
import { defaultStores } from "../src/stores/index.js";
import { tick } from "../src/services/tick.js";

let h: Harness;
afterEach(async () => { await h?.close(); });

const P = "/v2/projects/proj1";

function recorder(answer: () => Response = () => new Response("ok")) {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: RequestInfo | URL, init: RequestInit = {}) => { seen.push({ url: String(url), init }); return answer(); }) as typeof fetch;
  return { f, seen };
}

function server(over: Partial<Deps> = {}) {
  const app = createApp({ db: h.db, now: h.now, stores: defaultStores(), ...over });
  return async (method: string, path: string, json?: unknown) => {
    const res = await app.fetch(new Request(`http://localhost${path}`, {
      method, headers: { Authorization: `Bearer ${h.ids.secretKey}`, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    }));
    return { status: res.status, body: await res.json() as any };
  };
}

describe("webhook URLs that point at the server's own network", () => {
  it("refuses cloud metadata addresses on create and update, also on a self-hosted server", async () => {
    h = await harness();
    const call = server();
    for (const url of ["http://169.254.169.254/latest/meta-data/", "http://metadata.google.internal/computeMetadata/v1/", "http://[fd00:ec2::254]/", "http://[::ffff:169.254.169.254]/"]) {
      const r = await call("POST", `${P}/integrations/webhooks`, { name: "Meta", url });
      expect(r.status, url).toBe(400);
      expect(r.body).toMatchObject({ type: "parameter_error", param: "url" });
    }
    const ok = await call("POST", `${P}/integrations/webhooks`, { name: "Fine", url: "https://hooks.example.com/a" });
    expect(ok.status).toBe(201);
    const upd = await call("POST", `${P}/integrations/webhooks/${ok.body.id}`, { url: "http://169.254.169.254/latest/meta-data/iam/" });
    expect(upd.status).toBe(400);
    expect(upd.body.param).toBe("url");
    expect((await call("GET", `${P}/integrations/webhooks/${ok.body.id}`)).body.url).toBe("https://hooks.example.com/a");
    // A self-hosted server may call its own network (a backend on the same host).
    expect((await call("POST", `${P}/integrations/webhooks`, { name: "Local", url: "http://127.0.0.1:8080/hook" })).status).toBe(201);
  });

  it("refuses loopback and private URLs on Cloud, and keeps plain http to a public host", async () => {
    h = await harness();
    const call = server({ edition: "cloud" });
    for (const url of ["https://127.0.0.1/hook", "https://localhost/hook", "https://10.0.0.5/hook", "https://192.168.1.10/hook", "https://172.16.0.1/hook", "https://[::1]/hook", "http://10.0.0.5/hook", "http://localhost:8080/hook"]) {
      const r = await call("POST", `${P}/integrations/webhooks`, { name: "Internal", url });
      expect(r.status, url).toBe(400);
      expect(r.body.param).toBe("url");
    }
    expect((await call("POST", `${P}/integrations/webhooks`, { name: "Public", url: "https://hooks.example.com/a" })).status).toBe(201);
    const plain = await call("POST", `${P}/integrations/webhooks`, { name: "Testing", url: "http://hooks.example.com/a" });
    expect(plain.status).toBe(201);
    // ...and it is delivered on Cloud's job runs.
    const ep = recorder();
    await server()("POST", `${P}/integrations/webhooks/${plain.body.id}/test`);
    await tick(h.db, h.now(), ep.f, { strictUrls: true });
    expect(ep.seen.map((x) => x.url)).toEqual(["http://hooks.example.com/a"]);
  });

  it("checks the URL again before every attempt: a saved metadata URL is never fetched, nor a private one on Cloud", async () => {
    h = await harness();
    const ep = recorder(() => new Response("secret-credentials", { status: 200 }));
    const call = server({ fetch: ep.f });
    const a = await call("POST", `${P}/integrations/webhooks`, { name: "Was fine", url: "https://hooks.example.com/a" });
    // A row saved before the check existed (or imported from an archive).
    await h.db.update(schema.webhooks).set({ url: "http://169.254.169.254/latest/meta-data/" }).where(eq(schema.webhooks.id, a.body.id));
    const t = await call("POST", `${P}/integrations/webhooks/${a.body.id}/test`);
    expect(t.status).toBe(201);
    expect(ep.seen).toHaveLength(0);
    // Failed at once: retrying cannot help until the URL changes.
    expect(t.body).toMatchObject({ status: "failed", attempts: 1, response_status: null, next_attempt_at: null });
    expect(t.body.last_error).toMatch(/address the server must not call/);

    // Cloud's job runs (strictUrls) refuse private networks too.
    const b = await call("POST", `${P}/integrations/webhooks`, { name: "Private", url: "https://hooks.example.com/b" });
    await h.db.update(schema.webhooks).set({ url: "https://10.1.2.3/hook" }).where(eq(schema.webhooks.id, b.body.id));
    const q = await server()("POST", `${P}/integrations/webhooks/${b.body.id}/test`);
    expect(q.body.status).toBe("pending");
    await tick(h.db, h.now(), ep.f, { strictUrls: true });
    expect(ep.seen).toHaveLength(0);
    const [d] = await h.db.select().from(schema.webhookDeliveries).where(eq(schema.webhookDeliveries.id, q.body.id));
    expect(d).toMatchObject({ status: "failed", attempts: 1 });
    expect(d!.lastError).toMatch(/private network/);
  });

  it("does not follow a redirect to an internal address and keeps none of its answer", async () => {
    h = await harness();
    const ep = recorder(() => new Response("ami-id\ninstance-id\niam/", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    const call = server({ fetch: ep.f });
    const a = await call("POST", `${P}/integrations/webhooks`, { name: "Bouncer", url: "https://hooks.example.com/r" });
    const t = await call("POST", `${P}/integrations/webhooks/${a.body.id}/test`);
    expect(ep.seen).toHaveLength(1);
    expect(ep.seen[0]!.url).toBe("https://hooks.example.com/r");
    expect(ep.seen[0]!.init.redirect).toBe("manual");
    // A failed attempt on the normal retry schedule.
    expect(t.body).toMatchObject({ status: "pending", attempts: 1, response_status: 302 });
    expect(t.body.last_error).toMatch(/redirect \(HTTP 302\), which is not followed/);
    const d = await call("GET", `${P}/webhooks/${a.body.id}/deliveries/${t.body.id}`);
    expect(d.status).toBe(200);
    expect(d.body.attempt_log).toHaveLength(1);
    expect(d.body.attempt_log[0]).toMatchObject({ response_status: 302, response_body: null });
    expect(JSON.stringify(d.body)).not.toContain("instance-id");

    // Workers answer an unfollowed redirect as an opaque redirect with status 0.
    const opaque = recorder(() => Object.defineProperties(new Response(null, { status: 200 }), { type: { value: "opaqueredirect" }, status: { value: 0 } }));
    const b = await server({ fetch: opaque.f })("POST", `${P}/integrations/webhooks/${a.body.id}/test`);
    expect(b.body).toMatchObject({ status: "pending", attempts: 1, response_status: null });
    expect(b.body.last_error).toMatch(/redirect, which is not followed/);
  });
});
