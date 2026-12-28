import { eq, inArray, sql } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { schema } from "@revenuedot/db";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { check } from "../validation.js";
import type { Deps } from "../context.js";
import { SESSION_COOKIE, createSession, hashPassword, login, logout, projectsForUser, sessionUser, signup, type SessionMethod } from "../services/sessions.js";
import { LIMITS, checkSecondFactor, countCodeAttempt, forgiveCodeAttempt, issueChallenge, pendingEmailChange, preferencesOf, preferencesPatch, recoveryCodesLeft, twoFactorOn, type User } from "../services/account.js";
import { twoFactorEmail } from "../mail/templates.js";
import { trySend } from "../mail/index.js";
import {
  checkToken, consumeToken, defer, linkBase, needsVerification, rememberOrigin, requestOrigin, retireTokens, sendPasswordReset, sendVerification,
} from "../services/account-email.js";
import { acceptInvite, inviteByToken, normEmail } from "../services/members.js";
import { clientIp, hit } from "../services/rate-limit.js";
import { stripeProblem } from "../services/billing/stripe.js";
import { accountPlanOf } from "../services/billing/plans.js";
import { gateOf, gateOn, type Gate } from "../services/billing/gate.js";

const Password = z.string().min(8, "Use at least 8 characters for your password.").max(200, "Use at most 200 characters for your password.");
const Email = z.string().trim().toLowerCase().email("Enter a valid email address.");
/** An IANA time zone ("Europe/Berlin") the runtime knows; anything else is dropped rather than refused. */
const TimeZone = z.string().max(64).optional().transform((v) => {
  if (!v) return undefined;
  try { new Intl.DateTimeFormat("en-US", { timeZone: v }); return v; } catch { return undefined; }
});
const Signup = z.object({
  email: Email, password: Password, name: z.string().max(100).optional(), project_name: z.string().max(100).optional(), invite_token: z.string().max(200).optional(),
  // Onboarding emails (prd/onboarding-emails/PRD.md): the browser's time zone, and a referral code from /signup?ref=….
  time_zone: TimeZone, ref: z.string().max(40).regex(/^[A-Za-z0-9_-]*$/).optional().catch(undefined),
});
const Login = z.object({ email: Email, password: z.string().min(1) });
const Forgot = z.object({ email: z.string().max(320) });
const Token = z.object({ token: z.string().min(1).max(200) });
const Reset = z.object({ token: z.string().min(1).max(200), password: Password });
const MeUpdate = z.object({
  name: z.string().trim().max(100).nullable().optional(), alert_emails: z.boolean().optional(), integration_alert_emails: z.boolean().optional(), insights_emails: z.boolean().optional(),
  // Account settings → Interface and Date and region (prd/account-settings); checked by preferencesPatch.
  theme: z.unknown().optional(), tint: z.unknown().optional(), week_start: z.unknown().optional(), display_currency: z.unknown().optional(),
  // Onboarding and growth emails (prd/onboarding-emails/PRD.md).
  product_emails: z.boolean().optional(), time_zone: TimeZone, journey_path: z.enum(["new", "revenuecat"]).optional(),
});
const TwoFactorLogin = z.object({ challenge: z.string().min(1).max(200), code: z.string().max(40).optional(), recovery_code: z.string().max(40).optional() });

const MIN = 60_000;
/** Password reset: requests per IP per 15 minutes (429 beyond), and emails per address per hour (silently skipped beyond). */
export const RESET_LIMITS = { perIp: 5, ipWindowMs: 15 * MIN, perEmail: 3, emailWindowMs: 60 * MIN };
/** Verification resends per user per hour. */
export const RESEND_LIMIT = { perUser: 5, windowMs: 60 * MIN };
const FORGOT_ANSWER = { ok: true, message: "If an account uses this email, we sent it a link to reset the password. The link expires in 1 hour." };
const TOKEN_ERRORS = {
  invalid: "This link is not valid. Ask for a new one.",
  expired: "This link has expired. Ask for a new one.",
  used: "This link was already used. Ask for a new one if you still need it.",
} as const;

