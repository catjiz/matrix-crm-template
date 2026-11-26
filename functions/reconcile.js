/**
 * Matrix CRM: nightly reconcile (issue #149, ERP-4). Thin Firestore wiring around the pure rules in
 * migrate-v12.js (runReconcile). A safety net for what the event-driven syncs missed, not a primary sync.
 *
 *   - Runs at 02:00 America/Los_Angeles (before the 02:15 backup).
 *   - Reads workspace/main, the Gmail thread index (emailThreads) and the Gmail watch status. Read only.
 *   - Clear-cut drift is fixed through the ERP-3 event rules (applyEvent, source "reconcile"); the rest becomes a
 *     Drift task on Today. One snapshot (before-reconcile) and one audited write, only when something changed.
 *   - Writes reconcileRuns/<date> (counts for KPIs) and settings.reconcileDigest (the morning line).
 *   - Bank (ERP-1, #146): one read-only invoice fetch, applied before the checks (planBankSync). No key (empty or "unset")
 *     records bank: "no key" and the run goes on. Nothing here ever writes to Bank, sends mail or labels mail.
 *   - dryRun does everything on a copy and writes nothing.
 */
"use strict";

const COLLECTION = "reconcileRuns";
const TZ = "America/Los_Angeles";

// deps: { db, M, WORKSPACE_PATH, readWorkspace, planWorkspaceWrite, writeWorkspace, writeSnapshot, nowIso,
//         loadBank(): Promise<{ invoices, customers } | { noKey } | { error }> (optional),
//         loadThreads(): Promise<thread[]>, loadIntegrations(): Promise<[{ mailbox, ... }]>, renewWatches(): Promise<{ renewed, failed }> }
async function runNightlyReconcile(deps, opts) {
  opts = opts || {};
  const { db, M } = deps;
  const dryRun = !!opts.dryRun;
  const at = opts.at || deps.nowIso();
  const date = opts.date || M.pacificDay(at);
  const workspaceRef = db.doc(deps.WORKSPACE_PATH);

  // Outside the transaction: the Gmail index and watch status (read only).
  let threads = [];
  let integrations = [];
  try { threads = (await deps.loadThreads()) || []; } catch (e) { console.warn("reconcile: thread index unreadable", e && e.message); }
  try { integrations = (await deps.loadIntegrations()) || []; } catch (e) { console.warn("reconcile: integrations unreadable", e && e.message); }

  // Bank invoices (ERP-1, #146): one read-only fetch before the transaction. No key or a failed fetch never fails the run.
  let bankIn = null, bankNote = "not configured";
  if (typeof deps.loadBank === "function") {
    try {
      const m = await deps.loadBank();
      if (m && m.noKey) bankNote = "no key";
      else if (m && m.error) bankNote = "error: " + String(m.error).slice(0, 120);
      else if (m && Array.isArray(m.invoices)) bankIn = m;
    } catch (e) { bankNote = "error: " + String((e && e.message) || e).slice(0, 120); }
  }

  const result = await db.runTransaction(async (tx) => {
    const ws = await deps.readWorkspace(tx, workspaceRef);
    const state = ws.state;
    if (!state || !Array.isArray(state.deals)) {
      const err = new Error("workspace/main.state.deals missing");
      err.status = 500;
      throw err;
    }
    if (state.settings && state.settings.botWritesFrozen) {
      return { skipped: "Bot writes are frozen (kill switch)" };
    }
    const before = JSON.stringify(state);
    const work = dryRun ? JSON.parse(before) : state;
    // Bank first, so the checks below see the fresh Billing. Same transaction, same snapshot, same audited write.
    let bank = bankNote;
    if (bankIn) bank = M.runBankSync(work, bankIn.invoices, bankIn.customers, { at, by: M.BANK_ACTOR }).counts;
    const run = M.runReconcile(work, { at, date, threads, integrations });
    if (dryRun) return { run, bank };
    if (JSON.stringify(state) === before) return { run, bank };
    const plan = deps.planWorkspaceWrite(ws, state, { bulk: true, isAdmin: true });
    deps.writeSnapshot(tx, { label: "before-reconcile", stateUpdatedAt: ws.doc.updatedAt || null, takenAt: at, takenBy: M.RECONCILE_ACTOR, actedFor: null }, before);
    deps.writeWorkspace(tx, workspaceRef, plan, state, { updatedAt: at, updatedBy: M.RECONCILE_ACTOR });
    return { run, bank, wrote: true };
  });
  if (result.skipped) return { ok: true, date, skipped: result.skipped };

  const run = result.run;
  // Renew Gmail watches that run out within 48 hours (renewal only, not polling).
  let watch = { found: run.watches.length, renewed: 0, failed: 0 };
  if (!dryRun && run.watches.length && typeof deps.renewWatches === "function") {
    try {
      const r = await deps.renewWatches();
      watch.renewed = r.renewed || 0;
      watch.failed = r.failed || 0;
    } catch (e) {
      watch.failed = run.watches.length;
      console.error("reconcile: watch renewal error", e && e.message ? e.message : e);
    }
  }
  const autoFixed = run.autoFixed + watch.renewed;
  const needsReview = run.needsReview + watch.failed;
  const summary = {
    date, ranAt: at, dryRun, checked: run.checked, autoFixed, needsReview, byRule: run.byRule, errors: run.errors.slice(0, 20),
    watches: watch, bank: result.bank, closedOrderTasks: run.closedOrderTasks || 0, digest: M.reconcileDigestText(autoFixed, needsReview, run.closedOrderTasks || 0),
  };
  if (!dryRun) await db.collection(COLLECTION).doc(date).set(summary);
  return Object.assign({ ok: true }, summary, { events: run.events });
}

module.exports = { COLLECTION, TZ, runNightlyReconcile };
