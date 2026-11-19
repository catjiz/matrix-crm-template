/**
 * Matrix CRM: Gmail push (issue #147). Replaces the 15 minute gmailSync schedule.
 *   setupWatch   users.watch on INBOX and SENT, topic gmail-push; stores historyId and watchExpiration (renewed daily)
 *   runPush      one Pub/Sub message { emailAddress, historyId }: users.history.list from the stored historyId, fetch only the
 *                new messages, last touch and quote sent (gmail-sync.js), PO detection, payment and shipment hand-off
 *   runBackfill  admin one-off: the last N days (120), results listed for review
 * Read only: gmail.readonly, GET calls plus users.watch. Mail is never modified, labelled, sent or deleted, and no link in an
 * email is ever opened. Message bodies and PDF text are read in memory and not stored. Never log or return a token.
 */
"use strict";

const GS = require("./gmail-sync");
const PDF = require("./gmail-pdf");

const TOPIC = "gmail-push";
const WATCH_LABELS = ["INBOX", "SENT"];
const CATCHUP_DAYS = 7;
const BACKFILL_DAYS = 120;
const RENEW_WITHIN_MS = 3 * 86400000;
const MAX_IDS = 500;
const MAX_PDFS = 3;
const TEXT_MAX = 30000;
const NO_PO_LABELS = ["SPAM", "TRASH", "DRAFT"];

function topicName(projectId) { return "projects/" + (projectId || "matrix-matrix") + "/topics/" + TOPIC; }

function decodeNotification(event) {
  const msg = event && event.data && event.data.message;
  if (!msg) return null;
  let o = msg.json;
  if (!o && msg.data) { try { o = JSON.parse(Buffer.from(String(msg.data), "base64").toString("utf8")); } catch (e) { return null; } }
  if (!o || !o.emailAddress || !o.historyId) return null;
  return { emailAddress: GS.normEmail(o.emailAddress), historyId: String(o.historyId) };
}

function b64url(s) { return Buffer.from(String(s || "").replace(/-/g, "+").replace(/_/g, "/"), "base64"); }

function stripHtml(h) {
  return String(h).replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li)>/gi, "\n").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/[ \t]+/g, " ");
}

// Plain text of the message and its attachment references. Read in memory only.
function contentOf(raw) {
  let plain = "", html = "";
  const atts = [];
  (function walk(p) {
    if (!p) return;
    const mime = String(p.mimeType || "");
    if (p.filename && p.body && p.body.attachmentId) atts.push({ filename: String(p.filename), mimeType: mime, attachmentId: p.body.attachmentId, size: Number(p.body.size) || 0 });
    else if (!p.filename && p.body && p.body.data) {
      if (mime === "text/plain") plain += b64url(p.body.data).toString("utf8") + "\n";
      else if (mime === "text/html") html += b64url(p.body.data).toString("utf8") + "\n";
    }
    (p.parts || []).forEach(walk);
  })(raw && raw.payload);
  return { text: (plain || stripHtml(html)).slice(0, TEXT_MAX), attachments: atts };
}

async function pdfTexts(client, messageId, atts) {
  const out = new Map();
  const pdfs = atts.filter((a) => /\.pdf$/i.test(a.filename) || /pdf/i.test(a.mimeType)).filter((a) => !a.size || a.size <= PDF.MAX_PDF_BYTES).slice(0, MAX_PDFS);
  for (const a of pdfs) {
    try {
      const r = await client.getAttachment(messageId, a.attachmentId);
      const t = PDF.extractText(b64url(r.data));
      if (t) out.set(a.attachmentId, t);
    } catch (e) { /* one unreadable attachment never stops the run */ }
  }
  return out;
}

