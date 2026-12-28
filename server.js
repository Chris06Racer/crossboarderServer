// Crossborder-Server: verbindet Spieler über Raumcodes und reicht ihre Nachrichten weiter.
// Braucht nur Node.js ab Version 18, keine weiteren Pakete. Start: node server.js
"use strict";
const http = require("http"), crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const MAX_SPIELER = 4, MAX_RAEUME = 40, MAX_BYTES = 65536, MAX_PRO_SEKUNDE = 250;
const ZEICHEN = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const raeume = new Map(), alle = new Set();

const server = http.createServer((req, res) => {
  if (req.url !== "/") return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Crossborder-Server</title><body style="font:20px sans-serif;padding:2em"><h1>Crossborder-Server läuft</h1><p>Räume: ${raeume.size}, Spieler: ${alle.size}</p>`);
});

// ---- WebSocket: Begrüßung
server.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"];
  if (!key || String(req.headers.upgrade).toLowerCase() !== "websocket") return sock.destroy();
  const antwort = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${antwort}\r\n\r\n`);
  sock.setNoDelay(true), sock.setTimeout(0);
  const c = { sock, raum: null, id: 0, puffer: Buffer.alloc(0), teile: [], art: 0, lebt: Date.now(), zahl: 0, zu: false };
  alle.add(c);
  sock.on("data", (d) => lies(c, d));
  sock.on("close", () => weg(c));
  sock.on("error", () => weg(c));
});

// ---- Pakete lesen und schreiben
function lies(c, d) {
  c.puffer = c.puffer.length ? Buffer.concat([c.puffer, d]) : d;
  while (!c.zu) {
    const b = c.puffer;
    if (b.length < 2) return;
    const fin = b[0] & 128, op = b[0] & 15, maske = b[1] & 128;
    let n = b[1] & 127, o = 2;
    if (n === 126) {
      if (b.length < 4) return;
      n = b.readUInt16BE(2), o = 4;
    } else if (n === 127) {
      if (b.length < 10) return;
      n = Number(b.readBigUInt64BE(2)), o = 10;
    }
    if (!maske || n > MAX_BYTES) return ende(c);
    if (b.length < o + 4 + n) return;
    const m = b.subarray(o, o + 4), p = Buffer.from(b.subarray(o + 4, o + 4 + n));
    for (let i = 0; i < n; i++) p[i] ^= m[i & 3];
    c.puffer = b.subarray(o + 4 + n), c.lebt = Date.now();
    if (op === 8) return ende(c);
    if (op === 9) { schreib(c, 10, p); continue; }
    if (op === 10) continue;
    if (op) c.art = op, c.teile = [];
    c.teile.push(p);
    if (c.teile.reduce((s, x) => s + x.length, 0) > MAX_BYTES) return ende(c);
    if (!fin) continue;
    const ganz = c.teile.length > 1 ? Buffer.concat(c.teile) : c.teile[0];
    c.teile = [];
    if (++c.zahl > MAX_PRO_SEKUNDE) continue;
    c.art === 1 ? text(c, ganz) : daten(c, ganz);
  }
}
function schreib(c, op, p) {
  if (c.zu) return;
  const n = p.length, k = n < 126 ? Buffer.from([128 | op, n]) : n < 65536 ? Buffer.from([128 | op, 126, n >> 8, n & 255]) : null;
  if (!k) return;
  c.sock.write(Buffer.concat([k, p]));
}
const sag = (c, o) => schreib(c, 1, Buffer.from(JSON.stringify(o)));

// ---- Räume
function text(c, p) {
  let m;
  try { m = JSON.parse(p.toString("utf8")); } catch { return; }
  if (!m || typeof m !== "object") return;
  if (!c.raum) {
    if (m.t === "neu") {
      if (raeume.size >= MAX_RAEUME) return sag(c, { t: "fehler", grund: "voll" });
      let code;
      do code = Array.from({ length: 5 }, () => ZEICHEN[crypto.randomInt(ZEICHEN.length)]).join(""); while (raeume.has(code));
      c.raum = { code, zu: false, leute: new Map([[1, c]]) }, c.id = 1, raeume.set(code, c.raum);
      return sag(c, { t: "raum", code, id: 1, leute: [1] });
    }
    if (m.t === "rein") {
      const r = raeume.get(String(m.code || "").toUpperCase().trim());
      if (!r) return sag(c, { t: "fehler", grund: "kein" });
      if (r.zu) return sag(c, { t: "fehler", grund: "laeuft" });
      if (r.leute.size >= MAX_SPIELER) return sag(c, { t: "fehler", grund: "voll" });
      let id = 2;
      while (r.leute.has(id)) id++;
      c.raum = r, c.id = id, r.leute.set(id, c);
      sag(c, { t: "raum", code: r.code, id, leute: [...r.leute.keys()] });
      for (const [k, x] of r.leute) k !== id && sag(x, { t: "da", id });
    }
    return;
  }
  // nur der Gastgeber sperrt den Raum, sobald das Rennen läuft
  if (m.t === "sperre") return void (c.id === 1 && (c.raum.zu = !!m.an));
  if (m.t === "tschuess") return raus(c);
  // alles andere geht an einen (an: 1 bis 4) oder an alle anderen (an: 0)
  const an = m.an | 0;
  m.von = c.id;
  for (const [k, x] of c.raum.leute) k !== c.id && (!an || an === k) && sag(x, m);
}
// Fahrdaten: erstes Byte ist der Empfänger (0 = alle), beim Weitergeben steht dort der Absender
function daten(c, p) {
  if (!c.raum || !p.length) return;
  const an = p[0];
  p[0] = c.id;
  // hängt eine Leitung, werden alte Fahrdaten weggelassen statt aufgestaut
  for (const [k, x] of c.raum.leute) k !== c.id && (!an || an === k) && x.sock.writableLength < 32768 && schreib(x, 2, p);
}
function raus(c) {
  const r = c.raum;
  if (!r) return;
  r.leute.delete(c.id), c.raum = null;
  if (c.id === 1 || !r.leute.size) {
    for (const x of r.leute.values()) x.raum = null, x.id = 0, sag(x, { t: "ende" });
    raeume.delete(r.code);
  } else for (const x of r.leute.values()) sag(x, { t: "weg", id: c.id });
  c.id = 0;
}
function weg(c) {
  alle.delete(c), raus(c), c.zu = true;
}
function ende(c) {
  weg(c), c.sock.destroy();
}

// ---- Aufräumen: stille Verbindungen beenden
setInterval(() => alle.forEach((c) => (c.zahl = 0)), 1000);
setInterval(() => alle.forEach((c) => Date.now() - c.lebt > 50000 ? ende(c) : schreib(c, 9, Buffer.alloc(0))), 20000);

server.listen(PORT, "0.0.0.0", () => console.log("Crossborder-Server läuft auf Port " + PORT));