/** Dashboard sign-in, password reset, email verification and invites. The session cookie also authorizes /v2 for the user's projects. */
export function authRoutes(deps: Deps) {
  const r = new Hono();
  const cookieOpts = (secure: boolean) => ({ httpOnly: true, sameSite: "Lax" as const, secure, path: "/", maxAge: 30 * 86400 });
  const isHttps = (url: string) => url.startsWith("https:");
  const origin = (c: Context) => requestOrigin(c.req.url, (n) => c.req.header(n));
  const base = (c: Context) => linkBase(deps, origin(c));
  const startSession = async (c: Context, userId: string, method: SessionMethod = "password") => setCookie(c, SESSION_COOKIE,
    await createSession(deps.db, userId, deps.now(), { method, userAgent: c.req.header("user-agent") ?? null, ip: clientIp((n) => c.req.header(n), c.env) }), cookieOpts(isHttps(c.req.url)));
  const json = async (c: Context) => c.req.json().catch(() => ({}));
  const bad = (c: Context, message: string) => c.json({ type: "invalid_request", message }, 400);
  const me = (c: Context) => sessionUser(deps.db, getCookie(c, SESSION_COOKIE), deps.now());
  /** The user as GET /auth/me shows it: profile, preferences, security state and a waiting email change. */
  const userOut = async (u: User) => ({
    id: u.id, email: u.email, name: u.name, email_verified: !!u.emailVerifiedAt, alert_emails: u.alertEmails, integration_alert_emails: u.integrationAlertEmails, insights_emails: u.insightsEmails,
    product_emails: u.productEmails, time_zone: u.timeZone, journey_path: u.journeyPath,
    preferences: preferencesOf(u), has_password: !!u.passwordHash,
    two_factor: { enabled: twoFactorOn(u), enabled_at: u.totpEnabledAt?.getTime() ?? null, recovery_codes_left: twoFactorOn(u) ? await recoveryCodesLeft(deps.db, u.id) : 0 },
    pending_email: await pendingEmailChange(deps.db, u, deps.now()), password_changed_at: u.passwordChangedAt?.getTime() ?? null, created_at: u.createdAt.getTime(),
  });
  const meExtras = async (c: Context, userId: string) => {
    const extra: Record<string, unknown> = {};
    for (const x of deps.extensions ?? []) Object.assign(extra, await x.me?.({ deps, userId, sessionId: getCookie(c, SESSION_COOKIE) ?? null }));
    return extra;
  };
  r.use("/auth/*", async (c, next) => { rememberOrigin(origin(c)); await next(); });

  // Self-hosted servers default to one owner account; the cloud edition takes sign-ups from anyone.
  const signupOpen = async () => {
    if (deps.edition === "cloud" || deps.signup !== "owner_only") return true;
    const [row] = await deps.db.select({ n: sql<number>`count(*)` }).from(schema.users);
    return Number(row?.n ?? 0) === 0;
  };

  // What the sign-in pages need before showing a form. No session required.
  // signed_in lets the sign-in pages skip their form without probing /auth/me, which answers 401 when signed out.
  r.get("/auth/config", async (c) => {
    const extra: Record<string, unknown> = {};
    for (const x of deps.extensions ?? []) Object.assign(extra, await x.config?.(deps));
    return c.json({ edition: deps.edition ?? "self-hosted", signup: (await signupOpen()) ? "open" : "closed", signed_in: !!(await me(c)), ...extra });
  });
  // Enterprise extensions may refuse password sign-in, sign-up and reset for an address (enforced single sign-on).
  const passwordRefusal = async (email: string) => {
    for (const x of deps.extensions ?? []) { const r = await x.passwordPolicy?.({ deps, email: normEmail(email) }); if (r) return r; }
    return null;
  };
  const ssoRequired = (c: Context, r: { message: string; sso_url?: string }) => c.json({ type: "sso_required", message: r.message, ...(r.sso_url ? { sso_url: r.sso_url } : {}) }, 403);

  r.post("/auth/signup", async (c) => {
    const p = check(Signup, await json(c));
    // An invite lets its address create an account even where sign-up is closed.
    let invite = null;
    if (p.success && p.data.invite_token) {
      const found = await inviteByToken(deps.db, p.data.invite_token, deps.now());
      if (!found.ok) return c.json({ type: "invite_invalid", message: found.reason === "expired" ? "This invite has expired. Ask for a new one." : "This invite is no longer valid. Ask for a new one." }, 400);
      if (normEmail(p.data.email) !== found.invite.email) return c.json({ type: "invite_email_mismatch", message: `This invite is for ${found.invite.email}. Sign up with that address.` }, 400);
      invite = found.invite;
    }
    if (!invite && !(await signupOpen())) {
      return c.json({ type: "signup_closed", message: "Sign-up is closed on this server: it has an owner account already. The owner can open it by setting REVENUEDOT_ALLOW_SIGNUP=true, or invite you to a project." }, 403);
    }
    if (!p.success) return bad(c, p.error.issues[0]?.message ?? "Invalid request.");
    const refusal = await passwordRefusal(p.data.email);
    if (refusal) return ssoRequired(c, refusal);
    const now = deps.now();
    const res = await signup(deps.db, {
      email: p.data.email, password: p.data.password, name: p.data.name,
      // Invited people join the inviting project instead of getting an empty one.
      projectName: invite ? undefined : p.data.project_name?.trim() || "My project",
      // The invite link proved the inbox.
      emailVerifiedAt: invite ? now : null,
      timeZone: p.data.time_zone ?? null, referredBy: p.data.ref?.toLowerCase() || null,
    });
    if ("error" in res) return c.json({ type: "conflict", message: invite ? "An account with this email already exists. Sign in to accept the invite." : res.error }, 409);
    if (invite) await acceptInvite(deps.db, invite, res.userId!, now);
    else if (deps.edition === "cloud") {
      const b = base(c);
      const user = { id: res.userId!, email: normEmail(p.data.email) };
      defer(deps, () => sendVerification(deps, user, b));
    }
    await startSession(c, res.userId!, invite ? "invite" : "signup");
    return c.json({ ok: true, ...(invite ? { project_id: invite.projectId } : {}) }, 201);
  });

  r.post("/auth/login", async (c) => {
    const p = Login.safeParse(await json(c));
    if (!p.success) return c.json({ type: "invalid_request", message: "Enter your email and password." }, 400);
    const refusal = await passwordRefusal(p.data.email);
    if (refusal) return ssoRequired(c, refusal);
    const u = await login(deps.db, p.data.email, p.data.password);
    if (!u) return c.json({ type: "authentication_error", message: "Email or password is incorrect." }, 401);
    // Two-factor on: no session yet. The browser finishes with POST /auth/login/2fa and the challenge.
    if (twoFactorOn(u)) return c.json(await challengeBody(u));
    await startSession(c, u.id);
    return c.json({ ok: true });
  });

  const challengeBody = async (u: User) => ({
    ok: false, two_factor_required: true, challenge: await issueChallenge(deps.db, u, deps.now()), methods: ["totp", "recovery_code"],
    message: "Enter the 6-digit code from your authenticator app, or a recovery code.",
  });

  // Sign-in, step 2 (prd/account-settings §3): the challenge from step 1 with a TOTP code or a recovery code.
  r.post("/auth/login/2fa", async (c) => {
    const p = TwoFactorLogin.safeParse(await json(c));
    if (!p.success) return bad(c, "Send the challenge and a code.");
    const now = deps.now();
    const t = await checkToken(deps.db, "two_factor", p.data.challenge, now);
    if (!t.ok) return c.json({ type: "challenge_invalid", reason: t.reason, message: t.reason === "expired" ? "This sign-in took too long. Enter your password again." : "This sign-in is no longer valid. Enter your password again." }, 400);
    const challengeKey = `2fa:challenge:${t.row.hash}`;
    if (!(await hit(deps.db, challengeKey, LIMITS.perChallenge.n, LIMITS.perChallenge.ms, now))) {
      await retireTokens(deps.db, "two_factor", t.user.id, now);
      return c.json({ type: "rate_limit_error", message: "Too many wrong codes. Enter your password again." }, 429);
    }
    if (!(await countCodeAttempt(deps.db, t.user.id, now))) {
      return c.json({ type: "rate_limit_error", message: "Too many code attempts. Try again in 15 minutes." }, 429);
    }
    if (!twoFactorOn(t.user)) return c.json({ type: "challenge_invalid", reason: "invalid", message: "Two-factor authentication is off for this account. Sign in again." }, 400);
    const f = await checkSecondFactor(deps, t.user, { code: p.data.code, recovery_code: p.data.recovery_code }, now);
    if (!f.ok) return c.json({ type: "authentication_error", message: f.reason === "missing" ? "Enter a code." : "That code is not right. Check your authenticator app, or use a recovery code." }, 401);
    await forgiveCodeAttempt(deps.db, t.user.id);
    const used = await consumeToken(deps.db, "two_factor", p.data.challenge, now);
    if (!used.ok) return c.json({ type: "challenge_invalid", reason: used.reason, message: "This sign-in is no longer valid. Enter your password again." }, 400);
    if (f.method === "recovery_code") {
      const b = base(c);
      defer(deps, () => trySend(deps.mailer, { to: t.user.email, ...twoFactorEmail({ base: b, email: t.user.email, kind: "recovery_used", remaining: f.remaining }) }));
    }
    await startSession(c, t.user.id, "two_factor");
    return c.json({ ok: true, ...(f.method === "recovery_code" ? { recovery_codes_left: f.remaining } : {}) });
  });

  r.post("/auth/logout", async (c) => {
    const sid = getCookie(c, SESSION_COOKIE);
    if (sid) await logout(deps.db, sid);
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  // Log out of all sessions: every browser of this user, this one included.
  r.post("/auth/logout/all", async (c) => {
    const site = c.req.header("sec-fetch-site");
    if (site === "cross-site" || site === "same-site") return c.json({ type: "authorization_error", message: "Dashboard requests must come from the dashboard." }, 403);
    const u = await me(c);
    if (!u) return c.json({ type: "authentication_error", message: "Not signed in." }, 401);
    const gone = await deps.db.delete(schema.sessions).where(eq(schema.sessions.userId, u.id)).returning({ id: schema.sessions.id });
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true, sessions_revoked: gone.length });
  });

  r.get("/auth/me", async (c) => {
    const u = await me(c);
    if (!u) return c.json({ type: "authentication_error", message: "Not signed in." }, 401);
    const projects = await projectsForUser(deps.db, u.id);
    const gates = await projectGates(deps, u.id, projects.map((p: { id: string }) => p.id));
    return c.json({
      user: await userOut(u),
      // Cloud: the plan and billing status (prd/cloud-billing/PRD.md); self-hosted servers have no plan. `billing_ready`:
      // RevenueDot's Stripe is set up; until then the dashboard links no Billing page, as before billing existed.
      account: {
        edition: deps.edition ?? "self-hosted", plan: deps.edition === "cloud" ? accountPlanOf(u.plan) : u.plan, billing_ready: deps.edition === "cloud" && !stripeProblem(deps.billing),
        // The go-live gate of this account and of each project's owner (prd/cloud-billing/PRD.md): banners and the 402 panels.
        gate: gates.own, project_gates: gates.projects,
        billing_status: deps.edition === "cloud" ? (await deps.db.select({ s: schema.billingAccounts.status }).from(schema.billingAccounts).where(eq(schema.billingAccounts.userId, u.id)))[0]?.s ?? "none" : null, email_verification_required: needsVerification(deps, u),
        // Account settings → General lists the Stripe accounts connected with Connect with Stripe (prd/web-billing §8); the rest are cloud-only features (prd/attribution-benchmarks-insights).
        features: { stripe_connect: true, benchmarks: !!deps.benchmarks, insights_digest: !!deps.insightsDigest && !!deps.assistant },
      },
      projects,
      ...(await meExtras(c, u.id)),
    });
  });

  // Account settings: display name, alert emails, and the preferences of Interface and Date and region.
  r.post("/auth/me", async (c) => {
    const u = await me(c);
    if (!u) return c.json({ type: "authentication_error", message: "Not signed in." }, 401);
    const p = check(MeUpdate, await json(c));
    if (!p.success) return bad(c, p.error.issues[0]?.message ?? "Invalid request.");
    const prefs = preferencesPatch(p.data as Record<string, unknown>);
    if ("error" in prefs) return bad(c, prefs.error);
    const set: Partial<typeof schema.users.$inferInsert> = { ...prefs.set };
    if (p.data.name !== undefined) set.name = p.data.name || null;
    if (p.data.alert_emails !== undefined) set.alertEmails = p.data.alert_emails;
    if (p.data.integration_alert_emails !== undefined) set.integrationAlertEmails = p.data.integration_alert_emails;
    if (p.data.insights_emails !== undefined) set.insightsEmails = p.data.insights_emails;
    if (p.data.product_emails !== undefined) set.productEmails = p.data.product_emails;
    if (p.data.time_zone) set.timeZone = p.data.time_zone;
    if (p.data.journey_path) set.journeyPath = p.data.journey_path;
    const [row] = Object.keys(set).length ? await deps.db.update(schema.users).set(set).where(eq(schema.users.id, u.id)).returning() : [u];
    return c.json({ user: await userOut(row!) });
  });

  // Password reset, step 1. The same answer, after the same work, whether or not the account exists: the lookup and
  // the email happen after the response.
  r.post("/auth/password/forgot", async (c) => {
    const p = Forgot.safeParse(await json(c));
    const email = p.success ? normEmail(p.data.email) : "";
    if (!email || !z.string().email().safeParse(email).success) return bad(c, "Enter a valid email address.");
    const now = deps.now();
    if (!(await hit(deps.db, `pwreset:ip:${clientIp((n) => c.req.header(n), c.env)}`, RESET_LIMITS.perIp, RESET_LIMITS.ipWindowMs, now))) {
      return c.json({ type: "rate_limit_error", message: "Too many password reset requests. Try again in 15 minutes." }, 429);
    }
    const b = base(c);
    defer(deps, async () => {
      if (!(await hit(deps.db, `pwreset:email:${email}`, RESET_LIMITS.perEmail, RESET_LIMITS.emailWindowMs, now))) return;
      if (await passwordRefusal(email)) return;
      const [u] = await deps.db.select().from(schema.users).where(eq(schema.users.email, email)).limit(1);
      if (u) await sendPasswordReset(deps, u, b);
    });
    return c.json(FORGOT_ANSWER);
  });

  // Whether a reset link still works, so the page can say so before the user types a new password.
  r.post("/auth/password/check", async (c) => {
    const p = Token.safeParse(await json(c));
    if (!p.success) return bad(c, TOKEN_ERRORS.invalid);
    const t = await checkToken(deps.db, "password_reset", p.data.token, deps.now());
    return t.ok ? c.json({ valid: true, email: t.user.email }) : c.json({ valid: false, reason: t.reason, message: TOKEN_ERRORS[t.reason] });
  });

  // Password reset, step 2: new password, every session revoked, this browser signed in.
  r.post("/auth/password/reset", async (c) => {
    const p = Reset.safeParse(await json(c));
    if (!p.success) return bad(c, p.error.issues.find((i) => i.path[0] === "password")?.message ?? TOKEN_ERRORS.invalid);
    const now = deps.now();
    const t = await consumeToken(deps.db, "password_reset", p.data.token, now);
    if (!t.ok) return c.json({ type: "token_invalid", reason: t.reason, message: TOKEN_ERRORS[t.reason] }, 400);
    const refusal = await passwordRefusal(t.user.email);
    if (refusal) return ssoRequired(c, refusal);
    await deps.db.update(schema.users).set({ passwordHash: await hashPassword(p.data.password), emailVerifiedAt: t.user.emailVerifiedAt ?? now, passwordChangedAt: now }).where(eq(schema.users.id, t.user.id));
    await deps.db.delete(schema.sessions).where(eq(schema.sessions.userId, t.user.id));
    await retireTokens(deps.db, "password_reset", t.user.id, now);
    // Sign-ins half done with the old password (a correct password, no code yet) end too.
    await retireTokens(deps.db, "two_factor", t.user.id, now);
    // The link proves the inbox, not the phone: with two-factor on, the new password still needs a code to sign in.
    if (twoFactorOn(t.user)) return c.json({ ...(await challengeBody(t.user)), password_reset: true });
    await startSession(c, t.user.id, "reset");
    return c.json({ ok: true });
  });

  r.post("/auth/email/verify", async (c) => {
    const p = Token.safeParse(await json(c));
    if (!p.success) return bad(c, TOKEN_ERRORS.invalid);
    const now = deps.now();
    const t = await consumeToken(deps.db, "email_verify", p.data.token, now);
    if (!t.ok) return c.json({ type: "token_invalid", reason: t.reason, message: TOKEN_ERRORS[t.reason] }, 400);
    await deps.db.update(schema.users).set({ emailVerifiedAt: t.user.emailVerifiedAt ?? now }).where(eq(schema.users.id, t.user.id));
    return c.json({ ok: true, email: t.user.email });
  });

  r.post("/auth/email/verify/resend", async (c) => {
    const u = await me(c);
    if (!u) return c.json({ type: "authentication_error", message: "Not signed in." }, 401);
    if (u.emailVerifiedAt) return c.json({ ok: true, already_verified: true });
    if (!(await hit(deps.db, `verify:user:${u.id}`, RESEND_LIMIT.perUser, RESEND_LIMIT.windowMs, deps.now()))) {
      return c.json({ type: "rate_limit_error", message: "Too many emails sent. Try again in an hour." }, 429);
    }
    const sent = await sendVerification(deps, u, base(c));
    if (!sent) return c.json({ type: "server_error", message: "The email could not be sent. Try again in a few minutes." }, 502);
    return c.json({ ok: true, email: u.email });
  });

  // Invite page: who invited whom to what. Works without a session.
  r.get("/auth/invites/:token", async (c) => {
    const found = await inviteByToken(deps.db, c.req.param("token"), deps.now());
    if (!found.ok) return c.json({ type: "invite_invalid", reason: found.reason, message: found.reason === "expired" ? "This invite has expired. Ask the person who invited you for a new one." : found.reason === "accepted" ? "This invite was already accepted." : "This invite is no longer valid." }, 404);
    const [existing] = await deps.db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, found.invite.email)).limit(1);
    return c.json({
      object: "invite", email: found.invite.email, role: found.invite.role, project: { id: found.project.id, name: found.project.name },
      invited_by: found.inviter ? { name: found.inviter.name, email: found.inviter.email } : null,
      expires_at: found.invite.expiresAt.getTime(), account_exists: !!existing,
    });
  });

  // An existing user accepts while signed in with the invited address.
  r.post("/auth/invites/:token/accept", async (c) => {
    const u = await me(c);
    if (!u) return c.json({ type: "authentication_error", message: "Sign in to accept the invite." }, 401);
    const now = deps.now();
    const found = await inviteByToken(deps.db, c.req.param("token"), now);
    if (!found.ok) return c.json({ type: "invite_invalid", reason: found.reason, message: "This invite is no longer valid." }, 404);
    if (found.invite.email !== u.email) return c.json({ type: "invite_email_mismatch", message: `This invite is for ${found.invite.email}, and you are signed in as ${u.email}. Sign in with the invited address.` }, 403);
    if (!(await acceptInvite(deps.db, found.invite, u.id, now))) return c.json({ type: "invite_invalid", message: "This invite is no longer valid." }, 404);
    // Following the invite link proved the inbox.
    if (!u.emailVerifiedAt) await deps.db.update(schema.users).set({ emailVerifiedAt: now }).where(eq(schema.users.id, u.id));
    return c.json({ ok: true, project_id: found.invite.projectId });
  });
  return r;
}