// Messages -> CRM. fetched: [{ m (parseMessage), raw }]. Returns { logged, results: [...] } where results lists every PO,
// payment, shipment and status email found, for the log and for the admin backfill review list.
async function processMessages(deps, holder, client, fetched, now) {
  const M = deps.M;
  const parsed = fetched.map((f) => f.m);
  const logged = parsed.length ? await GS.applyParsed(deps, holder, parsed, now) : 0;
  const results = [];
  for (const { m, raw } of fetched.slice().sort((a, b) => a.m.date.localeCompare(b.m.date))) {
    if (m.direction !== "inbound" || m.labelIds.some((l) => NO_PO_LABELS.indexOf(l) !== -1)) continue;
    const content = contentOf(raw);
    const em = Object.assign({}, m, { text: content.text, attachments: content.attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType })) });
    const cls = M.classifyGmailEmail(em, { state: holder.ctx && holder.ctx.state });
    if (!cls.kind) continue;
    try {
      if (cls.kind === "po") {
        const texts = await pdfTexts(client, m.id, content.attachments);
        em.attachments = content.attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType, text: texts.get(a.attachmentId) || "" }));
        const r = await deps.applyPo(em, now);
        results.push({ kind: "po", messageId: m.id, mailbox: m.mailbox, from: m.from.email, subject: m.subject, date: m.date, poNumber: r.poNumber, action: r.action, reasons: r.reasons, poId: r.poId, dealId: r.dealId });
      } else {
        await deps.queueEvent(M.gmailEventOf(em, cls.kind));
        const res = { kind: cls.kind, messageId: m.id, mailbox: m.mailbox, from: m.from.email, subject: m.subject, date: m.date, action: "queued" };
        // Pirate Ship receipts and adjustments become shipping label costs (#178). Marketing mail parses as "other" and is ignored.
        if (cls.kind === "shipment-pirateship" && typeof deps.applyPirateShip === "function") {
          const parsed = M.parsePirateShipEmail({ from: (m.from.name ? m.from.name + " " : "") + "<" + m.from.email + ">", subject: m.subject, text: content.text, date: m.date, messageId: m.id });
          if (parsed.type !== "other") res.labels = await deps.applyPirateShip(em, parsed, now);
        }
        results.push(res);
      }
    } catch (e) {
      results.push({ kind: cls.kind, messageId: m.id, mailbox: m.mailbox, action: "error", error: String(e.message || e).slice(0, 200) });
      throw e;
    }
  }
  return { logged, results };
}

async function fetchMessages(client, mailbox, ids) {
  const out = [];
  let error = null;
  for (const id of [...new Set(ids)]) {
    try {
      const raw = await client.getMessage(id);
      const m = GS.parseMessage(raw, mailbox);
      if (m.labelIds.some((l) => WATCH_LABELS.indexOf(l) !== -1)) out.push({ m, raw });
    } catch (e) {
      if (e.status !== 404) error = "message " + id + ": " + String(e.message || e).slice(0, 200);
    }
  }
  return { fetched: out, error };
}

async function listSince(client, days, now) {
  const ids = [];
  let token = null;
  do {
    const r = await client.listMessages({ q: "after:" + Math.floor((Date.parse(now) - days * 86400000) / 1000), pageToken: token });
    (r.messages || []).forEach((x) => ids.push(x.id));
    token = r.nextPageToken || null;
  } while (token && ids.length < GS.MAX_MESSAGES_PER_RUN);
  return ids.slice(0, GS.MAX_MESSAGES_PER_RUN);
}

async function reage(deps, holder, now) {
  try {
    const src = holder.ctx || (await deps.loadReplyPending());
    const r = GS.ageReplies(src.state, now);
    if (r.changedDealIds.length) await src.commit(r);
  } catch (e) { if (deps.log) deps.log("gmailPush reply re-age failed: " + String(e.message || e).slice(0, 200)); }
}

// One Pub/Sub notification. Never throws for a bad mailbox or a Gmail error: the error is stored on the integration doc and
// historyId stays where it was, so the next push (or the daily renewal) picks the same mail up again. Replays are harmless:
// a stale historyId makes no Gmail call, and every write is keyed by message id or (customer, PO number).
async function runPush(deps, note) {
  const now = deps.now ? deps.now() : new Date().toISOString();
  const out = { handled: false, reason: "", logged: 0, results: [] };
  if (!note) { out.reason = "bad-notification"; return out; }
  const entry = deps.integrations.find((i) => i.doc && i.doc.refreshToken && i.doc.mailbox === note.emailAddress);
  if (!entry) { out.reason = "mailbox-not-linked"; return out; }
  const { key, doc } = entry;
  if (doc.historyId && BigInt(note.historyId) <= BigInt(doc.historyId)) { out.reason = "stale-notification"; return out; }
  const holder = { ctx: null };
  const patch = { lastPushAt: now, lastError: null };
  try {
    const client = deps.makeClient(doc);
    let ids = [];
    let next = doc.historyId || null;
    let catchUp = !doc.historyId;
    if (!catchUp) {
      try {
        let token = null;
        do {
          const r = await client.listHistory({ startHistoryId: doc.historyId, pageToken: token });
          (r.history || []).forEach((h) => (h.messagesAdded || []).forEach((x) => ids.push(x.message.id)));
          if (r.historyId) next = String(r.historyId);
          token = r.nextPageToken || null;
        } while (token && ids.length < MAX_IDS);
      } catch (e) {
        if (e.status !== 404) throw e;
        catchUp = true; // stale historyId: bounded catch-up below
      }
    }
    if (catchUp) {
      const profile = await client.getProfile();
      if (GS.normEmail(profile.emailAddress) !== doc.mailbox) throw new Error("Linked account is not " + doc.mailbox);
      ids = await listSince(client, CATCHUP_DAYS, now);
      next = String(profile.historyId || note.historyId);
    }
    if (BigInt(note.historyId) > BigInt(next || "0")) next = note.historyId;
    const { fetched, error } = await fetchMessages(client, doc.mailbox, ids);
    if (error) throw new Error(error); // do not advance: the same mail is read again next time
    const r = await processMessages(deps, holder, client, fetched, now);
    out.logged = r.logged;
    out.results = r.results;
    patch.historyId = next;
    patch.messagesLogged = (doc.messagesLogged || 0) + r.logged;
    out.handled = true;
  } catch (e) {
    patch.lastError = String(e.message || e).slice(0, 300);
    out.reason = "error";
    if (deps.log) deps.log("gmailPush " + key + " failed: " + patch.lastError);
  }
  await deps.saveIntegration(key, patch);
  if (out.handled) await reage(deps, holder, now);
  return out;
}

