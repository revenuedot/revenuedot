import { createHash } from "node:crypto";
import { FUNNEL_PREVIEW_SCRIPT } from "@revenuedot/core/funnels";
import { API_PATH } from "./api-paths.js";

/**
 * Security headers for the RevenueDot dashboard (`app.revenuedot.app` on Cloud, and the bundled SPA on self-host).
 * The dashboard displays one-time webhook signing secrets (`whsec_…`) and secret API keys (`sk_…`), so every HTML
 * page and static asset carries a strict Content-Security-Policy with no `unsafe-inline` or `unsafe-eval` in
 * `script-src`, plus clickjacking, MIME-sniffing and referrer protections.
 */

/** SHA-256 hash of `renderFunnelPage`'s static inline script, allowed only for the Funnel Builder's sandboxed `srcDoc` preview iframe. */
export const FUNNEL_PREVIEW_SCRIPT_HASH = createHash("sha256").update(FUNNEL_PREVIEW_SCRIPT).digest("base64");

export interface DashboardHeaderOptions {
  /** RevenueDot Cloud (`app.revenuedot.app`): allows DataFast analytics and the Cloud API origin. */
  cloud?: boolean;
  /** External API origin when different from the dashboard origin (e.g. `https://api.revenuedot.app` on Cloud). */
  apiOrigin?: string;
  /** Request URL, used to pin WebSocket connections (`ws:`/`wss:`) to this host and emit HSTS on HTTPS. */
  requestUrl?: URL | string;
}

function originOf(raw?: string): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

function unique(values: (string | null | undefined | false)[]): string[] {
  const out: string[] = [];
  for (const v of values) if (v && !out.includes(v)) out.push(v);
  return out;
}

/** Strict Content-Security-Policy for the dashboard SPA without breaking Vite bundles, Google Fonts, AI WebSockets, paywall assets, or Funnel preview iframes. */
export function dashboardCsp(opts: DashboardHeaderOptions = {}): string {
  const reqUrl = opts.requestUrl ? (typeof opts.requestUrl === "string" ? new URL(opts.requestUrl) : opts.requestUrl) : null;
  const reqOrigin = reqUrl?.origin ?? null;
  const rawApiOrigin = originOf(opts.apiOrigin);
  // Omit the API origin when it already matches `'self'` (same-origin self-hosted deployments).
  const apiOrigin = rawApiOrigin && rawApiOrigin !== reqOrigin ? rawApiOrigin : null;
  const wsOrigin = reqUrl ? `${reqUrl.protocol === "https:" ? "wss:" : "ws:"}//${reqUrl.host}` : null;
  const datafast = opts.cloud ? "https://datafa.st" : null;

  const directives = [
    "default-src 'self'",
    `script-src ${unique(["'self'", datafast, `'sha256-${FUNNEL_PREVIEW_SCRIPT_HASH}'`]).join(" ")}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    `font-src ${unique(["'self'", "https://fonts.gstatic.com", apiOrigin, "data:"]).join(" ")}`,
    `img-src ${unique(["'self'", "data:", "blob:", apiOrigin?.startsWith("http://") ? apiOrigin : null, "https:"]).join(" ")}`,
    `media-src ${unique(["'self'", "data:", "blob:", apiOrigin?.startsWith("http://") ? apiOrigin : null, "https:"]).join(" ")}`,
    `connect-src ${unique(["'self'", apiOrigin, datafast, wsOrigin, "blob:", "data:"]).join(" ")}`,
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  return directives.join("; ");
}

/** Full set of security headers applied to dashboard HTML and static asset responses. */
export function dashboardSecurityHeaders(opts: DashboardHeaderOptions = {}): Record<string, string> {
  const reqUrl = opts.requestUrl ? (typeof opts.requestUrl === "string" ? new URL(opts.requestUrl) : opts.requestUrl) : null;
  const isHttps = reqUrl?.protocol === "https:";
  return {
    "content-security-policy": dashboardCsp(opts),
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    ...(isHttps ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
  };
}

/** Clones a dashboard Response (Workers asset responses have immutable headers) and attaches the security headers. */
export function withDashboardSecurityHeaders(res: Response, opts: DashboardHeaderOptions = {}): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(dashboardSecurityHeaders(opts))) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Cloud Worker dashboard handler (entry.worker.ts): on the dashboard host (`app.revenuedot.app`, localhost), serves
 * every non-API path from Cloudflare `ASSETS` with the strict CSP and security headers attached. Returns null for API
 * hosts and API paths so the Worker hands them to the Hono app.
 */
export async function maybeServeCloudDashboard(
  req: Request,
  env: { ASSETS: { fetch(req: Request): Promise<Response> }; REVENUEDOT_API_URL?: string },
): Promise<Response | null> {
  const url = new URL(req.url);
  const dashboardHost = url.hostname.startsWith("app.") || url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (!dashboardHost || API_PATH.test(url.pathname)) return null;
  return withDashboardSecurityHeaders(await env.ASSETS.fetch(req), {
    cloud: true,
    apiOrigin: env.REVENUEDOT_API_URL || "https://api.revenuedot.app",
    requestUrl: url,
  });
}
