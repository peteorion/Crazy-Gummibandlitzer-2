// Crazy Gummibandflitzer: Freunde & Meine Geräte
// Netlify Function (läuft unter /api) mit Netlify Blobs als Speicher.
// Kinderschutz: Es gibt keine Freitext-Nachrichten. Der Server nimmt nur fest
// vorgegebene Nachrichtenarten an und prüft jedes Feld. Namen werden nie übertragen.
import { getStore } from "@netlify/blobs";
import { createHash, randomInt } from "node:crypto";

export const config = { path: "/api" };

const HOUR = 3600e3, DAY = 24 * HOUR, KEEP = 30 * DAY;
const LIMITS = { all: 3000, req: 15, send: 80, pair: 12, minv: 30 };   // je Gerät und Stunde (ein Online-Rennen fragt alle 2 s nach)
const MAX_FRIENDS = 40, MAX_BOX = 120;
const COLORS = ["ROT", "BLAU", "GRUEN", "GELB", "LILA", "PINK", "ORANGE", "TUERKIS", "SILBER", "GOLD", "BUNT", "MINT"];
const ANIMALS = ["TIGER", "PANDA", "FUCHS", "HASE", "DACHS", "ADLER", "KOALA", "OTTER", "LOEWE", "ZEBRA", "DELFIN", "EULE", "IGEL", "PINGUIN", "WAL", "LUCHS", "BIBER", "KROKO", "LAMA", "RABE"];
const REACTIONS = 8, EMOTES = 6, INV_TIME = 10 * 60e3;
const ROUNDS = [1, 3, 5];

const sha = s => createHash("sha256").update(s).digest("hex");
const ok = o => Response.json(o);
const err = (m, status = 400) => Response.json({ err: m }, { status });
const CODE_RE = /^[A-Z]{2,8}-[A-Z]{2,8}-\d{2}$/, SEQ_RE = /^[-0-9*,]{1,40000}$/, CAR_RE = /^[a-z0-9_]{1,20}$/, LV_RE = /^[1-9]-[1-9]$/;

// Nur diese Inhalte dürfen verschickt werden
function clean(t, d) {
  if (!d || typeof d !== "object") return null;
  if (t === "duel" || t === "res") {
    const { lv, sd, c, d: m, y, z } = d;
    if (typeof lv !== "string" || !LV_RE.test(lv) || !Number.isInteger(sd) || sd < 0 || sd > 5e6) return null;
    if (typeof c !== "string" || !CAR_RE.test(c) || typeof m !== "number" || !(m > 0 && m < 1e5)) return null;
    if (typeof y !== "string" || typeof z !== "string" || !SEQ_RE.test(y) || !SEQ_RE.test(z)) return null;
    return { lv, sd, c, d: Math.round(m * 10) / 10, y, z };
  }
  if (t === "react") return Number.isInteger(d.r) && d.r >= 0 && d.r < REACTIONS ? { r: d.r } : null;
  // Sammelsticker: nur Nummern (0–99) und Puzzle-Teile (-1 = kein Puzzle, 0–3)
  if (t === "sto" || t === "sta" || t === "std" || t === "sgf") {
    const st = (i, p) => Number.isInteger(i) && i >= 0 && i < 100 && Number.isInteger(p) && p >= -1 && p <= 3;
    const o = typeof d.o === "string" && /^[0-9a-z]{6,24}$/.test(d.o) ? d.o : null;
    if (t === "sgf") return st(d.g, d.gp) ? { g: d.g, gp: d.gp } : null;
    if (!o) return null;
    if (t === "std") return { o };
    return st(d.g, d.gp) && st(d.w, d.wp) ? { o, g: d.g, gp: d.gp, w: d.w, wp: d.wp } : null;
  }
  if (t === "save") return typeof d.s === "string" && d.s.length < 900000 && /^TGF1-[A-Za-z0-9+/=]+-[a-z0-9]+$/.test(d.s) ? { s: d.s } : null;
  return null;
}

async function newCode(st, id) {
  for (let i = 0; i < 40; i++) {
    const code = COLORS[randomInt(COLORS.length)] + "-" + ANIMALS[randomInt(ANIMALS.length)] + "-" + String(randomInt(10, 100));
    if (!(await st.get("code/" + code))) { await st.setJSON("code/" + code, { id }); return code; }
  }
  throw new Error("kein Code frei");
}