/** The go-live gate of the signed-in account and of the owner of every project it can open (Cloud with billing set up). */
async function projectGates(deps: Deps, userId: string, projectIds: string[]): Promise<{ own: Gate; projects: Record<string, Gate & { owner_is_you: boolean; owner_name: string | null }> }> {
  const now = deps.now();
  const on = gateOn(deps);
  const A = schema.billingAccounts;
  const [mine] = on ? await deps.db.select({ plan: A.plan, liveAt: A.liveAt, graceEndsAt: A.graceEndsAt }).from(A).where(eq(A.userId, userId)) : [];
  const projects: Record<string, Gate & { owner_is_you: boolean; owner_name: string | null }> = {};
  if (on && projectIds.length) {
    const rows = await deps.db.select({ id: schema.projects.id, owner: schema.projects.ownerUserId, name: schema.users.name, email: schema.users.email, plan: A.plan, liveAt: A.liveAt, graceEndsAt: A.graceEndsAt })
      .from(schema.projects).leftJoin(schema.users, eq(schema.users.id, schema.projects.ownerUserId)).leftJoin(A, eq(A.userId, schema.projects.ownerUserId))
      .where(inArray(schema.projects.id, projectIds));
    for (const r of rows) {
      const g = r.owner ? gateOf(r.plan === null ? null : { plan: r.plan, liveAt: r.liveAt, graceEndsAt: r.graceEndsAt }, now, on) : gateOf(null, now, false);
      projects[r.id] = { ...g, owner_is_you: r.owner === userId, owner_name: r.owner ? r.name || r.email : null };
    }
  }
  return { own: gateOf(mine ?? null, now, on), projects };
}
