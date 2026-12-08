// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: shared helpers for the real Stripe test-mode runs (store.ts, billing.ts): a Stripe REST client that refuses
// any key that is not a test key, a real Node server on its own Railway development database, a developer sign-up, and
// the Stripe CLI forwarding real webhook events to the server. No fakes: Stripe is called for real, in test mode only.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createDatabase, dropDatabase, hideUrls, postgres, ROOT, startSmtpSink, type Mail } from "../journeys/lib/stack.ts";

export { until, sleep, Checks } from "../journeys/lib/check.ts";
export { createDatabase, dropDatabase, postgres, ROOT };

/** Refuses anything that is not a Stripe test-mode key. */
export function testKey(name: string): string {
  const k = process.env[name] ?? "";
  if (!/^(sk|rk)_test_/.test(k)) throw new Error(`${name} must be set to a Stripe TEST key (sk_test_ or rk_test_); refusing to run`);
  return k;
}

const flat = (o: unknown, prefix = "", out: [string, string][] = []): [string, string][] => {
  if (o === undefined || o === null) return out;
  if (Array.isArray(o)) o.forEach((v, i) => flat(v, `${prefix}[${i}]`, out));
  else if (typeof o === "object") for (const [k, v] of Object.entries(o)) flat(v, prefix ? `${prefix}[${k}]` : k, out);
  else out.push([prefix, String(o)]);
  return out;
};

export class StripeError extends Error { constructor(readonly status: number, readonly body: any, msg: string) { super(msg); } }

/** Stripe REST with a test key: `api("POST", "/v1/customers", { email })`. Throws StripeError on non-2xx. */
export function stripeApi(key: string, headers: Record<string, string> = {}) {
  return async <T = any>(method: string, path: string, params?: unknown): Promise<T> => {
    if (!/^(sk|rk)_test_/.test(key)) throw new Error("not a test key");
    const body = new URLSearchParams(flat(params));
    const url = `https://api.stripe.com${path}${method === "GET" && body.size ? `?${body}` : ""}`;
    const res = await fetch(url, { method, headers: { authorization: `Bearer ${key}`, ...(method !== "GET" ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...headers }, body: method === "GET" ? undefined : body });
    const json: any = await res.json();
    if (!res.ok) throw new StripeError(res.status, json, `${method} ${path}: ${res.status} ${json?.error?.message ?? ""}`);
    return json;
  };
}

export interface Stack {
  base: string; databaseUrl: string; mails: Mail[]; sql: ReturnType<typeof postgres>; logFile: string;
  stop: () => Promise<void>; restart: (env?: Record<string, string>) => Promise<void>;
}

/**
 * A real Node server on a fresh database `name` of the Railway development Postgres, plus an SMTP sink.
 * REAL_STRIPE_DATABASE overrides the name, so parallel runs (other agents, other worktrees) each use their own database.
 */
export async function startStack(dbName: string, port: number, env: Record<string, string> = {}): Promise<Stack> {
  const name = process.env.REAL_STRIPE_DATABASE || dbName;
  const databaseUrl = await createDatabase(name);
  const smtp = await startSmtpSink(port + 1);
  const base = `http://localhost:${port}`;
  const logDir = join(ROOT, "scripts/e2e/real-stripe/build");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${name}.log`);
  const signingKey = randomBytes(32).toString("base64"), encryptionKey = randomBytes(32).toString("base64");
  let child: ChildProcess | undefined;
  const launch = async (extra: Record<string, string>) => {
    const fd = openSync(logFile, "a");
    child = spawn(process.execPath, ["--import", join(ROOT, "node_modules/tsx/dist/loader.mjs"), join(ROOT, "apps/server/src/entry.node.ts")], {
      cwd: join(ROOT, "apps/server"), stdio: ["ignore", fd, fd], detached: true,
      env: { ...process.env, PORT: String(port), DATABASE_URL: databaseUrl, REVENUEDOT_ALLOW_SIGNUP: "true", REVENUEDOT_SMTP_URL: `smtp://127.0.0.1:${port + 1}`, REVENUEDOT_MAIL_FROM: "RevenueDot <no-reply@real-stripe.test>", REVENUEDOT_PUBLIC_URL: base, REVENUEDOT_API_URL: base, REVENUEDOT_SIGNING_KEY: signingKey, REVENUEDOT_ENCRYPTION_KEY: encryptionKey, DASHBOARD_DIST: join(ROOT, "apps/dashboard/dist"), ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", ...env, ...extra },
    });
    for (let i = 0; i < 180; i++) {
      try { if ((await fetch(`${base}/v1/health`)).ok) return; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`server did not start:\n${hideUrls(readFileSync(logFile, "utf8")).slice(-3000)}`);
  };
  const gone = async () => {
    for (let i = 0; i < 40; i++) {
      try { await fetch(`${base}/v1/health`, { signal: AbortSignal.timeout(500) }); } catch { return; }
      await new Promise((r) => setTimeout(r, 250));
    }
  };
  const kill = () => { if (child?.pid) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } } };
  await launch({});
  const sql = postgres(databaseUrl, { max: 2, onnotice: () => {} });
  return {
    base, databaseUrl, mails: smtp.mails, sql, logFile,
    restart: async (extra = {}) => { kill(); await new Promise((r) => setTimeout(r, 1000)); await launch(extra); },
    // Wait for the server to let go of the port, so a run started right after never talks to this one (whose database is gone).
    stop: async () => { kill(); await sql.end(); await smtp.close(); await gone(); await dropDatabase(name); },
  };
}