export default async (req) => {
  if (req.method !== "POST") return err("Bitte POST verwenden.", 405);
  let b; try { b = await req.json(); } catch { return err("Anfrage unlesbar."); }
  if (!b || typeof b !== "object") return err("Anfrage unlesbar.");
  const id = String(b.id || ""), sk = String(b.sk || "");
  if (!/^[a-f0-9]{32}$/.test(id) || !/^[a-f0-9]{64}$/.test(sk)) return err("Gerät unbekannt.", 401);
  const st = getStore({ name: "gummiflitzer", consistency: "strong" });

  // Gerät anmelden oder prüfen
  let me = await st.get("dev/" + id, { type: "json" });
  if (!me) {
    if (b.a !== "reg") return err("Gerät unbekannt.", 401);
    me = { h: sha(sk), code: await newCode(st, id), at: Date.now() };
    await st.setJSON("dev/" + id, me);
  } else if (me.h !== sha(sk)) return err("Gerät unbekannt.", 401);

  // Bremse gegen zu viele Anfragen
  const hk = Math.floor(Date.now() / HOUR), rk = "rl/" + id;
  let rl = await st.get(rk, { type: "json" }); if (!rl || rl.k !== hk) rl = { k: hk };
  const kind = { req: "req", send: "send", pair: "pair", pairnew: "pair", minv: "minv" }[b.a];
  for (const k of ["all", kind]) if (k) { rl[k] = (rl[k] || 0) + 1; if (rl[k] > LIMITS[k]) return err("Zu viele Versuche. Bitte später nochmal probieren.", 429); }
  await st.setJSON(rk, rl);

  const link = async (a, o) => st.get("fr/" + a + "/" + o, { type: "json" });
  const setLink = (a, o, v) => st.setJSON("fr/" + a + "/" + o, v);
  const delLink = (a, o) => st.delete("fr/" + a + "/" + o);
  const links = async () => (await st.list({ prefix: "fr/" + id + "/" })).blobs.length;
  const other = String(b.to || "");
  const needOther = () => /^[a-f0-9]{32}$/.test(other) && other !== id;

  switch (b.a) {
    case "reg":
      return ok({ code: me.code });

    case "sync": {
      const fr = [];
      for (const bl of (await st.list({ prefix: "fr/" + id + "/" })).blobs) {
        const v = await st.get(bl.key, { type: "json" }); if (v) fr.push({ id: bl.key.split("/")[2], code: v.code, st: v.st, at: v.at });
      }
      const msgs = [], now = Date.now();
      for (const bl of (await st.list({ prefix: "box/" + id + "/" })).blobs.slice(0, 60)) {
        const v = await st.get(bl.key, { type: "json" });
        if (!v || now - v.at > KEEP) { await st.delete(bl.key); continue; }
        msgs.push({ k: bl.key.split("/")[2], fr: v.fr, t: v.t, d: v.d, at: v.at });
      }
      const inv = [];
      for (const bl of (await st.list({ prefix: "mi/" + id + "/" })).blobs.slice(0, 20)) {
        const m = await st.get("m/" + bl.key.split("/")[2], { type: "json" });
        if (!m || m.st !== "inv" || m.exp < now || m.b !== id) { await st.delete(bl.key); continue; }
        inv.push({ m: m.id, fr: m.a, lv: m.lv, rounds: m.rounds, exp: m.exp });
      }
      return ok({ code: me.code, fr, msgs, inv });
    }

    case "ack": {
      for (const k of (Array.isArray(b.ks) ? b.ks : []).slice(0, 60)) if (typeof k === "string" && /^[0-9a-z-]{4,40}$/.test(k)) await st.delete("box/" + id + "/" + k);
      return ok({});
    }

    case "req": {      // Freundschaftsanfrage per Freundescode
      const code = String(b.code || "").toUpperCase().trim();
      if (!CODE_RE.test(code)) return err("So sieht kein Freundescode aus. Beispiel: BLAU-TIGER-47");
      const tgt = await st.get("code/" + code, { type: "json" });
      if (!tgt) return err("Diesen Freundescode gibt es nicht. Bitte nochmal genau abschreiben.");
      if (tgt.id === id) return err("Das ist dein eigener Freundescode.");
      if (await links() >= MAX_FRIENDS) return err("Du hast schon sehr viele Freunde und Anfragen.");
      const mine = await link(id, tgt.id), theirs = await link(tgt.id, id);
      if (mine && (mine.st === "ok" || mine.st === "me")) return ok({ st: mine.st, id: tgt.id });
      const now = Date.now();
      if (theirs && theirs.st === "blk") { await setLink(id, tgt.id, { st: "out", code, at: now }); return ok({ st: "out", id: tgt.id }); }
      if (theirs && theirs.st === "out") { await setLink(id, tgt.id, { st: "ok", code, at: now }); await setLink(tgt.id, id, { st: "ok", code: me.code, at: now }); return ok({ st: "ok", id: tgt.id }); }
      await setLink(id, tgt.id, { st: "out", code, at: now });
      if (!theirs) await setLink(tgt.id, id, { st: "in", code: me.code, at: now });
      return ok({ st: "out", id: tgt.id });
    }

    case "acc": {      // Anfrage annehmen
      if (!needOther()) return err("Unbekannt.");
      const mine = await link(id, other), theirs = await link(other, id);
      if (!mine || mine.st !== "in" || !theirs || theirs.st !== "out") return err("Diese Anfrage gibt es nicht mehr.");
      const now = Date.now();
      await setLink(id, other, { st: "ok", code: mine.code, at: now }); await setLink(other, id, { st: "ok", code: me.code, at: now });
      return ok({ st: "ok" });
    }

    case "rm": {       // ablehnen, entfernen oder Gerät entkoppeln
      if (!needOther()) return err("Unbekannt.");
      const theirs = await link(other, id);
      await delLink(id, other); if (theirs && theirs.st !== "blk") await delLink(other, id);
      return ok({});
    }

    case "blk": {      // blockieren: keine Anfragen und Nachrichten mehr
      if (!needOther()) return err("Unbekannt.");
      const mine = await link(id, other), theirs = await link(other, id);
      await setLink(id, other, { st: "blk", code: (mine && mine.code) || "", at: Date.now() });
      if (theirs && theirs.st !== "blk") await delLink(other, id);
      return ok({});
    }

    case "send": {
      if (!needOther()) return err("Unbekannt.");
      const t = String(b.t || ""), d = clean(t, b.d);
      if (!d) return err("Diese Nachricht ist nicht erlaubt.");
      const mine = await link(id, other), theirs = await link(other, id), need = t === "save" ? "me" : "ok";
      if (!mine || !theirs || mine.st !== need || theirs.st !== need) return err(need === "me" ? "Dieses Gerät ist nicht gekoppelt." : "Ihr seid (noch) keine Freunde.");
      const box = await st.list({ prefix: "box/" + other + "/" });
      if (box.blobs.length >= MAX_BOX) return err("Der Briefkasten ist gerade voll.");
      const k = Date.now().toString(36) + "-" + randomInt(1e9).toString(36);
      await st.setJSON("box/" + other + "/" + k, { fr: id, t, d, at: Date.now() });
      return ok({ k });
    }

    // Sammelsticker: eigene Liste speichern (nur Zahlen) und die Listen der Freunde abholen
    case "scs": {
      const c = b.c;
      if (!Array.isArray(c) || c.length !== 100 || !c.every(v => Number.isInteger(v) && v >= 0 && v <= 255)) return err("Liste ungültig.");
      await st.setJSON("sc/" + id, { c, at: Date.now() });
      return ok({});
    }
    case "scg": {
      const out = [];
      for (const bl of (await st.list({ prefix: "fr/" + id + "/" })).blobs.slice(0, MAX_FRIENDS)) {
        const fid = bl.key.split("/")[2], v = await st.get(bl.key, { type: "json" });
        if (!v || v.st !== "ok") continue;
        const theirs = await link(fid, id); if (!theirs || theirs.st !== "ok") continue;
        const l = await st.get("sc/" + fid, { type: "json" }); if (l && Array.isArray(l.c)) out.push({ id: fid, c: l.c, at: l.at });
      }
      return ok({ l: out });
    }

    case "pairnew": {  // Kopplungszahl für die eigenen Geräte, 10 Minuten gültig
      let n = "";
      for (let i = 0; i < 30 && !n; i++) { const c = String(randomInt(100000, 1000000)), v = await st.get("pair/" + c, { type: "json" }); if (!v || v.exp < Date.now()) n = c; }
      if (!n) return err("Bitte gleich nochmal probieren.");
      await st.setJSON("pair/" + n, { id, code: me.code, exp: Date.now() + 10 * 60e3 });
      return ok({ n });
    }

    case "pair": {
      const n = String(b.n || "");
      if (!/^\d{6}$/.test(n)) return err("Bitte die 6-stellige Zahl vom anderen Gerät eingeben.");
      const v = await st.get("pair/" + n, { type: "json" });
      if (!v || v.exp < Date.now()) return err("Diese Zahl stimmt nicht oder ist abgelaufen.");
      if (v.id === id) return err("Die Zahl bitte auf dem anderen Gerät eingeben.");
      if (await links() >= MAX_FRIENDS) return err("Es sind schon zu viele Geräte und Freunde verbunden.");
      const now = Date.now();
      await setLink(id, v.id, { st: "me", code: v.code, at: now }); await setLink(v.id, id, { st: "me", code: me.code, at: now });
      await st.delete("pair/" + n);
      return ok({ st: "me", id: v.id, code: v.code });
    }

    // ---------- Online-Rennen: zwei Freunde, gleiche Strecken, beide schießen gleichzeitig ----------
    case "minv": {     // einladen
      if (!needOther()) return err("Unbekannt.");
      const mine = await link(id, other), theirs = await link(other, id);
      if (!mine || !theirs || mine.st !== "ok" || theirs.st !== "ok") return err("Ihr seid (noch) keine Freunde.");
      const lv = String(b.lv || ""), rounds = +b.rounds, c = String(b.c || "");
      if (!LV_RE.test(lv) || !ROUNDS.includes(rounds) || !CAR_RE.test(c)) return err("Diese Einladung geht nicht.");
      const now = Date.now(), mid = now.toString(36) + randomInt(1e9).toString(36);
      await st.setJSON("m/" + mid, { id: mid, a: id, b: other, lv, sd: randomInt(1, 1000000), rounds, st: "inv", at: now, exp: now + INV_TIME, ca: c });
      await st.setJSON("mi/" + other + "/" + mid, { at: now });
      return ok({ m: mid });
    }
    case "macc": case "mdec": case "mget": case "mshot": case "mem": case "mquit": {
      const mid = String(b.m || ""); if (!/^[0-9a-z]{6,24}$/.test(mid)) return err("Rennen nicht gefunden.");
      const m = await st.get("m/" + mid, { type: "json" });
      if (!m || (m.a !== id && m.b !== id) || Date.now() - m.at > DAY) return err("Rennen nicht gefunden.");
      const side = m.a === id ? "a" : "b", os = side === "a" ? "b" : "a", now = Date.now();
      const shotsKey = s2 => "ms/" + mid + "/" + s2;
      if (m.st === "inv" && m.exp < now) { m.st = "exp"; await st.setJSON("m/" + mid, m); }
      if (b.a === "macc") {
        const c = String(b.c || "");
        if (side !== "b" || m.st !== "inv") return err(m.st === "exp" ? "Diese Einladung ist abgelaufen." : "Diese Einladung gibt es nicht mehr.");
        if (!CAR_RE.test(c)) return err("Unbekannt.");
        m.st = "run"; m.at = now; m.cb = c; await st.setJSON("m/" + mid, m); await st.delete("mi/" + id + "/" + mid);
        return ok({ st: m.st, meta: { id: mid, a: m.a, b: m.b, lv: m.lv, sd: m.sd, rounds: m.rounds, ca: m.ca, cb: m.cb }, side });
      }
      if (b.a === "mdec") { if (side === "b" && m.st === "inv") { m.st = "no"; await st.setJSON("m/" + mid, m); } await st.delete("mi/" + m.b + "/" + mid); return ok({}); }
      if (b.a === "mquit") {
        if (m.st === "inv" || m.st === "run") { m.st = b.done ? "done" : "end"; m.q = side; await st.setJSON("m/" + mid, m); }
        await st.delete("mi/" + m.b + "/" + mid); return ok({});
      }
      if (b.a === "mshot") {
        if (m.st !== "run" && m.st !== "end") return err("Das Rennen läuft nicht.");
        const mine = (await st.get(shotsKey(side), { type: "json" })) || { s: [] }, r = b.r, d = b.d, y = String(b.y || ""), z = String(b.z || "");
        if (!Number.isInteger(r) || r !== mine.s.length || r >= m.rounds) return ok({ n: mine.s.length });
        if (typeof d !== "number" || !(d >= 0 && d < 1e5) || (y && !SEQ_RE.test(y)) || (z && !SEQ_RE.test(z))) return err("Dieser Schuss ist ungültig.");
        mine.s.push({ d: Math.round(d * 10) / 10, y, z }); await st.setJSON(shotsKey(side), mine);
        return ok({ n: mine.s.length });
      }
      if (b.a === "mem") {
        if (!Number.isInteger(b.e) || b.e < 0 || b.e >= EMOTES) return err("Diese Nachricht ist nicht erlaubt.");
        await st.setJSON("me/" + mid + "/" + side, { e: b.e, t: now }); return ok({});
      }
      // mget: Stand abholen und melden, dass man noch da ist
      await st.setJSON("mo/" + mid + "/" + side, { t: now });
      const have = Math.max(0, Math.min(10, Number.isInteger(b.have) ? b.have : 0));
      const opp = (await st.get(shotsKey(os), { type: "json" })) || { s: [] }, seen = await st.get("mo/" + mid + "/" + os, { type: "json" }), em = await st.get("me/" + mid + "/" + os, { type: "json" });
      return ok({ st: m.st, q: m.q || null, side, meta: { id: mid, a: m.a, b: m.b, lv: m.lv, sd: m.sd, rounds: m.rounds, ca: m.ca, cb: m.cb || null }, os: opp.s.slice(have), on: opp.s.length, oseen: seen ? seen.t : 0, oem: em || null, now });
    }
  }
  return err("Unbekannte Aktion.");
};
