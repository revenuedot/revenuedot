// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: importing an App Store app's subscribers from Apple's notification history (extension).
// Docs: https://revenuedot.app/docs/guides/app-store#import-subscribers-from-apple
import { and, eq } from "drizzle-orm";
import { schema } from "@revenuedot/db";
import type { Deps } from "../../context.js";
import { HistoryImportError, historyImportShape, historyImportsOf, queueAppleHistoryImport } from "../../services/apple-history.js";
import { V2Error, listOf, notFound, scope, type V2Context, type V2Router } from "./common.js";

/**
 * Apple's notification history (prd/apple-history/PRD.md; extension, not part of RevenueCat's API):
 *   POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_history   queue an import of the last 180 days (or return the open one)
 *   GET  /v2/projects/{id}/apps/{app_id}/apple_history_imports          the latest imports with their progress, newest first
 * An import replays every App Store Server Notification Apple sent in the window, so every subscriber who bought, renewed
 * or changed in it exists with Apple's state. It runs in the background (a page of 20 notifications at a time) and needs
 * the app's In-App Purchase key; saving that key for the first time queues one.
 */
export function appleHistoryRoutes(r: V2Router, deps: Deps) {
  const { db } = deps;
  const A = "/v2/projects/:project_id/apps/:app_id";
  const findApp = async (c: V2Context) => {
    const [app] = await db.select().from(schema.apps).where(and(eq(schema.apps.projectId, c.get("projectId")), eq(schema.apps.id, c.req.param("app_id")!))).limit(1);
    if (!app) throw notFound("App");
    return app;
  };

  r.post(`${A}/actions/import_apple_history`, scope("project_configuration:apps:read_write"), async (c) => {
    const app = await findApp(c);
    try {
      const { run, queued } = await queueAppleHistoryImport(deps, app, c.get("principal").kind === "user" ? "dashboard" : "api");
      return c.json({ ...historyImportShape(run), queued }, queued ? 202 : 200);
    } catch (e) {
      if (e instanceof HistoryImportError) {
        if (e.kind === "busy") throw new V2Error(409, "resource_locked_error", e.message, undefined, true);
        throw new V2Error(e.kind === "credentials" ? 422 : 400, e.kind === "credentials" ? "unprocessable_entity_error" : "parameter_error", e.message, e.kind === "credentials" ? "app_store.subscription_private_key" : "app_id");
      }
      throw e;
    }
  });

  r.get(`${A}/apple_history_imports`, scope("project_configuration:apps:read"), async (c) => {
    const app = await findApp(c);
    return c.json(listOf(c, (await historyImportsOf(db, app.id)).map(historyImportShape), null));
  });
}
