/**
 * The running build's source revision (issue #208): Account settings → General → Build reads GET /v1/version from the
 * running API. The e2e server is built without metadata, so it shows "unknown"; an answer with a commit (routed in the
 * browser) shows the short SHA, copies the full one and links to the commit on GitHub. Desktop, 390px and dark mode.
 *   pnpm --filter @revenuedot/dashboard e2e -- build-info
 */
import { expect, test, type Page } from "@playwright/test";

const SHA = "4b474789c0ffee00112233445566778899aabbcc";

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email", { exact: true }).fill("e2e@revenuedot.test");
  await page.getByLabel("Password").fill("e2e-password-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/projects\/[^/]+\/overview/);
}
const buildPanel = (page: Page) => page.locator("section#build");

test("Build: the API's commit from the running server, unknown when it has none", async ({ page, context }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await signIn(page);

  // The real server, built without metadata.
  const real = await (await page.request.get("/v1/version")).json();
  expect(real).toEqual({ version: "unknown", commit: "unknown", commit_short: "unknown", built_at: "unknown", commit_url: null });
  await page.goto("/account/general");
  const panel = buildPanel(page);
  await expect(panel.getByText("Build", { exact: true })).toBeVisible();
  await expect(panel.locator('[data-build="api"] [data-commit="unknown"]')).toHaveText("unknown");
  await expect(panel.getByText("Version unknown · built unknown")).toBeVisible();
  await expect(panel.getByRole("link", { name: "View commit" })).toHaveCount(0);

  // A server built from a commit.
  await page.route("**/v1/version", (r) => r.fulfill({ json: { version: "v2026.12.07", commit: SHA, commit_short: SHA.slice(0, 7), built_at: "2026-12-14T09:30:00.000Z", commit_url: `https://github.com/revenuedot/revenuedot/commit/${SHA}` } }));
  await page.reload();
  await expect(panel.locator('[data-build="api"]')).toContainText("4b47478");
  await expect(panel.locator('[data-build="api"]')).toContainText("v2026.12.07");
  await expect(panel.getByRole("link", { name: "View commit" })).toHaveAttribute("href", `https://github.com/revenuedot/revenuedot/commit/${SHA}`);
  // The bundle has no commit of its own here, so there is no separate Dashboard row.
  await expect(panel.locator('[data-build="dashboard"]')).toHaveCount(0);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await panel.getByRole("button", { name: `Copy ${SHA}` }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(SHA);

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.scrollIntoViewIfNeeded();
    await expect(panel.getByRole("link", { name: "View commit" })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `fits 390px in ${scheme}`).toBe(true);
    if (process.env.SHOTS) await panel.screenshot({ path: `${process.env.SHOTS}/build-390-${scheme}.png` });
    await page.setViewportSize({ width: 1440, height: 1000 });
    if (process.env.SHOTS) await panel.screenshot({ path: `${process.env.SHOTS}/build-desktop-${scheme}.png` });
  }
  expect(errors).toEqual([]);
});