export interface Dev { email: string; cookie: string; projectId: string; call: (m: string, p: string, j?: unknown, h?: Record<string, string>) => Promise<{ status: number; body: any; headers: Headers }>; v2: (m: string, p: string, j?: unknown) => Promise<any>; v2r: (m: string, p: string, j?: unknown) => Promise<{ status: number; body: any }> }

export async function signUp(base: string, who: string): Promise<Dev> {
  const email = `${who}-${Date.now()}@real-stripe.test`;
  const r = await fetch(`${base}/auth/signup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: `real-${randomBytes(8).toString("hex")}`, name: who, project_name: `${who} app` }) });
  if (r.status !== 201) throw new Error(`sign-up: ${r.status} ${await r.text()}`);
  const cookie = `rd_session=${/rd_session=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")?.[1]}`;
  const call: Dev["call"] = async (method, path, json, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { cookie, ...headers, ...(json !== undefined ? { "content-type": "application/json" } : {}) }, body: json === undefined ? undefined : JSON.stringify(json), redirect: "manual" });
    const t = await res.text(); let body: any = t; try { body = t ? JSON.parse(t) : null; } catch { /* text */ }
    return { status: res.status, body, headers: res.headers };
  };
  const projectId = (await call("GET", "/auth/me")).body.projects[0].id as string;
  const P = `/v2/projects/${projectId}`;
  const v2r = (m: string, p: string, j?: unknown) => call(m, P + p, j);
  const v2 = async (m: string, p: string, j?: unknown) => { const x = await v2r(m, p, j); if (x.status >= 300) throw new Error(`${m} ${P}${p} → ${x.status}: ${JSON.stringify(x.body).slice(0, 400)}`); return x.body; };
  return { email, cookie, projectId, call, v2, v2r };
}

/** The signing secret the Stripe CLI's `listen` uses for this key's account (the same for every `forward` below). */
export function listenSecret(key: string): string {
  const out = execFileSync("stripe", ["listen", "--print-secret"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, STRIPE_API_KEY: key } });
  const m = /whsec_[A-Za-z0-9]+/.exec(out);
  if (!m) throw new Error("stripe listen --print-secret gave no secret");
  return m[0];
}
/** The Stripe CLI forwarding every snapshot event of the account (the key's) to `url`. Test mode only (the CLI's default). */
export function forward(key: string, url: string): { stop: () => void; ready: Promise<void> } {
  // The current CLI makes you choose the events: --all-snapshot is every event of the account, as `listen` used to send.
  const p = spawn("stripe", ["listen", "--all-snapshot", "--forward-to", url], { stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, STRIPE_API_KEY: key } });
  const ready = new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("stripe listen not ready")), 30_000);
    const on = (b: Buffer) => { if (/Ready!/.test(b.toString())) { clearTimeout(t); resolve(); } };
    p.stdout!.on("data", on); p.stderr!.on("data", on);
  });
  return { stop: () => { try { process.kill(-p.pid!, "SIGTERM"); } catch { p.kill("SIGTERM"); } }, ready };
}

/**
 * Pays a Stripe-hosted Checkout page with a test card in a real (headless) browser. `card` defaults to 4242 4242 4242 4242.
 * Checkout now draws its form (email, payment methods, card fields, Pay) inside a Stripe Elements iframe with
 * `payment-*Input` ids; the older page had `#cardNumber` and friends on the page itself. Both are handled: the form is
 * whichever frame holds the card number or the payment-method list.
 */
