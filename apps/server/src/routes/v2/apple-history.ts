// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: importing an App Store app's subscribers from Apple's notification history (extension).
// Docs: https://revenuedot.app/docs/guides/app-store#import-subscribers-from-apple
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { schema } from "@revenuedot/db";
import type { AppRecord, Deps } from "../../context.js";
import { HistoryImportError, historyImportShape, historyImportsOf, queueAppleHistoryImport } from "../../services/apple-history.js";
import { MAX_ITEMS, TransactionImportError, importAppleTransactions } from "../../services/apple-transactions.js";
import { AuditQueueError, auditFindingShape, auditOf, auditRunShape, queueAppleAudit, workAuditRun } from "../../services/apple-audit.js";
import { withStoreSecrets } from "../../services/store-secrets.js";
import { V2Error, body, listOf, notFound, scope, type V2Context, type V2Router } from "./common.js";

const TransactionsBody = z.object({
  /** Any transaction id of each purchase (a subscription's original or latest one), with the app user id that owns it, when known. */
  transactions: z.array(z.object({
    transaction_id: z.string().trim().regex(/^[0-9]{1,30}$/, "must be an App Store transaction id (digits)"),
    app_user_id: z.string().trim().min(1).max(1500).nullable().optional(),
  })).min(1).max(MAX_ITEMS),
  environment: z.enum(["production", "sandbox"]).default("production"),
});

/**
 * Apple's notification history (prd/apple-history/PRD.md; extension, not part of RevenueCat's API):
 *   POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_history   queue an import of the last 180 days (or return the open one)
 *   GET  /v2/projects/{id}/apps/{app_id}/apple_history_imports          the latest imports with their progress, newest first
 *   POST /v2/projects/{id}/apps/{app_id}/actions/import_apple_transactions  read up to 25 purchases from Apple by transaction id and save them
 *   GET  /v2/projects/{id}/apps/{app_id}/apple_audit                    the daily App Store audit: latest passes and what is still different
 *   POST /v2/projects/{id}/apps/{app_id}/actions/run_apple_audit        start a pass now (or work on the running one)
 * An import replays every App Store Server Notification Apple sent in the window, so every subscriber who bought, renewed
 * or changed in it exists with Apple's state. It runs in the background (a page of 20 notifications at a time) and needs
 * the app's In-App Purchase key; saving that key for the first time queues one. Subscribers older than Apple's 180 days
 * with no notification since are imported by transaction id instead (services/apple-transactions.ts), quietly too.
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

  // The daily App Store audit (services/apple-audit.ts): the latest passes and what the latest one left different.
  r.get(`${A}/apple_audit`, scope("project_configuration:apps:read"), async (c) => {
    const app = await findApp(c);
    const { runs, open } = await auditOf(deps, app.id);
    return c.json({
      object: "apple_audit", app_id: app.id, latest: runs[0] ? auditRunShape(runs[0]) : null,
      runs: runs.map(auditRunShape), open_findings: open.map(auditFindingShape),
    });
  });

  // A pass now (or the one running), worked on for up to 20 seconds in this request; the cron carries on with the rest.
  r.post(`${A}/actions/run_apple_audit`, scope("project_configuration:apps:read_write"), async (c) => {
    const app = await findApp(c);
    // The audit leaves an app alone while its notification history replays (the replay brings every chain up to Apple's state).
    const [replaying] = await db.select({ id: schema.appleHistoryImports.id }).from(schema.appleHistoryImports)
      .where(and(eq(schema.appleHistoryImports.appId, app.id), inArray(schema.appleHistoryImports.status, ["queued", "running"]))).limit(1);
    if (replaying) throw new V2Error(409, "resource_locked_error", "An import of Apple's notification history is running for this app. Run the audit when it is done.", undefined, true);
    try {
      const { run, queued } = await queueAppleAudit(deps, app, deps.now());
      const worked = await workAuditRun(deps, run.id, deps.now(), 20_000);
      return c.json({ ...auditRunShape(worked ?? run), queued }, queued ? 202 : 200);
    } catch (e) {
      if (e instanceof AuditQueueError) {
        throw new V2Error(e.kind === "credentials" ? 422 : 400, e.kind === "credentials" ? "unprocessable_entity_error" : "parameter_error", e.message, e.kind === "credentials" ? "app_store.subscription_private_key" : "app_id");
      }
      throw e;
    }
  });

  r.post(`${A}/actions/import_apple_transactions`, scope("project_configuration:apps:read_write"), async (c) => {
    const app = await findApp(c);
    const b = await body(c, TransactionsBody);
    try {
      const items = await importAppleTransactions(deps, await withStoreSecrets(deps, app) as AppRecord, b.transactions, { environment: b.environment });
      const counts = { created: 0, updated: 0, unchanged: 0, not_found: 0, failed: 0 };
      for (const it of items) counts[it.status]++;
      return c.json({ object: "apple_transaction_import", app_id: app.id, environment: b.environment, counts, items });
    } catch (e) {
      if (e instanceof TransactionImportError) {
        if (e.kind === "busy") throw new V2Error(409, "resource_locked_error", e.message, undefined, true);
        throw new V2Error(e.kind === "credentials" ? 422 : 400, e.kind === "credentials" ? "unprocessable_entity_error" : "parameter_error", e.message, e.kind === "credentials" ? "app_store.subscription_private_key" : "app_id");
      }
      throw e;
    }
  });
}
