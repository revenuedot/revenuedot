// RevenueDot: open-source, self-hostable alternative to RevenueCat. Same SDK API, free.
// This file: `npx revenuedot import apple`: import App Store subscribers from Apple's notification history.
// Docs: https://revenuedot.app/docs/guides/app-store#import-subscribers-from-apple
import type { RevenueDotClient } from "./revenuedot.js";

export interface AppleHistoryRun {
  id: string; app_id: string; status: "queued" | "running" | "done" | "failed"; progress: number; through: number | null;
  notifications: number; created: number; known: number; skipped: number; failed: number; last_error: string | null; queued?: boolean;
}

const day = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : "-");
const line = (name: string, r: AppleHistoryRun) =>
  `${name}: ${r.status}, ${Math.round(r.progress * 100)}% (through ${day(r.through)}), ${r.notifications} notifications read, ${r.created} purchases added${r.failed ? `, ${r.failed} could not be applied` : ""}${r.last_error && r.status !== "done" ? ` (${r.last_error})` : ""}`;

/**
 * Starts an import of the last 180 days of App Store Server Notifications for each App Store app of the key's project
 * (or `--app`), or reports the one already running. With `wait`, prints progress until every import is done.
 * Returns the exit code: 0 done or started, 1 an import failed or an app cannot import (no In-App Purchase key).
 */
export async function appleHistoryCommand(rd: RevenueDotClient, o: { app?: string; wait?: boolean; json?: boolean; pollMs?: number; sleep?: (ms: number) => Promise<void> },
  io: { out: (s: string) => void; err: (s: string) => void }): Promise<number> {
  const project = await rd.project();
  const apps = (await rd.apps()).filter((a) => (a.type === "app_store" || a.type === "mac_app_store") && (!o.app || a.id === o.app));
  if (!apps.length) { io.err(o.app ? `${o.app} is not an App Store app of project ${project.id}.` : `Project ${project.id} has no App Store app.`); return 1; }
  const runs = new Map<string, AppleHistoryRun>();
  let code = 0;
  for (const a of apps) {
    try {
      const r = await rd.post<AppleHistoryRun>(`/apps/${encodeURIComponent(a.id)}/actions/import_apple_history`, {});
      runs.set(a.id, r);
      if (!o.json) io.out(`${a.name ?? a.id}: ${r.queued ? "import started" : `an import is already ${r.status}`}`);
    } catch (e) {
      io.err(`${a.name ?? a.id}: ${e instanceof Error ? e.message : e}`);
      code = 1;
    }
  }
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const open = () => [...runs.values()].some((r) => r.status === "queued" || r.status === "running");
  while (o.wait && open()) {
    await sleep(o.pollMs ?? 10_000);
    for (const a of apps) {
      const cur = runs.get(a.id);
      if (!cur || cur.status === "done" || cur.status === "failed") continue;
      const list = await rd.get<{ items: AppleHistoryRun[] }>(`/apps/${encodeURIComponent(a.id)}/apple_history_imports`);
      const r = list.items.find((x) => x.id === cur.id) ?? cur;
      runs.set(a.id, r);
      if (!o.json) io.out(line(a.name ?? a.id, r));
    }
  }
  if (o.json) io.out(JSON.stringify([...runs.values()], null, 2));
  if ([...runs.values()].some((r) => r.status === "failed")) code = 1;
  return code;
}