/**
 * A headless browser Stripe's hosted Checkout draws its payment form in. Playwright's default headless binary
 * (chromium-headless-shell, the old headless mode) announces itself as "HeadlessChrome" and Checkout's Elements iframe
 * never rendered there (3 failed runs, 2026-12). The full Chromium in the new headless mode (`channel: "chromium"`), a
 * desktop Chrome user agent, a desktop viewport, English locale and no automation flag give it the browser it expects.
 * Still headless: no window opens. Needs Playwright's full Chromium once per machine:
 * `pnpm --filter @revenuedot/dashboard exec playwright install chromium`.
 */
export async function checkoutBrowser() {
  const chromium = (createRequire(join(ROOT, "apps/dashboard/package.json"))("playwright") as typeof import("playwright")).chromium;
  const browser = await chromium.launch({ channel: "chromium", headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const major = browser.version().split(".")[0];
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 }, locale: "en-US", timezoneId: "America/Los_Angeles", colorScheme: "light",
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
  });
  return { browser, context, newPage: () => context.newPage(), close: () => browser.close() };
}

export async function payCheckout(url: string, o: { email: string; card?: string; expectUrl?: RegExp }): Promise<{ finalUrl: string; error?: string; screenshot?: string }> {
  const b = await checkoutBrowser();
  const CARD = "#payment-numberInput, #cardNumber", EMAIL = "#linkAuthentication-emailInput, #email";
  try {
    const page = await b.newPage();
    await page.goto(url, { waitUntil: "load" });
    // The frame with the card number wins; else the one with the payment-method list or the Pay button.
    const scan = async () => {
      for (const sel of [CARD, "#payment-method-label-card, [data-testid=payment-form-submit-button]", EMAIL]) {
        for (const f of page.frames()) if (await f.locator(sel).count().catch(() => 0)) return f;
      }
      return null;
    };
    const findForm = async () => {
      // Checkout loads its Elements iframe after the page: wait up to 45 s, reloading once at 20 s if nothing came.
      for (let i = 0; i < 90; i++) {
        const f = await scan();
        if (f) return f;
        if (i === 40) await page.reload({ waitUntil: "load" }).catch(() => null);
        await page.waitForTimeout(500);
      }
      const shot = join(ROOT, "scripts/e2e/real-stripe/build", `checkout-noform-${Date.now()}.png`);
      await page.screenshot({ path: shot, fullPage: true }).catch(() => null);
      throw new Error(`Checkout's payment form did not appear (${shot}): ${(await page.locator("body").innerText().catch(() => "")).slice(0, 300)}`);
    };
    const form = await findForm();
    const email = form.locator(EMAIL).first();
    if (await email.count() && await email.isEditable()) await email.fill(o.email);
    // Never save the test card to Link (the opt-in sends a text message and changes the next run's page).
    for (const box of await form.locator("#enableStripePass, #payment-linkOptInInput").all()) if (await box.isChecked().catch(() => false)) await box.uncheck().catch(() => null);
    const number = form.locator(CARD).first();
    if (!(await number.isVisible().catch(() => false))) {
      // Card is one choice in the payment-method list: pick it to open the card fields.
      const pick = form.locator("#payment-method-label-card");
      if (await pick.count()) await pick.click();
      else await form.getByText("Card", { exact: true }).first().click();
    }
    await number.waitFor({ state: "visible", timeout: 30_000 });
    await number.fill(o.card ?? "4242424242424242");
    await form.locator("#payment-expiryInput, #cardExpiry").first().fill("12 / 34");
    await form.locator("#payment-cvcInput, #cardCvc").first().fill("123");
    const name = form.locator("#payment-nameInput, #billingName").first();
    if (await name.count() && await name.isVisible()) await name.fill("Real Stripe Test");
    const zip = form.locator("#payment-postalCodeInput, #billingPostalCode").first();
    if (await zip.count() && await zip.isVisible()) await zip.fill("94107");
    // Link's "save my information" box can come up ticked once the card is complete; ticked, Checkout wants a phone number
    // ("Your phone number is incomplete") and the payment never goes through. Untick it in every frame that has one.
    const linkOptOut = async () => {
      for (const f of page.frames()) try {
        const boxes = [...await f.locator("#payment-linkOptInInput, #enableStripePass, input[name=enableStripePass], input[type=checkbox][id*=linkOptIn i]").all(),
          ...await f.getByRole("checkbox", { name: /save my info|faster checkout|securely save/i }).all()];
        for (const box of boxes) if (await box.isChecked().catch(() => false)) await box.uncheck({ force: true }).catch(() => null);
      } catch { /* the frame went away (the page is moving on) */ }
    };
    const submit = () => form.locator("[data-testid=payment-form-submit-button], button.SubmitButton, button[type=submit]").first().click();
    const end = o.expectUrl ?? /real-stripe\.test|localhost/;
    await linkOptOut();
    await submit();
    try { await page.waitForURL(end, { timeout: 30_000, waitUntil: "commit" }); } catch { /* declined, asked for a phone, or still on the page */ }
    if (!end.test(page.url())) {
      const phone = await form.getByText(/phone number/i).first().isVisible().catch(() => false);
      if (phone) { await linkOptOut(); await submit(); }
      try { await page.waitForURL(end, { timeout: phone ? 60_000 : 30_000, waitUntil: "commit" }); } catch { /* declined or still on the page */ }
    }
    if (end.test(page.url())) return { finalUrl: page.url() };
    // Not paid: keep a picture of the page for the person reading the run.
    const shot = join(ROOT, "scripts/e2e/real-stripe/build", `checkout-${Date.now()}.png`);
    await page.screenshot({ path: shot }).catch(() => null);
    let err: string | undefined;
    for (const f of [form, page.mainFrame()]) {
      err ??= await f.locator(".p-FieldError, .FieldError, .ConfirmPayment-Error, [role=alert]").filter({ hasText: /\S/ }).first().innerText({ timeout: 2000 }).catch(() => undefined);
    }
    // What Checkout's form held when it did not pay: its checkboxes and phone fields (Link's opt-in shows here).
    const fields: string[] = [];
    for (const f of page.frames()) {
      fields.push(...await f.evaluate(() => [...document.querySelectorAll("input[type=checkbox], input[type=tel]")].map((i) =>
        `${i.type}#${i.id}[${(i as HTMLInputElement).name}] checked=${(i as HTMLInputElement).checked} visible=${(i as HTMLElement).offsetParent !== null}`)).catch(() => [] as string[]));
    }
    return { finalUrl: page.url(), error: err, screenshot: shot, fields } as { finalUrl: string; error?: string; screenshot?: string };
  } finally { await b.close(); }
}

