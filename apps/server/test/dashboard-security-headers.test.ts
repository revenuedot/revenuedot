import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FUNNEL_PREVIEW_SCRIPT, renderFunnelPage, starterFunnel } from "@revenuedot/core/funnels";
import { dashboardCsp, dashboardSecurityHeaders, FUNNEL_PREVIEW_SCRIPT_HASH, maybeServeCloudDashboard, withDashboardSecurityHeaders } from "../src/security-headers.js";

/** Parse a CSP header string into directive -> token list for precise assertions. */
function parseCsp(header: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const part of header.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length) out[tokens[0]!] = tokens.slice(1);
  }
  return out;
}

describe("dashboard security headers and strict CSP", () => {
  it("builds a strict Cloud CSP for app.revenuedot.app with no unsafe-inline or unsafe-eval scripts", () => {
    const headers = dashboardSecurityHeaders({
      cloud: true,
      apiOrigin: "https://api.revenuedot.app",
      requestUrl: "https://app.revenuedot.app/projects/proj1/integrations/webhooks",
    });
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["x-frame-options"]).toBe("DENY");
    expect(headers["permissions-policy"]).toBe("camera=(), microphone=(), geolocation=()");
    expect(headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");

    const csp = parseCsp(headers["content-security-policy"]!);
    expect(csp["default-src"]).toEqual(["'self'"]);
    expect(csp["script-src"]).toContain("'self'");
    expect(csp["script-src"]).toContain("https://datafa.st");
    expect(csp["script-src"]).toContain(`'sha256-${FUNNEL_PREVIEW_SCRIPT_HASH}'`);
    expect(csp["script-src"]).not.toContain("'unsafe-inline'");
    expect(csp["script-src"]).not.toContain("'unsafe-eval'");
    expect(csp["style-src"]).toEqual(["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"]);
    expect(csp["font-src"]).toEqual(["'self'", "https://fonts.gstatic.com", "https://api.revenuedot.app", "data:"]);
    expect(csp["img-src"]).toEqual(["'self'", "data:", "blob:", "https:"]);
    expect(csp["media-src"]).toEqual(["'self'", "data:", "blob:", "https:"]);
    expect(csp["connect-src"]).toEqual(["'self'", "https://api.revenuedot.app", "https://datafa.st", "wss://app.revenuedot.app", "blob:", "data:"]);
    expect(csp["frame-src"]).toEqual(["'self'"]);
    expect(csp["object-src"]).toEqual(["'none'"]);
    expect(csp["base-uri"]).toEqual(["'none'"]);
    expect(csp["form-action"]).toEqual(["'self'"]);
    expect(csp["frame-ancestors"]).toEqual(["'none'"]);
  });

  it("matches the exact inline script emitted by renderFunnelPage in preview mode", () => {
    const html = renderFunnelPage({ funnel: starterFunnel(), look: { app_name: "Wisekey" }, packages: {}, mode: "preview" });
    const match = /<script>([\s\S]+?)<\/script><\/body>/.exec(html);
    expect(match?.[1]).toBe(FUNNEL_PREVIEW_SCRIPT);
    const actualHash = createHash("sha256").update(match![1]!).digest("base64");
    expect(actualHash).toBe(FUNNEL_PREVIEW_SCRIPT_HASH);
  });

  it("omits DataFast and HSTS on plain-HTTP self-hosted dashboards", () => {
    const headers = dashboardSecurityHeaders({ requestUrl: "http://localhost:8787/projects/proj1/overview" });
    expect(headers["strict-transport-security"]).toBeUndefined();
    const csp = parseCsp(headers["content-security-policy"]!);
    expect(csp["script-src"]).not.toContain("https://datafa.st");
    expect(csp["connect-src"]).not.toContain("https://datafa.st");
    expect(csp["connect-src"]).toContain("ws://localhost:8787");
    expect(dashboardCsp({ apiOrigin: "http://localhost:8787", requestUrl: "http://localhost:8787/" })).not.toContain("http://localhost:8787");
  });

  it("clones immutable asset responses without losing existing headers", async () => {
    const orig = new Response("<!doctype html><html></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=0", etag: '"abc"' },
    });
    const secured = withDashboardSecurityHeaders(orig, { cloud: true, apiOrigin: "https://api.revenuedot.app", requestUrl: "https://app.revenuedot.app/" });
    expect(secured.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(secured.headers.get("etag")).toBe('"abc"');
    expect(secured.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(secured.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await secured.text()).toBe("<!doctype html><html></html>");
  });

  it("Cloudflare Worker dashboard handler attaches CSP and security headers on app.revenuedot.app and skips API routes/hosts", async () => {
    const assetRequests: string[] = [];
    const env = {
      ASSETS: {
        async fetch(req: Request) {
          assetRequests.push(req.url);
          const isJs = req.url.endsWith(".js");
          return new Response(isJs ? "console.log('ok')" : "<!doctype html><div id='root'></div>", {
            status: 200,
            headers: { "content-type": isJs ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8" },
          });
        },
      },
    };

    for (const [method, url] of [
      ["GET", "https://app.revenuedot.app/"],
      ["HEAD", "https://app.revenuedot.app/"],
      ["GET", "https://app.revenuedot.app/projects/proj1/integrations/webhooks"],
      ["GET", "https://app.revenuedot.app/assets/index-abc123.js"],
    ] as const) {
      const res = await maybeServeCloudDashboard(new Request(url, { method }), env);
      expect(res, `${method} ${url}`).not.toBeNull();
      expect(res!.status, `${method} ${url}`).toBe(200);
      const csp = res!.headers.get("content-security-policy");
      expect(csp, `${method} ${url} CSP`).toBeTruthy();
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("https://api.revenuedot.app");
      expect(csp).toContain("https://datafa.st");
      expect(csp).toContain("wss://app.revenuedot.app");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
      expect(res!.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res!.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(res!.headers.get("x-frame-options")).toBe("DENY");
      expect(res!.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
    }
    expect(assetRequests).toHaveLength(4);

    // API paths on app.revenuedot.app and any path on api.revenuedot.app pass through to Hono (null).
    expect(await maybeServeCloudDashboard(new Request("https://app.revenuedot.app/v2/projects"), env)).toBeNull();
    expect(await maybeServeCloudDashboard(new Request("https://app.revenuedot.app/auth/me"), env)).toBeNull();
    expect(await maybeServeCloudDashboard(new Request("https://api.revenuedot.app/"), env)).toBeNull();
    expect(assetRequests).toHaveLength(4);
  });
});