// Admin one-off: the last `days` days (default and maximum 120) of one or both mailboxes, idempotent by message id and PO
// number. historyId is left alone. Returns the PO, payment and shipment findings so they can be reviewed.
async function runBackfill(deps, o) {
  const now = deps.now ? deps.now() : new Date().toISOString();
  const days = Math.max(1, Math.min(BACKFILL_DAYS, Number(o && o.days) || BACKFILL_DAYS));
  const out = { days, mailboxes: 0, logged: 0, results: [], errors: [] };
  const holder = { ctx: null };
  for (const { key, doc } of deps.integrations) {
    if (!doc || !doc.refreshToken || !doc.mailbox) continue;
    if (o && o.mailbox && o.mailbox !== doc.mailbox) continue;
    out.mailboxes += 1;
    try {
      const client = deps.makeClient(doc);
      const profile = await client.getProfile();
      if (GS.normEmail(profile.emailAddress) !== doc.mailbox) throw new Error("Linked account is not " + doc.mailbox);
      const { fetched, error } = await fetchMessages(client, doc.mailbox, await listSince(client, days, now));
      if (error) out.errors.push(doc.mailbox + ": " + error);
      const r = await processMessages(deps, holder, client, fetched, now);
      out.logged += r.logged;
      out.results = out.results.concat(r.results);
      await deps.saveIntegration(key, { lastBackfillAt: now, lastBackfillDays: days });
    } catch (e) {
      out.errors.push(doc.mailbox + ": " + String(e.message || e).slice(0, 200));
    }
  }
  return out;
}

// users.watch for one mailbox. Never throws: a failure (topic missing, publisher role not granted) is stored as watchError so the
// link itself still works and the daily job tries again.
async function setupWatch(deps, entry, now) {
  const { key, doc } = entry;
  try {
    const client = deps.makeClient(doc);
    const w = await client.watch({ topicName: topicName(deps.projectId), labelIds: WATCH_LABELS, labelFilterBehavior: "INCLUDE" });
    const patch = { watchExpiration: String(w.expiration || ""), watchExpiresAt: w.expiration ? new Date(Number(w.expiration)).toISOString() : null, watchedAt: now, watchError: null };
    if (!doc.historyId && w.historyId) patch.historyId = String(w.historyId); // push starts here; the admin backfill covers older mail
    await deps.saveIntegration(key, patch);
    return { ok: true, expiration: patch.watchExpiresAt };
  } catch (e) {
    const msg = String(e.message || e).slice(0, 200);
    await deps.saveIntegration(key, { watchError: msg, watchErrorAt: now });
    if (deps.log) deps.log("gmail watch " + key + " failed: " + msg);
    return { ok: false, error: msg };
  }
}

// Daily: renew a watch that has none, or that expires within 3 days. This is renewal, not polling.
async function renewWatches(deps) {
  const now = deps.now ? deps.now() : new Date().toISOString();
  const out = { renewed: 0, failed: 0, ok: 0 };
  for (const entry of deps.integrations) {
    if (!entry.doc || !entry.doc.refreshToken || !entry.doc.mailbox) continue;
    const exp = Number(entry.doc.watchExpiration) || 0;
    if (exp && exp - Date.parse(now) > RENEW_WITHIN_MS && !entry.doc.watchError) { out.ok += 1; continue; }
    const r = await setupWatch(deps, entry, now);
    if (r.ok) out.renewed += 1; else out.failed += 1;
  }
  return out;
}

module.exports = { TOPIC, WATCH_LABELS, CATCHUP_DAYS, BACKFILL_DAYS, topicName, decodeNotification, contentOf, runPush, runBackfill, setupWatch, renewWatches };
