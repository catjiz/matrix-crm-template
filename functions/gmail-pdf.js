/**
 * Matrix CRM: small PDF text reader for PO attachments (issue #147). No dependencies, no network.
 * Reads plain and Flate (zlib) compressed content streams and the text operators Tj, TJ, ', ", Td, TD, Tm, T*.
 * Best effort: scanned or unusual PDFs give little or no text, and the PO then goes to Owner as needs-review.
 */
"use strict";

const zlib = require("zlib");

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_CHARS = 60000;

function unescapeString(s) {
  return s.replace(/\\(?:([0-7]{1,3})|([nrtbf])|(\r?\n)|(.))/g, (m, oct, ch, nl, other) => {
    if (oct) return String.fromCharCode(parseInt(oct, 8));
    if (ch) return { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[ch];
    if (nl) return "";
    return other;
  });
}

function hexString(h) {
  const t = h.replace(/\s+/g, "");
  let out = "";
  for (let i = 0; i < t.length; i += 2) out += String.fromCharCode(parseInt((t.slice(i, i + 2) + "0").slice(0, 2), 16));
  return out;
}

function streamsOf(buf) {
  const s = buf.toString("latin1");
  const out = [];
  const re = /<<((?:(?!>>\s*stream)[\s\S])*?)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const start = re.lastIndex;
    const end = s.indexOf("endstream", start);
    if (end < 0) break;
    let data = Buffer.from(s.slice(start, end), "latin1");
    if (/\/FlateDecode/.test(m[1])) {
      try { data = zlib.inflateSync(data); } catch (e) { try { data = zlib.inflateSync(data.subarray(0, Math.max(0, data.length - 1))); } catch (e2) { continue; } }
    } else if (/\/Filter/.test(m[1])) continue; // image or other filter: not text
    out.push(data.toString("latin1"));
    re.lastIndex = end;
  }
  return out;
}

function textOfContent(content) {
  const tok = /\((?:\\[\s\S]|[^\\)])*\)|\[(?:\\[\s\S]|[^\]\\])*\]|<[0-9A-Fa-f\s]+>|-?\d*\.?\d+|[A-Za-z*'"]+/g;
  let out = "";
  let operands = [];
  let lastY = null;
  const nl = () => { if (out && !/\n$/.test(out)) out += "\n"; };
  const sp = () => { if (out && !/[\s]$/.test(out)) out += " "; };
  let m;
  while ((m = tok.exec(content))) {
    const t = m[0];
    const c = t[0];
    if (c === "(") { operands.push({ s: unescapeString(t.slice(1, -1)) }); continue; }
    if (c === "<") { operands.push({ s: hexString(t.slice(1, -1)) }); continue; }
    if (c === "[") {
      const parts = [];
      const inner = /\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]+>|-?\d*\.?\d+/g;
      let p;
      while ((p = inner.exec(t.slice(1, -1)))) {
        if (p[0][0] === "(") parts.push({ s: unescapeString(p[0].slice(1, -1)) });
        else if (p[0][0] === "<") parts.push({ s: hexString(p[0].slice(1, -1)) });
        else parts.push({ k: Number(p[0]) });
      }
      operands.push({ arr: parts });
      continue;
    }
    if (/^-?\d*\.?\d+$/.test(t)) { operands.push({ n: Number(t) }); continue; }
    switch (t) {
      case "Tj": case "'": case '"': {
        if (t !== "Tj") nl();
        const last = operands[operands.length - 1];
        if (last && last.s !== undefined) out += last.s;
        break;
      }
      case "TJ": {
        const last = operands[operands.length - 1];
        ((last && last.arr) || []).forEach((p) => { if (p.s !== undefined) out += p.s; else if (p.k < -200) sp(); });
        break;
      }
      case "Td": case "TD": {
        const ty = operands.length ? (operands[operands.length - 1].n || 0) : 0;
        if (ty !== 0) nl(); else sp();
        break;
      }
      case "Tm": {
        const y = operands.length >= 6 ? operands[operands.length - 1].n : null;
        if (y !== lastY) nl(); else sp();
        lastY = y;
        break;
      }
      case "T*": nl(); break;
      case "ET": nl(); break;
      default: break;
    }
    operands = [];
  }
  return out;
}

// Text of a PDF buffer, or "" when it cannot be read. Never throws.
function extractText(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length > MAX_PDF_BYTES || buf.subarray(0, 5).toString("latin1") !== "%PDF-") return "";
    return streamsOf(buf).map(textOfContent).filter(Boolean).join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim().slice(0, MAX_TEXT_CHARS);
  } catch (e) {
    return "";
  }
}

module.exports = { extractText, MAX_PDF_BYTES };
