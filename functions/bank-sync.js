/**
 * Matrix CRM: Bank invoice sync (issue #146, ERP-1). Thin wiring around the pure rules in migrate-v12.js
 * (planBankSync / applyBankSync). Bank has no invoice webhooks, so there is no receiver and no new schedule:
 * nightlyReconcile calls this first, the admin bankSyncNow function and the Money screen button call it, and a Gmail
 * push from a bank.com sender can call it. Read only against Bank (two GET calls). Never logs the key.
 */
"use strict";

const BASE = "https://api.bank.com/v1";

// Empty or the placeholder "unset" means no key: skip the fetch cleanly.
function hasKey(key) {
  const k = String(key == null ? "" : key).trim();
  return !!k && k.toLowerCase() !== "unset";
}

// GET only. Returns { invoices, customers } or throws a short error without the key in it.
async function fetchBank(fetchFn, key) {
  const headers = { "x-api-key": String(key).trim(), accept: "application/json" };
  async function get(path) {
    const r = await fetchFn(BASE + path, { method: "GET", headers });
    if (!r.ok) throw new Error("Bank " + path + " answered " + r.status);
    const body = await r.json();
    if (!Array.isArray(body)) throw new Error("Bank " + path + " did not return a list");
    return body;
  }
  const invoices = await get("/billing/invoices");
  let customers = [];
  try { customers = await get("/billing/customers"); } catch (e) { console.warn("bank customers unreadable:", e && e.message); }
  return { invoices, customers };
}

// Fetch with the key. Returns { invoices, customers } or { noKey: true } or { error }.
async function loadBank(fetchFn, key) {
  if (!hasKey(key)) return { noKey: true };
  try { return await fetchBank(fetchFn, key); } catch (e) { return { error: (e && e.message) || "Bank fetch failed" }; }
}

// Apply a sync inside a transaction (the Money button and Gmail push). deps: the same helpers index.js passes to reconcile.
// opts: { apply, invoices, customers, at, by }. Dry run (default) works on a copy and writes nothing.
async function syncWorkspace(deps, opts) {
  const { db, M } = deps;
  const apply = opts.apply === true;
  const at = opts.at || deps.nowIso();
  const ref = db.doc(deps.WORKSPACE_PATH);
  return db.runTransaction(async (tx) => {
    const ws = await deps.readWorkspace(tx, ref);
    const state = ws.state;
    if (!state || !Array.isArray(state.billingEntries) && !Array.isArray(state.deals)) {
      const err = new Error("workspace/main.state missing");
      err.status = 500;
      throw err;
    }
    if (apply && state.settings && state.settings.botWritesFrozen) return { skipped: "Bot writes are frozen (kill switch)" };
    const before = JSON.stringify(state);
    const work = apply ? state : JSON.parse(before);
    const r = M.runBankSync(work, opts.invoices, opts.customers, { at, by: M.BANK_ACTOR || "bank-sync" });
    const out = { dryRun: !apply, bank: r.counts, unmatched: r.plan.unmatched.slice(0, 50) };
    if (!apply || JSON.stringify(state) === before) return out;
    const plan = deps.planWorkspaceWrite(ws, state, { bulk: true, isAdmin: true });
    deps.writeSnapshot(tx, { label: "before-bank-sync", stateUpdatedAt: ws.doc.updatedAt || null, takenAt: at, takenBy: "bank-sync", actedFor: null }, before);
    deps.writeWorkspace(tx, ref, plan, state, { updatedAt: at, updatedBy: "bank-sync" });
    out.wrote = true;
    return out;
  });
}

module.exports = { BASE, hasKey, fetchBank, loadBank, syncWorkspace };
