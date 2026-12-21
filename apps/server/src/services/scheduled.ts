import type { Deps } from "../context.js";
import { runBenchmarkJob } from "./benchmarks.js";
import { runInsightsDigest } from "./insights/digest.js";
import { runRollupJob } from "./charts/rollups.js";
import { processAppleHistoryImports, reconcileAppleSubscriptions } from "./apple-history.js";
import { runAppleAudit } from "./apple-audit.js";

/**
 * Scheduled work that needs the app's own dependencies (the model, the in-process API), run after the tick:
 * the nightly benchmark job (Cloud), the weekly AI growth insights digest, App Store history imports, the App Store
 * reconcile (services/apple-history.ts), the daily App Store audit (services/apple-audit.ts), and the chart rollups. Each
 * is fenced off and within its own budget: an error is logged and never stops the others. The Worker runs this from its
 * cron only; the Node server from its interval.
 */
export async function runScheduledJobs(deps: Deps, now: Date) {
  const out: {
    benchmarks?: Awaited<ReturnType<typeof runBenchmarkJob>>; insights?: Awaited<ReturnType<typeof runInsightsDigest>>; rollups?: Awaited<ReturnType<typeof runRollupJob>>;
    appleHistory?: Awaited<ReturnType<typeof processAppleHistoryImports>>; appleReconcile?: Awaited<ReturnType<typeof reconcileAppleSubscriptions>>;
    appleAudit?: Awaited<ReturnType<typeof runAppleAudit>>;
  } = {};
  if (deps.benchmarks) {
    try { out.benchmarks = await runBenchmarkJob(deps, now, deps.benchmarkOptions); } catch (e) { console.error("scheduled: benchmarks failed", e); }
  }
  if (deps.insightsDigest && deps.assistant) {
    try { out.insights = await runInsightsDigest(deps, now); } catch (e) { console.error("scheduled: insights digest failed", e); }
  }
  if (deps.appleHistory !== false) {
    try { out.appleHistory = await processAppleHistoryImports(deps, now, { budgetMs: deps.appleHistoryBudgetMs ?? 40_000 }); } catch (e) { console.error("scheduled: apple history imports failed", e); }
    try { out.appleReconcile = await reconcileAppleSubscriptions(deps, now); } catch (e) { console.error("scheduled: apple reconcile failed", e); }
  }
  if (deps.appleAudit !== false) {
    try { out.appleAudit = await runAppleAudit(deps, deps.now(), { budgetMs: deps.appleAuditBudgetMs ?? 25_000 }); } catch (e) { console.error("scheduled: apple audit failed", e); }
  }
  // Daily chart rollups (services/charts/rollups.ts) last, within their budget: a long history continues on the next run.
  if (deps.chartRollups !== false) {
    try { out.rollups = await runRollupJob(deps, now, { budgetMs: deps.chartRollupBudgetMs }); } catch (e) { console.error("scheduled: chart rollups failed", e); }
  }
  return out;
}
