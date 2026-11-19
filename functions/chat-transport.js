/**
 * ChatTransport (issue #138). How an outbound chat message reaches the bot behind a room.
 *
 * Interface (the same shape #98 builds on; #98 is not merged, so this file is the seam):
 *   transport.name                      string
 *   transport.send(msg) -> Promise<{ ok: boolean, externalId?: string, error?: string }>
 *   msg = { roomId, botId, grokBotId, messageId, text, context, by }
 *
 * Replies do not come back through send. They arrive either through the Slack bridge (#98) or through
 * the chatPost op on the write API. Nothing here holds a key or a token.
 *
 * Until #98 wires Slack, the default transport is "unwired": it accepts the message, delivers nothing,
 * and reports status "queued" so the panel can say so.
 */
"use strict";

const unwired = {
  name: "unwired",
  async send() {
    return { ok: true, queued: true };
  },
};

// For tests and local runs: records every send, optionally answers through a callback.
function makeFakeTransport(opts) {
  const o = opts || {};
  const sent = [];
  return {
    name: "fake",
    sent,
    async send(msg) {
      if (o.fail) return { ok: false, error: o.fail };
      sent.push(msg);
      if (typeof o.onSend === "function") await o.onSend(msg);
      return { ok: true, externalId: "fake-" + sent.length };
    },
  };
}

let current = unwired;
function getTransport() {
  return current;
}
// #98 calls this to put the Slack bridge (or a webhook) in place. Tests call it with the fake.
function setTransport(t) {
  if (!t || typeof t.send !== "function") throw new Error("A transport needs a send() function");
  current = t;
}
function resetTransport() {
  current = unwired;
}

module.exports = { getTransport, setTransport, resetTransport, makeFakeTransport, unwired };
