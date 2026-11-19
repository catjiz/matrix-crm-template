/**
 * SalesBot chat (issue #138): chatSend (browser, admin) and the chatPost op (bot key or grant).
 * Messages: chatRooms/{roomId}/messages. Room docs: chatRooms/{roomId}. Outside workspace/main.
 * The only workspace/main write is one timeline line per conversation day on the deal (type "chat").
 * Pure rules live in migrate-v12.js (context builder, room scoping); this file does the I/O.
 * deps: { db, M, readWorkspace, planWorkspaceWrite, writeWorkspace, getTransport, nowIso }
 */
"use strict";

const WORKSPACE_PATH = "workspace/main";
const MAX_POSTS = 10;

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function newMessageId() {
  return "m_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
}

module.exports = function createChat(deps) {
  const { db, M, readWorkspace, planWorkspaceWrite, writeWorkspace, getTransport, nowIso } = deps;

  const roomRef = (roomId) => db.collection("chatRooms").doc(roomId);

  function cleanText(v) {
    const t = typeof v === "string" ? v.trim() : "";
    if (!t) throw httpErr(400, "text is required");
    if (t.length > M.CHAT_TEXT_MAX) throw httpErr(400, "text is over " + M.CHAT_TEXT_MAX + " characters");
    return t;
  }

  // Threads linked to the deal (the Gmail issue's emailThreads index). Best effort: no threads is fine.
  async function threadsFor(dealId) {
    try {
      const qs = await db.doc(WORKSPACE_PATH).collection("emailThreads").where("dealIds", "array-contains", String(dealId)).limit(10).get();
      return qs.docs.map((d) => d.data() || {});
    } catch (e) {
      console.error("chat threads", e && e.message ? e.message : e);
      return [];
    }
  }

  // Adds the day's pointer to the deal inside the transaction. Returns true when the workspace was written.
  function pointerWrite(tx, workspaceRef, ws, deal, at, by, isAdmin) {
    const entry = M.addChatTimelinePointer(deal, at, by);
    if (!entry) return false;
    const plan = planWorkspaceWrite(ws, ws.state, { bulk: false, isAdmin: !!isAdmin });
    writeWorkspace(tx, workspaceRef, plan, ws.state, { updatedAt: at, updatedBy: by });
    return true;
  }

  // chatSend: auth = authorizeCaller result. Admins only (Owner reads and writes chatRooms).
  async function send(auth, body) {
    if (!auth || !auth.isAdmin || auth.isBotKey) throw httpErr(403, "Chat is for admins");
    const info = M.chatRoomInfo(body && body.roomId);
    if (!info) throw httpErr(400, "roomId must be deal:{dealId} or sales-funnel");
    const text = cleanText(body.text);
    const clientId = typeof body.clientId === "string" && body.clientId.length <= 60 ? body.clientId : null;
    const bot = M.CHAT_BOTS[info.botId];
    const at = nowIso();
    const messageId = newMessageId();
    const workspaceRef = db.doc(WORKSPACE_PATH);
    const threads = info.kind === "deal" ? await threadsFor(info.dealId) : [];

    const context = await db.runTransaction(async (tx) => {
      const ws = await readWorkspace(tx, workspaceRef);
      const state = ws.state;
      let ctx;
      let deal = null;
      if (info.kind === "deal") {
        deal = (state.deals || []).find((d) => d && d.id === info.dealId);
        if (!deal) throw httpErr(404, "Deal not found: " + info.dealId);
        ctx = M.buildDealChatContext(state, deal, { now: at, threads });
      } else {
        ctx = M.buildFunnelChatContext(state, {});
      }
      if (deal) pointerWrite(tx, workspaceRef, ws, deal, at, auth.email, true);
      const mref = roomRef(info.roomId).collection("messages").doc(messageId);
      tx.set(roomRef(info.roomId), { id: info.roomId, kind: info.kind, dealId: info.dealId || null, botId: info.botId, lastMessageAt: at, updatedAt: at }, { merge: true });
      tx.set(mref, { id: messageId, clientId, role: "user", by: auth.email, text, at, status: "sending", contextBytes: ctx.bytes });
      return ctx;
    });

    let status = "sent";
    let error = null;
    try {
      const r = await getTransport().send({ roomId: info.roomId, botId: info.botId, grokBotId: bot.grokBotId, messageId, text, context: context.text, by: auth.email });
      if (!r || r.ok !== true) { status = "failed"; error = (r && r.error) || "Transport refused the message"; } else if (r.queued) status = "queued";
    } catch (e) {
      status = "failed";
      error = e && e.message ? e.message : "Transport error";
    }
    await roomRef(info.roomId).collection("messages").doc(messageId).set(Object.assign({ status }, error ? { error: String(error).slice(0, 200) } : {}), { merge: true });
    return { ok: true, roomId: info.roomId, messageId, status, contextBytes: context.bytes, ...(error ? { error } : {}) };
  }

  // chatPost op: posts = body.chatPosts, auth = bot key or grant (never an admin ID token: admins use chatSend).
  // Each post: { roomId, text }. All checks run before anything is written.
  async function post(auth, posts) {
    if (!Array.isArray(posts) || !posts.length) throw httpErr(400, "chatPosts must be a non-empty list");
    if (posts.length > MAX_POSTS) throw httpErr(400, "At most " + MAX_POSTS + " chat posts per call");
    if (!auth || !auth.grant || auth.isAdmin) throw httpErr(403, "chatPost is for a bot key or an approved bot grant");
    const items = posts.map((p) => {
      const info = M.chatRoomInfo(p && p.roomId);
      if (!info) throw httpErr(403, "Bots can post only to deal:* and sales-funnel rooms");
      return { info, text: cleanText(p.text) };
    });
    const workspaceRef = db.doc(WORKSPACE_PATH);
    return db.runTransaction(async (tx) => {
      const ws = await readWorkspace(tx, workspaceRef);
      if (ws.state && ws.state.settings && ws.state.settings.botWritesFrozen) throw httpErr(423, "Bot writes are frozen (kill switch)");
      const rooms = {};
      for (const it of items) {
        if (rooms[it.info.roomId] !== undefined) continue;
        const snap = await tx.get(roomRef(it.info.roomId));
        rooms[it.info.roomId] = snap.exists ? snap.data() || {} : null;
      }
      for (const it of items) {
        const ok = M.chatPostAllowed(auth, it.info.roomId, rooms[it.info.roomId]);
        if (!ok.ok) throw httpErr(ok.status, ok.error);
        if (it.info.kind === "deal" && !(ws.state.deals || []).some((d) => d && d.id === it.info.dealId)) throw httpErr(404, "Deal not found: " + it.info.dealId);
      }
      const at = nowIso();
      const posted = [];
      let changed = false;
      items.forEach((it, i) => {
        const messageId = newMessageId() + i;
        const roomId = it.info.roomId;
        if (it.info.kind === "deal") {
          const deal = ws.state.deals.find((d) => d && d.id === it.info.dealId);
          if (M.addChatTimelinePointer(deal, at, auth.email)) changed = true;
        }
        tx.set(roomRef(roomId), { id: roomId, kind: it.info.kind, dealId: it.info.dealId || null, botId: it.info.botId, lastMessageAt: at, lastBotMessageAt: at, updatedAt: at }, { merge: true });
        tx.set(roomRef(roomId).collection("messages").doc(messageId), { id: messageId, role: "bot", botId: it.info.botId, by: auth.email, text: it.text, at, status: "sent" });
        posted.push({ roomId, messageId });
      });
      if (changed) writeWorkspace(tx, workspaceRef, planWorkspaceWrite(ws, ws.state, { bulk: false, isAdmin: false }), ws.state, { updatedAt: at, updatedBy: auth.email });
      return { ok: true, posted };
    });
  }

  return { send, post };
};