/** Removes what a run made in the Stripe sandbox (everything created after `since`, in seconds): clocks and customers (their
 *  subscriptions go with them), coupons, promotion codes switched off, products and prices archived. Test mode only. */
export async function cleanupStripe(S: ReturnType<typeof stripeApi>, since: number): Promise<string> {
  const counts: Record<string, number> = {};
  const each = async (path: string, params: Record<string, unknown>, fn: (o: any) => Promise<unknown>, kind: string) => {
    for (let i = 0; i < 20; i++) {
      const page = await S("GET", path, { limit: 100, created: { gte: since }, ...params }).catch(() => ({ data: [] }));
      if (!page.data?.length) return;
      for (const o of page.data) { await fn(o).catch(() => null); counts[kind] = (counts[kind] ?? 0) + 1; }
      if (!page.has_more) return;
    }
  };
  const clocks = (await S("GET", "/v1/test_helpers/test_clocks", { limit: 100 }).catch(() => ({ data: [] }))).data.filter((k: any) => k.created >= since);
  for (const k of clocks) { await S("DELETE", `/v1/test_helpers/test_clocks/${k.id}`).catch(() => null); counts.clocks = (counts.clocks ?? 0) + 1; }
  await each("/v1/promotion_codes", { active: true }, (o) => S("POST", `/v1/promotion_codes/${o.id}`, { active: false }), "promotion codes");
  await each("/v1/coupons", {}, (o) => S("DELETE", `/v1/coupons/${o.id}`), "coupons");
  await each("/v1/customers", {}, (o) => S("DELETE", `/v1/customers/${o.id}`), "customers");
  await each("/v1/prices", { active: true }, (o) => S("POST", `/v1/prices/${o.id}`, { active: false }), "prices");
  await each("/v1/products", { active: true }, (o) => S("POST", `/v1/products/${o.id}`, { active: false }), "products");
  return Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "nothing";
}
