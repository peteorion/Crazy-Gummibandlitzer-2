// Crazy Gummibandflitzer: Freunde & Meine Geräte
// Netlify Function (läuft unter /api) mit Netlify Blobs als Speicher.
// Turniere: Gruppenphase, Halbfinale und Finale über mehrere Tage (nur Weiten und Fahrtverläufe).
// Saisons: Spieltage für alle Spieler des Servers, Rangliste mit Punkten, Titel aus einer festen Liste.
// Team-Fahrt: Freunde sammeln gemeinsam Meter für ein Wochenziel (nur Weiten, Teamname aus Bausteinen).
// Kinderschutz: Es gibt keine Freitext-Nachrichten. Der Server nimmt nur fest
// vorgegebene Nachrichtenarten an und prüft jedes Feld. Namen werden nie übertragen.
// Push-Nachrichten: nur mit Zustimmung (Eltern-Prüfung im Spiel). Verschickt wird nur die Art der Nachricht,
// die Texte stehen fest im Spiel. Ablauf für Nachtruhe und neue Turnier-Runden: push-tick.mjs.
// Feedback (fb): Kinder nur Auswahl, Freitext nur nach Eltern-Prüfung. Geht nur an den Entwickler
// (Netlify Blobs und optional GitHub-Issues über GH_TOKEN/GH_REPO), nie an andere Spieler.
import { getStore } from "@netlify/blobs";
import { createCipheriv, createECDH, createHash, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, randomInt, sign } from "node:crypto";

export const config = { path: "/api" };

const HOUR = 3600e3, DAY = 24 * HOUR, KEEP = 30 * DAY;
const LIMITS = { all: 3000, req: 15, send: 80, pair: 12, minv: 30, push: 20 };   // je Gerät und Stunde (ein Online-Rennen fragt alle 2 s nach)
const MAX_FRIENDS = 40, MAX_BOX = 120;
const COLORS = ["ROT", "BLAU", "GRUEN", "GELB", "LILA", "PINK", "ORANGE", "TUERKIS", "SILBER", "GOLD", "BUNT", "MINT"];
const ANIMALS = ["TIGER", "PANDA", "FUCHS", "HASE", "DACHS", "ADLER", "KOALA", "OTTER", "LOEWE", "ZEBRA", "DELFIN", "EULE", "IGEL", "PINGUIN", "WAL", "LUCHS", "BIBER", "KROKO", "LAMA", "RABE"];
const REACTIONS = 8, EMOTES = 6, INV_TIME = 10 * 60e3;
const ROUNDS = [1, 3, 5];
const LP_SEED = 2e6;   // Streckennummern ab hier haben den neuen Looping-Aufbau (wie LP_SEED im Spiel)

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
    return Object.assign({ lv, sd, c, d: Math.round(m * 10) / 10, y, z }, d.h === 1 ? { h: 1 } : {});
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

// ---------- Turniere mit Freunden: Vorrunde in einer Gesamttabelle, (Halbfinale), Finale; jede Runde hat 24 Stunden Zeit ----------
// Gespeichert werden nur Geräte-Nummern, Weiten und Fahrtverläufe (für das Geisterauto). Keine Namen, keine Texte.
const T_NM = [16, 10, 18, 20];   // Anzahl der Namensbausteine im Spiel (Emoji, Art, Eigenschaft, Wer), nur Nummern werden gespeichert
const T_SIZES = [4, 8], T_M = [530, 1650, 2850], T_MAXACT = 6, T_KEEP = 14 * DAY, T_SHOTS = 3;
const T_LVS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12].flatMap(w => [1, 2, 3].map(l => w + "-" + l));
const TID_RE = /^[0-9a-z]{8,24}$/;
const tNow = () => Date.now() + (globalThis.__gfSkew || 0);
const rnd = s => createHash("sha256").update(String(s)).digest().readUInt32BE(0) / 4294967296;
const r1 = v => Math.round(v * 10) / 10;
const tPhases = t => (t.sz === 8 ? ["grp", "semi", "fin"] : ["grp", "fin"]);
const tCur = t => (t.end || !t.start ? -1 : t.ph.length - 1);           // laufende Phase (Index) oder -1
const tTracks = (t, i) => (tPhases(t)[i] === "grp" ? 3 : 1);
const tStr = (t, slot) => 0.82 + rnd(t.id + "/str/" + slot) * 0.3;
function tCpuShot(t, i, slot, k, r, str) { return r1(T_M[t.cls] * (str || tStr(t, slot)) * (0.78 + rnd(t.id + "/" + i + "/" + slot + "/" + k + "/" + r) * 0.37)); }
const tBest = a => Math.max(0, ...(a || []).map(x => x || 0));
// Rangliste einer Tabelle: Punkte je Strecke (bei 8 Spielern 8 bis 1, bei 4 Spielern 4 bis 1; Gleichstand = gleiche Punkte), dann Meter, dann Setzplatz
function tGroupStand(t, slots, res) {
  const rows = slots.map(s => ({ s, pts: 0, sum: 0 }));
  for (let k = 0; k < 3; k++) {
    const bs = rows.map(r => tBest((res[r.s] && res[r.s].s[k]) || []));
    rows.forEach((r, j) => { const better = bs.filter(x => x > bs[j]).length; r.pts += bs[j] > 0 ? slots.length - better : 0; r.sum = r1(r.sum + bs[j]); });
  }
  return rows.sort((a, b) => b.pts - a.pts || b.sum - a.sum || slots.indexOf(a.s) - slots.indexOf(b.s));
}
// Zweikampf: bester Schuss, dann zweitbester, dann Summe, dann Setzplatz (a)
function tDuel(a, b, res) {
  const sa = [...((res[a] && res[a].s[0]) || [])].sort((x, y) => y - x), sb = [...((res[b] && res[b].s[0]) || [])].sort((x, y) => y - x);
  for (let j = 0; j < T_SHOTS; j++) { const x = sa[j] || 0, y = sb[j] || 0; if (x !== y) return x > y ? [a, b] : [b, a]; }
  return [a, b];
}
// Paarungen einer K.-o.-Phase aus den Ergebnissen der vorigen Phasen
function tMatches(t, i, R) {
  const ph = tPhases(t)[i];
  if (ph === "grp") return null;
  if (t.sz === 4) { const g = tGroupStand(t, t.g[0], R[0]).map(r => r.s); return [[g[0], g[1]], [g[2], g[3]]]; }
  let semi;
  if (t.g.length === 1) { const G = tGroupStand(t, t.g[0], R[0]).map(r => r.s); semi = [[G[0], G[3]], [G[1], G[2]]]; }   // Gesamttabelle: 1.–4., 2.–3.
  else { const A = tGroupStand(t, t.g[0], R[0]).map(r => r.s), B = tGroupStand(t, t.g[1], R[0]).map(r => r.s); semi = [[A[0], B[1]], [B[0], A[1]]]; }   // ältere Turniere mit zwei Gruppen
  if (ph === "semi") return semi;
  const w = semi.map(m => tDuel(m[0], m[1], R[1]));
  return [[w[0][0], w[1][0]], [w[0][1], w[1][1]]];
}
function tNeed(t, i, R) {      // wer muss in Phase i fahren
  if (tPhases(t)[i] === "grp") return t.hu.slice();
  return tMatches(t, i, R).flat().filter(s => t.hu.includes(s));
}
const tDone = (t, i, r) => !!r && r.s.length === tTracks(t, i) && r.s.every(a => a.length >= T_SHOTS) && !r.p;
// Ergebnisse einer Phase laden; Computer-Spieler und (nach Rundenende) Ersatzfahrer ergänzen
async function tLoadRes(st, t, i, closed) {
  const out = {}, n = tTracks(t, i);
  for (let s = 0; s < t.sz; s++) {
    if (t.hu.includes(s)) {
      const v = (await st.get("tr/" + t.id + "/" + i + "/" + s, { type: "json" })) || { s: [] };
      const r = { s: v.s.map(a => a.slice()), p: v.p || null, e: [], c: v.c };
      if (closed) for (let k = 0; k < n; k++) {
        const a = r.s[k] || (r.s[k] = []);
        if (!a.length) { for (let j = 0; j < T_SHOTS; j++) a.push(tCpuShot(t, i, s, k, j, 0.85)); r.e[k] = 1; }
        else while (a.length < T_SHOTS) a.push(0);
        r.p = null;
      }
      out[s] = r;
    } else out[s] = { s: Array.from({ length: n }, (_, k) => Array.from({ length: T_SHOTS }, (_, j) => tCpuShot(t, i, s, k, j))), cpu: 1 };
  }
  return out;
}
function tStartNow(t, acc, now) {
  t.hu = [0, ...t.sl.map((d, s) => (s > 0 && d && acc[s] === 1 ? s : -1)).filter(s => s > 0)];
  const order = Array.from({ length: t.sz }, (_, s) => s).sort((a, b) => rnd(t.id + "/g/" + a) - rnd(t.id + "/g/" + b));
  t.g = [order];   // eine Gesamttabelle für alle
  const cpus = Array.from({ length: t.sz }, (_, s) => s).filter(s => !t.hu.includes(s)), sh = Math.floor(rnd(t.id + "/cn") * 7);
  t.cn = {}; cpus.forEach((s, j) => { t.cn[s] = (j + sh) % 7; });
  t.start = now; t.ph = [now];
}
// Stand fortschreiben: Start nach 24 h oder wenn alle geantwortet haben, Phasen enden nach 24 h oder wenn alle gefahren sind
async function tAdvance(st, t, by) {      // by = Gerät, das gerade zuschaut (bekommt keine Push-Nachricht)
  const now = tNow(); let changed = false;
  if (t.del) return { t, R: [] };
  if (!t.start) {
    const acc = {}; let open = 0;
    for (let s = 1; s < t.sz; s++) if (t.sl[s]) { const a = await st.get("ta/" + t.id + "/" + s, { type: "json" }); acc[s] = a ? a.v : null; if (!a) open++; }
    t.acc = acc;
    if (open === 0 || now > t.at + DAY) { tStartNow(t, acc, now); changed = true; } else return { t, R: [] };
  }
  const R = [];
  for (let i = 0; i < t.ph.length; i++) {
    const closed = i < t.ph.length - 1 || !!t.end;
    if (!closed) {
      const raw = await tLoadRes(st, t, i, false), need = tNeed(t, i, R);
      if (need.every(s => tDone(t, i, raw[s])) || now > t.ph[i] + DAY) {
        if (i + 1 < tPhases(t).length) t.ph.push(now); else t.end = now;
        changed = true; R.push(await tLoadRes(st, t, i, true));
      } else R.push(raw);
    } else R.push(await tLoadRes(st, t, i, true));
  }
  if (changed) {
    await st.setJSON("t/" + t.id, t);
    const i = tCur(t);
    if (i >= 0) await puNotify(st, tNeed(t, i, R).map(s => t.sl[s]).filter(d => d && d !== by), "turn", t.id + "." + i);
  }
  return { t, R };
}
function tRank(t, R) {       // Endplatzierung (Slots) nach dem Finale
  if (!t.end) return null;
  const f = tPhases(t).length - 1, m = tMatches(t, f, R), a = tDuel(m[0][0], m[0][1], R[f]), b = tDuel(m[1][0], m[1][1], R[f]);
  const top = [...a, ...b];
  if (t.sz === 8 && t.g.length === 1) return [...top, ...tGroupStand(t, t.g[0], R[0]).map(r => r.s).filter(s => !top.includes(s))];
  if (t.sz === 8) { const rest = [...tGroupStand(t, t.g[0], R[0]).slice(2), ...tGroupStand(t, t.g[1], R[0]).slice(2)].sort((x, y) => y.pts - x.pts || y.sum - x.sum).map(r => r.s); return [...top, ...rest]; }
  return top;
}
async function tView(st, t, R, id) {
  const codes = {};
  for (const s of t.hu || [0, ...t.sl.map((d, s) => (s && d ? s : -1)).filter(s => s > 0)]) if (t.sl[s]) { const d = await st.get("dev/" + t.sl[s], { type: "json" }); codes[s] = { id: t.sl[s], code: d ? d.code : "?" }; }
  const res = R.map(ph => { const o = {}; for (const [s, r] of Object.entries(ph)) o[s] = { s: r.s, e: r.e && r.e.length ? r.e : undefined, cpu: r.cpu, p: r.p || undefined, c: r.c }; return o; });
  const ko = R.map((_, i) => tMatches(t, i, R));
  return { id: t.id, by: t.sl[0], sz: t.sz, cls: t.cls, nm: t.nm || null, at: t.at, start: t.start || null, ph: t.ph || [], end: t.end || null, del: t.del || 0, hu: t.hu || null, cn: t.cn || null, g: t.g || null, tr: t.tr, acc: t.acc || null,
    me: t.sl.indexOf(id), pl: codes, res, ko, rank: tRank(t, R), now: tNow() };
}

async function newCode(st, id) {
  for (let i = 0; i < 40; i++) {
    const code = COLORS[randomInt(COLORS.length)] + "-" + ANIMALS[randomInt(ANIMALS.length)] + "-" + String(randomInt(10, 100));
    if (!(await st.get("code/" + code))) { await st.setJSON("code/" + code, { id }); return code; }
  }
  throw new Error("kein Code frei");
}

// ---------- Push-Nachrichten (Web Push: RFC 8291 Verschlüsselung, RFC 8292 Absender-Ausweis) ----------
// Gespeichert: push/<Gerät> Empfangsadresse und Auswahl, pc/<Gerät> Zähler, pq/<Gerät>/… wartet bis morgens, vapid Schlüsselpaar des Servers.
const PU_K = ["tinv", "turn", "duel", "trade"];   // Bits der Auswahl, nur hinten erweitern
const PU_MAX = 5, PU_GAP = HOUR / 2, PU_FROM = 8, PU_TO = 20;   // je Tag und Gerät; Abstand gleicher Art; Uhrzeiten in Deutschland
const PU_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;
const PU_HM = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const puMin = t => { const [h, m] = PU_HM.format(new Date(t)).split(":").map(Number); return h * 60 + m; };
const puNight = t => { const m = puMin(t); return m < PU_FROM * 60 || m >= PU_TO * 60; };
const b64 = v => Buffer.from(v).toString("base64url");
// Der Server ruft nur die bekannten Push-Dienste auf, nie beliebige Adressen (PUSH_TEST erlaubt den Testserver)
function puHostOk(e) {
  let u; try { u = new URL(e); } catch { return false; }
  if (process.env.PUSH_TEST && e.startsWith(process.env.PUSH_TEST)) return true;
  return e.length < 1000 && u.protocol === "https:" && !u.port && !u.username && PU_HOSTS.test(u.hostname);
}
async function puKeys(st) {      // Schlüsselpaar legt der Server beim ersten Mal selbst an
  let v = await st.get("vapid", { type: "json" });
  if (!v) {
    const j = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    const pub = b64(Buffer.concat([Buffer.from([4]), Buffer.from(j.x, "base64url"), Buffer.from(j.y, "base64url")]));
    await st.setJSON("vapid", { pub, key: j, sub: "", jwt: {} }, { onlyIfNew: true });
    v = await st.get("vapid", { type: "json" });
  }
  return v;
}
async function puAuth(st, aud) { // Ausweis je Push-Dienst, 12 Stunden gültig und so lange wiederverwendet
  const v = await puKeys(st), now = Math.floor(Date.now() / 1000);
  let x = v.jwt[aud];
  if (!x || x.exp < now + 600) {
    const exp = now + 12 * 3600, head = b64(JSON.stringify({ typ: "JWT", alg: "ES256" })) + "." + b64(JSON.stringify({ aud, exp, sub: v.sub || process.env.URL || "https://www.netlify.com" }));
    x = { exp, t: head + "." + b64(sign("sha256", Buffer.from(head), { key: createPrivateKey({ key: v.key, format: "jwk" }), dsaEncoding: "ieee-p1363" })) };
    v.jwt[aud] = x; await st.setJSON("vapid", v);
  }
  return "vapid t=" + x.t + ", k=" + v.pub;
}
function puEncrypt(s, text) {
  const ua = Buffer.from(String(s.p), "base64url"), auth = Buffer.from(String(s.a), "base64url");
  if (ua.length !== 65 || ua[0] !== 4 || auth.length !== 16) throw new Error("Schlüssel ungültig");
  const me = createECDH("prime256v1"), pub = me.generateKeys(), salt = randomBytes(16);
  const kdf = (k, sl, info, n) => Buffer.from(hkdfSync("sha256", k, sl, info, n));
  const ikm = kdf(me.computeSecret(ua), auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua, pub]), 32);
  const c = createCipheriv("aes-128-gcm", kdf(ikm, salt, "Content-Encoding: aes128gcm\0", 16), kdf(ikm, salt, "Content-Encoding: nonce\0", 12));
  const head = Buffer.alloc(21); salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = 65;
  return Buffer.concat([head, pub, c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}
async function puDrop(st, id) {
  const p = await st.get("push/" + id, { type: "json" });
  if (p) await st.delete("pe/" + sha(p.e));
  await st.delete("push/" + id);
}
async function puDeliver(st, id, p, k, ttl) {
  if (!puHostOk(p.e)) return 0;
  const r = await fetch(p.e, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(4000), body: puEncrypt(p, JSON.stringify({ k })),
    headers: { Authorization: await puAuth(st, new URL(p.e).origin), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: "high", Topic: k } });
  if (r.status === 404 || r.status === 410) await puDrop(st, id);      // Gerät hat sich abgemeldet
  else if (!r.ok) console.log("push", new URL(p.e).hostname, r.status, (await r.text().catch(() => "")).slice(0, 200));
  return r.status;
}
async function puSend(st, id, p, k, ref) {
  const now = tNow(), day = szDn(now), c = (await st.get("pc/" + id, { type: "json" })) || { l: {}, r: [] };
  if (c.d !== day) { c.d = day; c.n = 0; }
  if (c.n >= PU_MAX || c.r.includes(k + ref) || ((k === "duel" || k === "trade") && now - (c.l[k] || 0) < PU_GAP)) return;
  c.n++; c.l[k] = now; c.r = [k + ref, ...c.r].slice(0, 12); await st.setJSON("pc/" + id, c);
  await puDeliver(st, id, p, k, Math.max(60, (PU_TO * 60 - puMin(now)) * 60));   // kommt das Gerät erst nachts ins Netz, verfällt die Nachricht
}
// Ein Fehler hier darf nie die eigentliche Aktion (Einladung, Tausch …) stören
async function puNotify(st, ids, k, ref) {
  const bit = 1 << PU_K.indexOf(k);
  await Promise.all(ids.map(async id => {
    try {
      const p = await st.get("push/" + id, { type: "json" }); if (!p || !(p.w & bit)) return;
      if (puNight(tNow())) await st.setJSON("pq/" + id + "/" + k + "-" + ref, { at: tNow() });
      else await puSend(st, id, p, k, ref);
    } catch (e) { console.log("Push-Fehler", k, e && e.message || e); }
  }));
}
// Lohnt sich die aufgehobene Nachricht morgens noch?
async function puFresh(st, id, k, ref) {
  if (k === "duel" || k === "trade") return !!(await st.get("box/" + id + "/" + ref, { type: "json" }));
  const [tid, ph] = ref.split("."), t = await st.get("t/" + tid, { type: "json" }), me = t ? t.sl.indexOf(id) : -1;
  if (!t || t.del || t.end || me < 0) return false;
  if (k === "tinv") return !t.start && !(await st.get("ta/" + tid + "/" + me, { type: "json" }));
  const i = tCur(t); if (i !== +ph) return false;
  return !tDone(t, i, (await tLoadRes(st, t, i, false))[me]);
}
// Läuft stündlich (push-tick.mjs): tagsüber abgelaufene Turnier-Runden weiterschalten und Aufgehobenes verschicken
export async function pushTick() {
  if (puNight(tNow())) return;
  const st = getStore({ name: "gummiflitzer", consistency: "strong" }), tids = new Set();
  await Promise.all((await st.list({ prefix: "push/" })).blobs.map(async bl => {
    for (const x of (await st.list({ prefix: "ti/" + bl.key.split("/")[1] + "/" })).blobs) tids.add(x.key.split("/")[2]);
  }));
  await Promise.all([...tids].map(async tid => {
    try { const t = await st.get("t/" + tid, { type: "json" }); if (t && !t.del && !t.end && tNow() > (t.start ? t.ph[t.ph.length - 1] : t.at) + DAY) await tAdvance(st, t); }
    catch (e) { console.log("Push-Fehler Turnier", e && e.message || e); }
  }));
  const by = {};
  for (const bl of (await st.list({ prefix: "pq/" })).blobs) { const id = bl.key.split("/")[1]; (by[id] = by[id] || []).push(bl.key); }
  await Promise.all(Object.entries(by).map(async ([id, keys]) => {
    try {
      const p = await st.get("push/" + id, { type: "json" }), sent = {};
      for (const key of keys) {
        const x = key.split("/")[2], n = x.indexOf("-"), k = x.slice(0, n), ref = x.slice(n + 1);
        await st.delete(key);
        if (!p || sent[k] || !(p.w & (1 << PU_K.indexOf(k))) || !(await puFresh(st, id, k, ref))) continue;
        sent[k] = 1; await puSend(st, id, p, k, ref);
      }
    } catch (e) { console.log("Push-Fehler Warteliste", e && e.message || e); }
  }));
}

// ---------- Feedback: Fehler, Wünsche, Bewertungen, Absturzberichte ----------
// Kinder wählen nur aus festen Listen. Freitext gibt es nur nach Eltern-Prüfung (Feld "tx").
// Alles landet in Netlify Blobs (fb/...) und, wenn GH_TOKEN und GH_REPO gesetzt sind, als GitHub-Issue.
const FB_KIND = { bug: "Fehler", wish: "Wunsch", rate: "Bewertung", crash: "Absturz" };
const FB_AREA = ["Steuerung", "Strecken & Welten", "Autos & Garage", "Grand Prix", "Turnier", "Freunde & Online", "Sticker & Album", "Strecken bauen", "Anzeige & Knöpfe", "Etwas anderes"];
const FB_BUG = ["Spiel hängt oder stürzt ab", "Ein Knopf geht nicht", "Auto bleibt stecken oder fährt komisch", "Zu schwer", "Zu leicht", "Münzen, Sticker oder Autos fehlen", "Sieht falsch aus", "Ruckelt oder ist langsam", "Ton stimmt nicht", "Etwas anderes"];
const FB_WISH = ["Mehr Autos", "Mehr Welten und Strecken", "Neue Spielart", "Mehr Belohnungen", "Mehr mit Freunden", "Schwerer", "Leichter", "Schönere Grafik", "Mehr Musik und Töne", "Etwas anderes"];
const FB_FUN = ["Weit schießen", "Autos verbessern", "Sticker sammeln", "Grand Prix", "Turniere", "Mit Freunden spielen", "Strecken bauen", "Neue Welten entdecken"];
const FB_LIM = { all: 8, crash: 4 }, FB_DAY_ALL = 300;
const fbStr = (v, n) => typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, n) : "";
const fbIdx = (v, arr) => Number.isInteger(v) && v >= 0 && v < arr.length ? v : -1;
function fbCtx(c) {
  if (!c || typeof c !== "object") return {};
  const o = {};
  for (const [k, v] of Object.entries(c).slice(0, 30)) {
    if (!/^[a-zA-Z]{1,12}$/.test(k)) continue;
    if (typeof v === "number" && isFinite(v)) o[k] = Math.round(v * 100) / 100;
    else if (typeof v === "string") o[k] = fbStr(v, 120);
    else if (typeof v === "boolean") o[k] = v;
  }
  return o;
}
function fbErrs(a) {
  if (!Array.isArray(a)) return [];
  return a.slice(0, 5).map(e => e && typeof e === "object" ? { m: fbStr(e.m, 300), s: fbStr(e.s, 120), l: Number.isInteger(e.l) ? e.l : 0, c: Number.isInteger(e.c) ? e.c : 0, st: fbStr(e.st, 1500), v: fbStr(e.v, 8), t: typeof e.t === "number" ? e.t : 0 } : null).filter(e => e && e.m);
}
const ghSafe = s => String(s).replace(/@/g, "@\u200b").replace(/<\/?[a-z][^>]*>/gi, "");
async function gh(path, method, body) {
  const env = k => { try { return (globalThis.Netlify && Netlify.env && Netlify.env.get(k)) || process.env[k] || ""; } catch { return process.env[k] || ""; } };
  const repo = env("GH_REPO").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/+$/, ""), tok = env("GH_TOKEN").trim();
  if (!tok) return { ok: false, status: 0, j: { message: "GH_TOKEN fehlt in Netlify" } };
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, status: 0, j: { message: "GH_REPO fehlt oder hat falsches Format (richtig: name/repo)" } };
  const base = env("GH_API") || "https://api.github.com";
  const r = await fetch(base + "/repos/" + repo + path, { method, headers: { Authorization: "Bearer " + tok, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "gummiflitzer-feedback", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) console.log("feedback github", method, path, r.status, j && j.message);
  return { ok: r.ok, status: r.status, j };
}
async function fbToGitHub(st, f) {
  const kindName = FB_KIND[f.k];
  let title, key, labels = ["feedback", f.k === "bug" ? "fehler" : f.k === "wish" ? "wunsch" : f.k === "rate" ? "bewertung" : "absturz"];
  if (f.v) labels.push("v" + f.v);
  if (f.k === "crash") { const e = f.err[0] || { m: "?" }; title = "[Absturz] " + e.m.slice(0, 90); key = "crash|" + e.m + "|" + e.s + ":" + e.l; }
  else if (f.k === "rate") { title = "[Bewertung] Sammel-Issue für Sterne-Bewertungen"; key = "rate"; }
  else {
    const what = f.k === "bug" ? FB_BUG[f.w] : FB_WISH[f.w];
    title = "[" + kindName + "] " + FB_AREA[f.ar] + " · " + what; key = f.k + "|" + f.ar + "|" + f.w;
    labels.push("bereich: " + FB_AREA[f.ar]);
  }
  if (f.tx) labels.push("freitext");
  const ck = "fbi/" + sha(key).slice(0, 32);
  // Meldung als Markdown
  const L = [];
  if (f.k === "rate") L.push("**Sterne:** " + "⭐".repeat(f.r) + " (" + f.r + "/5)" + (f.fun >= 0 ? " · **Am meisten Spaß:** " + FB_FUN[f.fun] : ""));
  else if (f.k !== "crash") L.push("**Art:** " + kindName + " · **Bereich:** " + FB_AREA[f.ar] + " · **Was:** " + (f.k === "bug" ? FB_BUG[f.w] : FB_WISH[f.w]));
  if (f.tx) L.push("", "**Text (Erwachsene):**", ...f.tx.split("\n").map(x => "> " + ghSafe(x)));
  L.push("", "**Version:** v" + (f.v || "?") + " · **Gerät:** `" + f.dev + "` · " + new Date(f.at).toISOString().slice(0, 16).replace("T", " ") + " UTC");
  if (Object.keys(f.ctx).length) L.push("", "<details><summary>Technische Angaben</summary>", "", "```json", JSON.stringify(f.ctx, null, 1), "```", "</details>");
  if (f.err.length) L.push("", "<details" + (f.k === "crash" ? " open" : "") + "><summary>Letzte Fehlermeldungen</summary>", "", "```", ...f.err.map(e => (e.v ? "[v" + e.v + "] " : "") + e.m + "  @ " + e.s + ":" + e.l + ":" + e.c + (e.st ? "\n" + e.st : "")), "```", "</details>");
  const body = L.join("\n").slice(0, 60000);
  const known = await st.get(ck, { type: "json" });
  if (known && known.n) {
    const is = await gh("/issues/" + known.n, "GET");
    if (is && is.ok && is.j && is.j.state === "open") {
      const cnt = (known.c || 1) + 1;
      const r = await gh("/issues/" + known.n + "/comments", "POST", { body: "**Weitere Meldung (" + cnt + "×)**\n\n" + body });
      if (r && r.ok) { await st.setJSON(ck, { n: known.n, c: cnt }); return known.n; }
      throw new Error(ghWhy(r));
    }
    if (is && !is.ok && is.status === 0) throw new Error(ghWhy(is));
    if (is && is.ok && is.j && is.j.state === "closed") L.unshift("Ähnlich wie das bereits geschlossene #" + known.n + ", wieder aufgetreten.", "");
  }
  let r = await gh("/issues", "POST", { title: title.slice(0, 200), body: L.join("\n").slice(0, 60000), labels });
  if (r && !r.ok && r.status === 422) r = await gh("/issues", "POST", { title: title.slice(0, 200), body: L.join("\n").slice(0, 60000) });
  if (r && r.ok && r.j && r.j.number) { await st.setJSON(ck, { n: r.j.number, c: 1 }); return r.j.number; }
  throw new Error(ghWhy(r));
}
function ghWhy(r) {
  if (!r) return "keine Antwort";
  const m = (r.j && r.j.message) || "";
  if (r.status === 0) return m;
  if (r.status === 401) return "401: Token ungültig oder abgelaufen (" + m + ")";
  if (r.status === 403) return "403: Token hat keine Rechte für Issues (" + m + ")";
  if (r.status === 404) return "404: Repo nicht gefunden oder Token hat keinen Zugriff darauf (" + m + ")";
  if (r.status === 410) return "410: Issues sind im Repo ausgeschaltet";
  return r.status + ": " + m;
}
async function fbHandle(b) {
  const id = String(b.id || "");
  if (!/^[a-f0-9]{32}$/.test(id)) return err("Gerät unbekannt.", 401);
  const x = b.fb && typeof b.fb === "object" ? b.fb : null;
  if (!x || !FB_KIND[x.k]) return err("Meldung unvollständig.");
  const st = getStore({ name: "gummiflitzer", consistency: "strong" });
  const now = tNow(), day = Math.floor(now / DAY);
  const rk = "fbrl/" + id; let rl = await st.get(rk, { type: "json" }); if (!rl || rl.d !== day) rl = { d: day };
  const lk = x.k === "crash" ? "crash" : "all"; rl[lk] = (rl[lk] || 0) + 1;
  if (rl[lk] > FB_LIM[lk]) return err("Heute sind schon genug Meldungen angekommen. Danke!", 429);
  await st.setJSON(rk, rl);
  const gk = "fbday/" + day; const gd = (await st.get(gk, { type: "json" })) || { n: 0 }; gd.n++; await st.setJSON(gk, gd);
  const f = { k: x.k, at: now, dev: sha("fb/" + id).slice(0, 8), v: fbStr(String(x.v || ""), 6).replace(/\D/g, ""), ctx: fbCtx(x.ctx), err: fbErrs(x.err), ar: -1, w: -1, r: 0, fun: -1, tx: "" };
  if (f.k === "bug" || f.k === "wish") {
    f.ar = fbIdx(x.ar, FB_AREA); f.w = fbIdx(x.w, f.k === "bug" ? FB_BUG : FB_WISH);
    if (f.ar < 0 || f.w < 0) return err("Meldung unvollständig.");
  }
  if (f.k === "rate") { f.r = Number.isInteger(x.r) && x.r >= 1 && x.r <= 5 ? x.r : 0; f.fun = fbIdx(x.fun, FB_FUN); if (!f.r) return err("Meldung unvollständig."); }
  if (f.k === "crash" && !f.err.length) return err("Meldung unvollständig.");
  if (x.tx && f.k !== "crash") f.tx = fbStr(String(x.tx), 1500).trim();
  const key = "fb/" + new Date(now).toISOString().slice(0, 10) + "/" + now + "-" + randomInt(1e6);
  await st.setJSON(key, f);
  let issue = null, why = "";
  if (gd.n <= FB_DAY_ALL) { try { issue = await fbToGitHub(st, f); } catch (e) { why = String(e && e.message || e).slice(0, 300); console.log("feedback github fehlgeschlagen:", why); } }
  else why = "Tageslimit erreicht";
  if (issue) { f.gh = issue; await st.setJSON(key, f); }
  return ok({ ok: 1, gh: issue ? "Issue #" + issue : "nicht an GitHub: " + why });
}

// ---------- Saison-Kalender (identisch im Spiel und auf dem Server) ----------
// Erste Saison „Eiszeit“ läuft vom 18.12.2026 bis 31.01.2027, danach jeden Monat eine neue Saison.
// Spieltage nach deutscher Zeit: Mo–Mi und Do–Sa (je 3 Tage), sonntags der Sonntags-Cup (doppelte Punkte).
const SZ_DAY = 864e5;
const SZ_THEMES = {
  1: { k: "eis", n: "Eiszeit", e: "❄️", lv: ["4-1", "4-2", "4-3"], mech: "ice", car: "schnee", d: "Glatteis! Das Auto rutscht und reagiert beim Lenken verzögert. Schneehaufen bremsen." },
  2: { k: "suess", n: "Zuckerfasching", e: "🎭", lv: ["7-1", "7-2", "7-3"], mech: "gum", car: "bonbon", d: "Kaugummi klebt an den Rädern und macht langsam. Ein Sprung schüttelt ihn ab und gibt Zuckerschub!" },
  3: { k: "huegel", n: "Frühlingshügel", e: "🌱", lv: ["12-1", "12-2", "12-3"], car: "schnee", d: "Bergauf langsamer, bergab schneller." },
  4: { k: "hof", n: "Aprilwetter", e: "🌈", lv: ["9-1", "9-2", "9-3"], car: "schnee", d: "Matsch und Pfützen auf dem Bauernhof." },
  5: { k: "all", n: "Weltraum-Mai", e: "🚀", lv: ["6-1", "6-2", "6-3"], car: "schnee", d: "Kaum Schwerkraft und Teleporter." },
  6: { k: "meer", n: "Sommermeer", e: "🏖️", lv: ["5-1", "5-2", "5-3"], car: "schnee", d: "Strömungen schieben, Blasen heben." },
  7: { k: "vulkan", n: "Vulkansommer", e: "🌋", lv: ["2-1", "2-2", "2-3"], car: "schnee", d: "Vulkane und Dinosaurier." },
  8: { k: "ritter", n: "Ritterferien", e: "🐉", lv: ["8-1", "8-2", "8-3"], car: "schnee", d: "Zugbrücken und Drachenfeuer." },
  9: { k: "schule", n: "Schulstart", e: "📚", lv: ["3-1", "3-2", "3-3"], car: "schnee", d: "Schulhof, Klassenzimmer und Monsterland." },
  10: { k: "zimmer", n: "Herbst im Kinderzimmer", e: "🍂", lv: ["10-1", "10-2", "10-3"], car: "schnee", d: "Hier ist alles riesig!" },
  11: { k: "spiel", n: "Spielzimmer-Cup", e: "🧸", lv: ["1-1", "1-2", "1-3"], car: "schnee", d: "Wiese, Stadt und Wüste." },
  12: { k: "winter", n: "Winterzauber", e: "🎄", lv: ["4-1", "4-2", "4-3"], mech: "ice", car: "schnee", d: "Glatteis und Schneehaufen." },
};
const SZ_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" });
function szDn(t) { const [y, m, d] = SZ_FMT.format(new Date(t)).split("-").map(Number); return Date.UTC(y, m - 1, d) / SZ_DAY; }
function szDnOf(s) { return Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / SZ_DAY; }
function szYmd(n) { return new Date(n * SZ_DAY).toISOString().slice(0, 10); }
function szT0(n) { for (const h of [2, 1, 0]) { const t = n * SZ_DAY - h * 36e5; if (szDn(t) === n) return t; } return n * SZ_DAY; }   // Mitternacht in Berlin
function szHash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const SZ_LP = szDnOf("2027-01-03"); // ab diesem Spieltag neuer Looping-Aufbau (Streckennummer ab 2 Millionen, siehe LP_SEED im Spiel)
const SZ_FIRST = "2027-01", SZ_FIRST_FROM = "2026-12-18";
function szById(id) {
  if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(id) || id < SZ_FIRST) return null;
  const y = +id.slice(0, 4), m = +id.slice(5, 7), th = SZ_THEMES[m];
  const from = id === SZ_FIRST ? szDnOf(SZ_FIRST_FROM) : Date.UTC(y, m - 1, 1) / SZ_DAY, to = Date.UTC(y, m, 1) / SZ_DAY;
  const days = [];
  for (let n = from; n < to; n++) {
    const wd = (new Date(n * SZ_DAY).getUTCDay() + 6) % 7;
    const cup = wd === 6, st = cup ? n : wd <= 2 ? n - wd : n - wd + 3, k = szYmd(st) + (cup ? "c" : wd <= 2 ? "a" : "b");
    const last = days[days.length - 1];
    if (last && last.k === k) { last.b = n + 1; continue; }
    const h = szHash(id + "/" + k);
    days.push({ k, a: n, b: n + 1, cup, no: days.length + 1, lv: th.lv[h % th.lv.length], sd: 1 + (h % 999983) + (n >= SZ_LP ? 2e6 : 0) });
  }
  return { id, y, m, th, from, to, days, name: th.e + " " + th.n };
}
function szIdAt(t) { const n = szDn(t); if (n < szDnOf(SZ_FIRST_FROM)) return null; const s = szYmd(n); return s < "2027-02-01" ? SZ_FIRST : s.slice(0, 7); }
function szPrevId(id) { if (!id || id <= SZ_FIRST) return null; let y = +id.slice(0, 4), m = +id.slice(5, 7) - 1; if (!m) { m = 12; y--; } const p = y + "-" + String(m).padStart(2, "0"); return p < SZ_FIRST ? null : p; }
function szDayAt(S, t) { const n = szDn(t); return S.days.find(d => n >= d.a && n < d.b) || null; }
// Punkte: Platz 25/18/15/12/10/8/6/4/2/1, +5 fürs Mitmachen, +3 für einen neuen persönlichen Saison-Rekord, Sonntags-Cup doppelte Platzpunkte.
const SZ_PTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1], SZ_TEIL = 5, SZ_REK = 3;
// rows: [{ g: Gruppen-Schlüssel, d: { tagKey: beste Weite } }], now: Zeitstempel
function szStand(S, rows, now) {
  const nNow = szDn(now), P = {};
  for (const r of rows) P[r.g] = { g: r.g, pts: 0, dp: {}, wins: 0, cupW: 0, best: 0, n: 0, rec: 0, place: {}, cnt: {} };
  for (const D of S.days) {
    if (D.a > nNow) break;
    const L = rows.filter(r => r.d[D.k] != null).map(r => ({ g: r.g, v: r.d[D.k] })).sort((x, y) => y.v - x.v);
    L.forEach((e, i) => {
      const rank = L.findIndex(x => x.v === e.v), p = P[e.g];
      let pts = SZ_TEIL + (SZ_PTS[rank] || 0) * (D.cup ? 2 : 1);
      if (p.n > 0 && e.v > p.best) { pts += SZ_REK; p.rec++; }
      p.best = Math.max(p.best, e.v); p.n++; p.dp[D.k] = pts; p.place[D.k] = rank + 1; p.cnt[D.k] = L.length;
      if (rank === 0 && e.v > 0) { p.wins++; if (D.cup) p.cupW++; }
    });
  }
  // Streichergebnis: der schwächste abgeschlossene normale Spieltag zählt nicht (verpasst = 0)
  const done = S.days.filter(D => !D.cup && D.b <= nNow);
  for (const p of Object.values(P)) {
    let sum = 0; for (const v of Object.values(p.dp)) sum += v;
    p.drop = 0; if (done.length >= 2) p.drop = Math.min(...done.map(D => p.dp[D.k] || 0));
    p.pts = sum - p.drop;
  }
  const out = Object.values(P).filter(p => p.n > 0).sort((a, b) => b.pts - a.pts || b.wins - a.wins || b.best - a.best);
  out.forEach((p, i) => { p.rank = i > 0 && out[i - 1].pts === p.pts && out[i - 1].wins === p.wins && out[i - 1].best === p.best ? out[i - 1].rank : i + 1; });
  return out;
}
// Titel am Saisonende
const SZ_TITLES = { champ: "🏆 Saison-Champion", vize: "🥈 Vize-Champion", dritter: "🥉 Saison-Dritter", dauer: "💪 Dauerflitzer", weit: "🎯 Weitschuss-König", sonntag: "☀️ Sonntagsheld", auf: "🚀 Aufsteiger" };
function szTitles(S, st) {
  const T = {}, add = (g, k) => (T[g] = T[g] || []).push(k);
  for (const p of st) { if (p.rank === 1) add(p.g, "champ"); else if (p.rank === 2) add(p.g, "vize"); else if (p.rank === 3) add(p.g, "dritter"); }
  const reg = S.days.filter(D => !D.cup);
  for (const p of st) if (reg.every(D => p.dp[D.k] != null)) add(p.g, "dauer");
  const bw = Math.max(0, ...st.map(p => p.best)); if (bw > 0) for (const p of st) if (p.best === bw) add(p.g, "weit");
  const cw = Math.max(0, ...st.map(p => p.cupW)); if (cw > 0) for (const p of st) if (p.cupW === cw) add(p.g, "sonntag");
  const mid = (S.from + S.to) / 2; let bi = 0, bg = [];
  for (const p of st) {
    const pc = D => p.cnt[D.k] > 1 ? (p.place[D.k] - 1) / (p.cnt[D.k] - 1) : null;
    const A = S.days.filter(D => D.b <= mid).map(pc).filter(x => x != null), B = S.days.filter(D => D.a >= mid).map(pc).filter(x => x != null);
    if (A.length < 2 || B.length < 2) continue;
    const imp = A.reduce((a, x) => a + x, 0) / A.length - B.reduce((a, x) => a + x, 0) / B.length;
    if (imp > bi + 1e-9) { bi = imp; bg = [p.g]; } else if (imp > 0 && Math.abs(imp - bi) < 1e-9) bg.push(p.g);
  }
  for (const g of bg) add(g, "auf");
  return T;
}

// ---------- Saison: Spieltage, Rangliste aller Spieler, Titel ----------
const SZ_SHOTS = 3, SZ_MAXD = 9000, SZ_GRACE = 15 * 60e3;
const SZ_ID_RE = /^20\d\d-\d\d$/, SZ_K_RE = /^20\d\d-\d\d-\d\d[abc]$/;
const szCache = globalThis.__szCache || (globalThis.__szCache = {});
async function szRows(st, sid, fresh) {
  const c = szCache[sid]; if (!fresh && c && Date.now() - c.at < 20e3) return c.v;
  const devs = [];
  for (const bl of (await st.list({ prefix: "szp/" + sid + "/" })).blobs.slice(0, 400)) {
    const v = await st.get(bl.key, { type: "json" }); if (v && v.d) devs.push({ id: bl.key.split("/")[2], d: v.d, m: Array.isArray(v.m) ? v.m : [] });
  }
  // eigene Geräte (gekoppelt) zählen als ein Spieler
  const par = {}, f = x => (par[x] === undefined || par[x] === x ? (par[x] = x) : (par[x] = f(par[x])));
  for (const d of devs) f(d.id);
  for (const d of devs) for (const o of d.m) if (par[o] !== undefined) { const a = f(d.id), b = f(o); if (a !== b) par[a < b ? b : a] = a < b ? a : b; }
  const G = {};
  for (const d of devs) {
    const g = f(d.id), r = G[g] || (G[g] = { g, ids: [], d: {}, bd: {} }); r.ids.push(d.id);
    for (const [k, x] of Object.entries(d.d)) { const s = (x.s || []).filter(v => typeof v === "number"); if (!s.length) continue; const b = Math.max(...s); if (r.d[k] == null || b > r.d[k]) { r.d[k] = b; r.bd[k] = d.id; } }
  }
  const rows = Object.values(G);
  for (const r of rows) {
    const dv = await st.get("dev/" + r.g, { type: "json" }); r.code = dv ? dv.code : "?";
    for (const id of r.ids) { const t = await st.get("szt/" + id, { type: "json" }); if (t && t.t) { r.t = t.t; break; } }
  }
  szCache[sid] = { at: Date.now(), v: rows };
  return rows;
}
async function szTitlesOf(st, id) {   // alle Titel, die dieses Gerät in beendeten Saisons verdient hat
  const out = [];
  for (const bl of (await st.list({ prefix: "szf/" })).blobs.slice(-36)) {
    const f = await st.get(bl.key, { type: "json" }); if (!f || !f.T) continue;
    for (const [g, ks] of Object.entries(f.T)) if ((f.ids[g] || []).includes(id)) for (const k of ks) out.push(f.sid + ":" + k);
  }
  return out;
}
async function szFinal(st, S) {   // Endstand einer beendeten Saison (einmal berechnet, dann gespeichert)
  let f = await st.get("szf/" + S.id, { type: "json" });
  if (f) return f;
  const rows = await szRows(st, S.id, true), stand = szStand(S, rows, szT0(S.to) + 3600e3);
  const ids = {}; for (const r of rows) ids[r.g] = r.ids;
  f = { sid: S.id, at: tNow(), T: szTitles(S, stand), ids };
  await st.setJSON("szf/" + S.id, f);
  return f;
}
async function szHandle(st, id, b) {
  const now = tNow();
  if (b.a === "sztitle") {
    const t = String(b.t || "");
    if (t && !(await szTitlesOf(st, id)).includes(t)) return err("Diesen Titel hast du (noch) nicht.");
    await st.setJSON("szt/" + id, { t }); for (const k in szCache) delete szCache[k];
    return ok({ t });
  }
  const sid = SZ_ID_RE.test(String(b.s || "")) ? String(b.s) : szIdAt(now);
  const S = sid && szById(sid);
  if (!S) return ok({ none: 1, next: szYmd(szDnOf(SZ_FIRST_FROM)) });
  if (now < szT0(S.from)) return err("Diese Saison hat noch nicht begonnen.");
  const ended = now >= szT0(S.to);
  if (b.a === "szshot") {
    const D = S.days.find(x => x.k === b.k);
    if (!D) return err("Diesen Spieltag gibt es nicht.");
    const pk = "szp/" + sid + "/" + id, P = (await st.get(pk, { type: "json" })) || { d: {} };
    const R = P.d[D.k] || (P.d[D.k] = { s: [] });
    const r = b.r;
    if (!Number.isInteger(r) || r < 0 || r >= SZ_SHOTS || r > R.s.length) return err("Schuss ungültig.");
    const open = now >= szT0(D.a) && now < szT0(D.b);
    if (b.pre) {
      if (!open) return err("Dieser Spieltag ist vorbei.");
      if (r !== R.s.length) return err("Schuss ungültig.");
      R.s.push(0); R.p = [r, now];
    } else {
      const d = Number(b.d);
      if (!(d >= 0 && d < SZ_MAXD)) return err("Schuss ungültig.");
      if (R.p && R.p[0] === r) { if (!open && now >= szT0(D.b) + SZ_GRACE) return err("Dieser Spieltag ist vorbei."); delete R.p; }
      else if (r === R.s.length && open) R.s.push(0);
      else return err(open ? "Schuss ungültig." : "Dieser Spieltag ist vorbei.");
      R.s[r] = Math.round(d * 10) / 10;
      const y = typeof b.y === "string" && b.y.length < 40000 && SEQ_RE.test(b.y) ? b.y : "", z = typeof b.z === "string" && b.z.length < 40000 && SEQ_RE.test(b.z) ? b.z : "";
      const gk = "szg/" + sid + "/" + D.k + "/" + id, og = await st.get(gk, { type: "json" });
      if (y && (!og || d > og.d)) await st.setJSON(gk, { d: R.s[r], y, z });
    }
    // eigene gekoppelte Geräte merken (nur echte Kopplungen)
    if (Array.isArray(b.me)) {
      const m = [];
      for (const o of b.me.slice(0, 6).map(String)) if (/^[a-f0-9]{32}$/.test(o) && o !== id) { const l = await st.get("fr/" + id + "/" + o, { type: "json" }); if (l && l.st === "me") m.push(o); }
      P.m = m;
    }
    await st.setJSON(pk, P); delete szCache[sid];
    return ok({ s: R.s });
  }
  if (b.a === "szgh") {
    const D = S.days.find(x => x.k === b.k), o = String(b.o || "");
    if (!D || !/^[a-f0-9]{32}$/.test(o)) return err("Nicht gefunden.");
    const g = await st.get("szg/" + sid + "/" + D.k + "/" + o, { type: "json" });
    return g ? ok(g) : err("Nicht gefunden.");
  }
  // Ansicht: Spieltage, Rangliste, eigene Ergebnisse
  const rows = await szRows(st, sid);
  const P = (await st.get("szp/" + sid + "/" + id, { type: "json" })) || { d: {} };
  const stand = szStand(S, rows, now);
  const out = { s: sid, now, ended, from: szT0(S.from), to: szT0(S.to), my: P.d, me: rows.find(r => r.ids.includes(id))?.g || id,
    rows: stand.map(p => { const r = rows.find(x => x.g === p.g); return { g: p.g, ids: r.ids, code: r.code, t: r.t || "", pts: p.pts, rank: p.rank, n: p.n, wins: p.wins, best: p.best, drop: p.drop, dp: p.dp, pl: p.place }; }),
    days: S.days.map(D => { const L = rows.filter(r => r.d[D.k] != null).sort((x, y) => y.d[D.k] - x.d[D.k]); return { k: D.k, n: L.length, top: L.slice(0, 3).map(r => ({ g: r.g, v: r.d[D.k], dev: r.bd[D.k] })) }; }) };
  if (ended) { const f = await szFinal(st, S); out.T = f.T; }
  out.titles = await szTitlesOf(st, id);
  const mt = await st.get("szt/" + id, { type: "json" }); out.myT = mt ? mt.t : "";
  return ok(out);
}

// ---------- Team-Fahrt: Freunde sammeln gemeinsam Meter für ein Wochenziel (Mo–So, deutsche Zeit) ----------
// Gespeichert werden nur Geräte-Nummern, Weiten und der Teamname als Nummern (Bausteine). Keine Namen, keine Texte.
// tm/<team>: Team · tmd/<gerät>: in welchem Team · tmm/<team>/<gerät>: Mitglieder · tmi/<gerät>/<team> und tmo/<team>/<gerät>: Einladungen
// tmg/<team>/<montag>: Wochenziel · tmw/<team>/<montag>/<gerät>: gezählte Schüsse je Tag (eigener Schlüssel je Gerät, damit sich niemand überschreibt)
const TM_NM = [T_NM[0], T_NM[2], T_NM[3]];   // Emoji, Eigenschaft, Wer
const TM_KM = [5, 10, 20, 30, 45, 60, 80, 100, 130, 160, 200, 250, 320, 400, 500];   // Ziele in km, gleiche Länge wie TM_Z im Spiel, nur hinten erweitern
// Ab dieser Woche fahren alle dieselbe Strecke mit Stationen (Belohnungen stehen in TM_ST im Spiel). Gesendet wird immer das Ziel Mond,
// damit auch ältere Spielfassungen etwas Sinnvolles anzeigen. Davor: Ziel passt sich dem Team an.
const TM_NEU = "2027-01-04", TM_MOND = 9;
const TM_L0 = 1, TM_MAX = 8, TM_TOP = 10, TM_DMAX = 20000, TM_INV = 14 * DAY;
const DEV_RE = /^[a-f0-9]{32}$/;
const tmMon = n => n - (new Date(n * SZ_DAY).getUTCDay() + 6) % 7;
const tmTop = L => L.slice().sort((a, b) => b[0] - a[0]).slice(0, TM_TOP);
const tmIds = async (st, prefix, i) => (await st.list({ prefix })).blobs.map(b => b.key.split("/")[i]);
// Team dieses Geräts. Ein gekoppeltes eigenes Gerät ohne Team fährt für dasselbe Teammitglied mit (o = Gerät, das im Team ist).
async function tmOf(st, id) {
  const d = await st.get("tmd/" + id, { type: "json" }); if (d) return { t: d.t, o: id };
  for (const o of await tmIds(st, "fr/" + id + "/", 2)) {
    const a = await st.get("fr/" + id + "/" + o, { type: "json" }); if (!a || a.st !== "me") continue;
    const b = await st.get("fr/" + o + "/" + id, { type: "json" }); if (!b || b.st !== "me") continue;
    const e = await st.get("tmd/" + o, { type: "json" }); if (e) return { t: e.t, o };
  }
  return null;
}
// Eine Woche zusammenzählen: je Mitglied und Tag die 10 weitesten Schüsse
async function tmWeek(st, t, w) {
  const M = {};
  for (const bl of (await st.list({ prefix: "tmw/" + t + "/" + w + "/" })).blobs) {
    const v = await st.get(bl.key, { type: "json" }); if (!v) continue;
    const m = M[v.o] || (M[v.o] = {});
    for (const [n, L] of Object.entries(v.d)) m[n] = (m[n] || []).concat(L);
  }
  const by = {}; let sum = 0;
  for (const [o, m] of Object.entries(M)) { let s = 0; for (const n of Object.keys(m)) { m[n] = tmTop(m[n]); for (const x of m[n]) s += x[0]; } by[o] = { s: r1(s), d: m }; sum += s; }
  return { sum: r1(sum), by };
}
// Wochenziel bis TM_NEU: geschafft = nächstes Ziel ist weiter (höchstens 3 Stufen auf einmal), nicht geschafft = eine Stufe kürzer, Pause = gleich
async function tmGoal(st, t, w) {
  const key = "tmg/" + t + "/" + w, g = await st.get(key, { type: "json" }); if (g) return g;
  const p = (await tmIds(st, "tmg/" + t + "/", 2)).filter(x => x < w).sort().pop();
  if (w >= TM_NEU) { const n = { l: TM_MOND, p: p || null }; await st.setJSON(key, n); return n; }
  let l = TM_L0;
  if (p) {
    const pg = await st.get("tmg/" + t + "/" + p, { type: "json" }), s = (await tmWeek(st, t, p)).sum;
    l = pg.l;
    if (s >= TM_KM[l] * 1000) l = Math.min(TM_KM.length - 1, pg.l + 3, Math.max(pg.l + 1, TM_KM.filter(k => k * 1000 <= s).length));
    else if (s > 0) l = Math.max(0, l - 1);
  }
  const n = { l, p: p || null }; await st.setJSON(key, n); return n;
}
async function tmLeave(st, T) {
  await st.delete("tmd/" + T.o); await st.delete("tmm/" + T.t + "/" + T.o);
  if ((await tmIds(st, "tmm/" + T.t + "/", 2)).length) return;
  await st.delete("tm/" + T.t);   // letztes Mitglied weg: Team löschen
  for (const pre of ["tmo/", "tmg/", "tmw/"]) for (const bl of (await st.list({ prefix: pre + T.t + "/" })).blobs) await st.delete(bl.key);
}
async function tmInvites(st, id, now) {
  const out = [];
  for (const t of (await tmIds(st, "tmi/" + id + "/", 2)).slice(0, 20)) {
    const v = await st.get("tmi/" + id + "/" + t, { type: "json" }), T = await st.get("tm/" + t, { type: "json" }), f = v && await st.get("fr/" + id + "/" + v.fr, { type: "json" });
    if (!v || !T || !f || f.st !== "ok" || now - v.at > TM_INV) { await st.delete("tmi/" + id + "/" + t); await st.delete("tmo/" + t + "/" + id); continue; }
    out.push({ t, nm: T.nm, fr: v.fr, n: (await tmIds(st, "tmm/" + t + "/", 2)).length });
  }
  return out;
}
async function tmView(st, id) {
  const now = tNow(), n = szDn(now), mon = tmMon(n), w = szYmd(mon), out = { now, inv: await tmInvites(st, id, now), team: null };
  const T = await tmOf(st, id), t = T && await st.get("tm/" + T.t, { type: "json" }); if (!t) return out;
  const g = await tmGoal(st, T.t, w), W = await tmWeek(st, T.t, w), mem = [];
  for (const o of await tmIds(st, "tmm/" + T.t + "/", 2)) {
    const m = await st.get("tmm/" + T.t + "/" + o, { type: "json" }), d = await st.get("dev/" + o, { type: "json" }), x = W.by[o];
    mem.push({ id: o, code: d ? d.code : "?", at: m ? m.at : 0, s: x ? x.s : 0, td: x && x.d[n] ? r1(x.d[n].reduce((a, y) => a + y[0], 0)) : 0 });
  }
  mem.sort((a, b) => a.at - b.at);
  const ask = [];
  for (const o of await tmIds(st, "tmo/" + T.t + "/", 2)) { const a = await st.get("tmo/" + T.t + "/" + o, { type: "json" }); if (a && now - a.at <= TM_INV) ask.push(o); }
  const my = W.by[T.o];
  out.team = { id: T.t, nm: t.nm, me: T.o, w, l: g.l, goal: TM_KM[g.l] * 1000, sum: W.sum, end: szT0(mon + 7), day: szT0(n + 1), mem, ask, my: my ? my.s : 0, td: my && my.d[n] ? my.d[n].map(x => x[0]) : [], prev: null };
  if (g.p) { const pg = await st.get("tmg/" + T.t + "/" + g.p, { type: "json" }), P = await tmWeek(st, T.t, g.p); out.team.prev = { w: g.p, l: pg.l, goal: TM_KM[pg.l] * 1000, sum: P.sum, my: P.by[T.o] ? P.by[T.o].s : 0 }; }
  return out;
}
async function tmInvite(st, id, t, list, now) {
  const mem = await tmIds(st, "tmm/" + t + "/", 2), ask = (await tmIds(st, "tmo/" + t + "/", 2));
  const L = [...new Set(list.map(String))].filter(f => !mem.includes(f));
  for (const f of L) {
    if (!DEV_RE.test(f) || f === id) return "Das geht so nicht.";
    const a = await st.get("fr/" + id + "/" + f, { type: "json" }), c = await st.get("fr/" + f + "/" + id, { type: "json" });
    if (!a || !c || a.st !== "ok" || c.st !== "ok") return "Mit einigen bist du (noch) nicht befreundet.";
  }
  if (new Set([...mem, ...ask, ...L]).size > TM_MAX) return "In ein Team passen höchstens " + TM_MAX + " Spieler.";
  for (const f of L) { await st.setJSON("tmi/" + f + "/" + t, { fr: id, at: now }); await st.setJSON("tmo/" + t + "/" + f, { at: now }); }
  return "";
}
async function tmHandle(st, id, b) {
  const now = tNow();
  if (b.a === "tmnew") {
    if (await tmOf(st, id)) return err("Du bist schon in einem Team.");
    const nm = b.nm, fl = Array.isArray(b.fr) ? b.fr : [];
    if (!Array.isArray(nm) || nm.length !== 3 || !nm.every((k, j) => Number.isInteger(k) && k >= 0 && k < TM_NM[j]) || !fl.length || fl.length > TM_MAX - 1) return err("Dieses Team geht so nicht.");
    const t = now.toString(36) + randomInt(1e9).toString(36), e = await tmInvite(st, id, t, fl, now); if (e) return err(e);
    await st.setJSON("tm/" + t, { nm, at: now }); await st.setJSON("tmm/" + t + "/" + id, { at: now }); await st.setJSON("tmd/" + id, { t });
  } else if (b.a === "tminv") {
    const T = await tmOf(st, id); if (!T) return err("Du bist in keinem Team.");
    const fl = Array.isArray(b.fr) ? b.fr : []; if (!fl.length || fl.length > TM_MAX) return err("Das geht so nicht.");
    const e = await tmInvite(st, id, T.t, fl, now); if (e) return err(e);
  } else if (b.a === "tmans") {
    const t = String(b.t || ""); if (!TID_RE.test(t)) return err("Diese Einladung gibt es nicht mehr.");
    if (!(await tmInvites(st, id, now)).some(x => x.t === t)) return err("Diese Einladung gibt es nicht mehr.");
    if (b.v) {
      if ((await tmIds(st, "tmm/" + t + "/", 2)).length >= TM_MAX) return err("Dieses Team ist schon voll.");
      const T = await tmOf(st, id), o = T ? T.o : id;
      if (!T || T.t !== t) { if (T) await tmLeave(st, T); await st.setJSON("tmm/" + t + "/" + o, { at: now }); await st.setJSON("tmd/" + o, { t }); }
    }
    await st.delete("tmi/" + id + "/" + t); await st.delete("tmo/" + t + "/" + id);
  } else if (b.a === "tmout") {
    const T = await tmOf(st, id); if (T) await tmLeave(st, T);
  } else if (b.a === "tmadd") {   // gefahrene Schüsse: [Weite, Zufallszahl]; die Zahl verhindert doppeltes Zählen bei Wiederholung
    const s = b.s;
    if (!Array.isArray(s) || !s.length || s.length > 20 || !s.every(x => Array.isArray(x) && typeof x[0] === "number" && x[0] > 0 && x[0] < 1e5 && Number.isInteger(x[1]) && x[1] >= 0 && x[1] < 2 ** 32)) return err("Dieser Schuss ist ungültig.");
    const T = await tmOf(st, id);
    if (T) {
      const n = szDn(now), key = "tmw/" + T.t + "/" + szYmd(tmMon(n)) + "/" + id, v = (await st.get(key, { type: "json" })) || { o: T.o, d: {} };
      v.o = T.o;
      const seen = new Set(Object.values(v.d).flat().map(x => x[1]));
      const L = v.d[n] || []; for (const x of s) if (!seen.has(x[1])) { seen.add(x[1]); L.push([r1(Math.min(x[0], TM_DMAX)), x[1]]); }
      v.d[n] = tmTop(L); await st.setJSON(key, v);
    }
  }
  return ok(await tmView(st, id));
}

export default async (req) => {
  if (req.method !== "POST") return err("Bitte POST verwenden.", 405);
  let b; try { b = await req.json(); } catch { return err("Anfrage unlesbar."); }
  if (!b || typeof b !== "object") return err("Anfrage unlesbar.");
  if (b.a === "fb") return fbHandle(b);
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
  const kind = { req: "req", send: "send", pair: "pair", pairnew: "pair", minv: "minv", pset: "push", ptest: "push" }[b.a];
  for (const k of ["all", kind]) if (k) { rl[k] = (rl[k] || 0) + 1; if (rl[k] > LIMITS[k]) return err("Zu viele Versuche. Bitte später nochmal probieren.", 429); }
  await st.setJSON(rk, rl);

  const link = async (a, o) => st.get("fr/" + a + "/" + o, { type: "json" });
  const setLink = (a, o, v) => st.setJSON("fr/" + a + "/" + o, v);
  const delLink = (a, o) => st.delete("fr/" + a + "/" + o);
  const links = async () => (await st.list({ prefix: "fr/" + id + "/" })).blobs.length;
  const other = String(b.to || "");
  const needOther = () => /^[a-f0-9]{32}$/.test(other) && other !== id;

  if (b.a === "sz" || b.a === "szshot" || b.a === "szgh" || b.a === "sztitle") {
    try { return await szHandle(st, id, b); }
    catch (e) { console.log("Saison-Fehler", b.a, e && e.stack || e); return err("Saison-Fehler: " + (e && e.message || e)); }
  }
  if (["tm", "tmnew", "tminv", "tmans", "tmout", "tmadd"].includes(b.a)) {
    try { return await tmHandle(st, id, b); }
    catch (e) { console.log("Team-Fehler", b.a, e && e.stack || e); return err("Team-Fehler: " + (e && e.message || e), 500); }
  }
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
      if (t === "duel" || t === "sto") await puNotify(st, [other], t === "duel" ? "duel" : "trade", k);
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

    // ---------- Push-Nachrichten ----------
    case "pinfo": {
      const v = await puKeys(st), p = await st.get("push/" + id, { type: "json" });
      return ok({ key: v.pub, on: !!p, w: p ? p.w : 0 });
    }
    case "pset": {     // einschalten oder Auswahl ändern
      const s = b.s && typeof b.s === "object" ? b.s : {}, w = b.w, e = String(s.e || "");
      if (!puHostOk(e) || !Number.isInteger(w) || w < 0 || w >= 1 << PU_K.length) return err("Das geht auf diesem Gerät nicht.");
      try { puEncrypt(s, "{}"); } catch { return err("Das geht auf diesem Gerät nicht."); }
      const v = await puKeys(st), org = new URL(req.url).origin;
      if (/^https:/.test(org) && v.sub !== org) { v.sub = org; v.jwt = {}; await st.setJSON("vapid", v); }
      // Dieselbe Empfangsadresse unter einer alten Geräte-Nummer abmelden, sonst käme alles doppelt
      const ek = "pe/" + sha(e), old = await st.get(ek, { type: "json" });
      if (old && old.id !== id) await st.delete("push/" + old.id);
      await st.setJSON(ek, { id }); await st.setJSON("push/" + id, { e, p: String(s.p), a: String(s.a), w, at: Date.now() });
      return ok({});
    }
    case "pdel": {
      await puDrop(st, id);
      return ok({});
    }
    case "ptest": {    // Probe-Nachricht, zählt nicht mit und kommt auch abends
      const p = await st.get("push/" + id, { type: "json" }); if (!p) return err("Benachrichtigungen sind aus.");
      const r = await puDeliver(st, id, p, "test", 300).catch(() => 0);
      return r >= 200 && r < 300 ? ok({}) : err("Die Probe-Nachricht kam nicht durch (" + r + ").", 502);
    }

    // ---------- Turniere ----------
    case "tnew": {
      const sz = +b.sz, cls = +b.cls, fl = Array.isArray(b.fr) ? [...new Set(b.fr.map(String))] : [];
      if (!T_SIZES.includes(sz) || ![0, 1, 2].includes(cls) || fl.length < 1 || fl.length > sz - 1) return err("Dieses Turnier geht so nicht.");
      for (const f of fl) {
        if (!/^[a-f0-9]{32}$/.test(f) || f === id) return err("Dieses Turnier geht so nicht.");
        const a = await link(id, f), c = await link(f, id);
        if (!a || !c || a.st !== "ok" || c.st !== "ok") return err("Mit einigen bist du (noch) nicht befreundet.");
      }
      let act = 0;
      for (const bl of (await st.list({ prefix: "ti/" + id + "/" })).blobs) { const x = await st.get("t/" + bl.key.split("/")[2], { type: "json" }); if (x && !x.end && !x.del) act++; }
      if (act >= T_MAXACT) return err("Du bist schon in " + T_MAXACT + " laufenden Turnieren. Warte, bis eines fertig ist.");
      const now = tNow(), tid = now.toString(36) + randomInt(1e9).toString(36), lv = [];
      while (lv.length < 5) { const l = T_LVS[randomInt(T_LVS.length)]; if (!lv.includes(l)) lv.push(l); }
      const tr = lv.map(l => ({ lv: l, sd: LP_SEED + randomInt(1, 1000000) })), sl = [id, ...fl];
      while (sl.length < sz) sl.push(null);
      const nm = Array.isArray(b.nm) && b.nm.length === 4 && b.nm.every((k, j) => Number.isInteger(k) && k >= 0 && k < T_NM[j]) ? b.nm : undefined;
      const t = { id: tid, sz, cls, nm, at: now, sl, tr: sz === 8 ? [tr.slice(0, 3), [tr[3]], [tr[4]]] : [tr.slice(0, 3), [tr[3]]], ph: [] };
      await st.setJSON("t/" + tid, t);
      for (const d of sl) if (d) await st.setJSON("ti/" + d + "/" + tid, { at: now });
      await puNotify(st, fl, "tinv", tid);
      return ok({ t: tid });
    }
    case "tl": {
      const out = [], now = tNow();
      for (const bl of (await st.list({ prefix: "ti/" + id + "/" })).blobs) {
        const tid = bl.key.split("/")[2]; let t = await st.get("t/" + tid, { type: "json" });
        const me = t ? t.sl.indexOf(id) : -1;
        if (!t || me < 0 || t.del || (t.end && now - t.end > T_KEEP)) { await st.delete(bl.key); continue; }
        const A = await tAdvance(st, t, id); t = A.t;
        let act = "wait";
        if (!t.start) act = me === 0 ? "wait0" : (t.acc || {})[me] === 1 ? "wait" : "inv";
        else if (!t.hu.includes(me)) { await st.delete(bl.key); continue; }
        else if (t.end) act = "end";
        else { const i = tCur(t), need = tNeed(t, i, A.R); act = !need.includes(me) ? "out" : tDone(t, i, A.R[i][me]) ? "wait" : "play"; }
        const i = tCur(t);
        out.push({ id: tid, sz: t.sz, cls: t.cls, nm: t.nm || null, at: t.at, act, ph: i, dl: !t.start ? t.at + DAY : t.end ? 0 : t.ph[i] + DAY, end: t.end || 0, rank: t.end ? tRank(t, A.R).indexOf(me) : -1, by: me === 0, from: t.sl[0] });
      }
      out.sort((a, b) => b.at - a.at);
      return ok({ l: out.slice(0, 12), now });
    }
    case "tget": case "tans": case "tgo": case "tdel": case "tshot": case "tgh": {
      const tid = String(b.t || ""); if (!TID_RE.test(tid)) return err("Turnier nicht gefunden.");
      let t = await st.get("t/" + tid, { type: "json" }); const me = t ? t.sl.indexOf(id) : -1;
      if (!t || me < 0 || t.del) return err("Turnier nicht gefunden.");
      if (b.a === "tans") {
        if (me < 1 || t.start) return err("Diese Einladung gibt es nicht mehr.");
        const v = b.v ? 1 : 0; await st.setJSON("ta/" + tid + "/" + me, { v, at: tNow() });
        if (!v) await st.delete("ti/" + id + "/" + tid);
        await tAdvance(st, t, id); return ok({});
      }
      if (b.a === "tgo" || b.a === "tdel") {
        if (me !== 0 || t.start) return err("Das Turnier läuft schon.");
        if (b.a === "tdel") { t.del = 1; await st.setJSON("t/" + tid, t); await st.delete("ti/" + id + "/" + tid); return ok({}); }
        t.at = tNow() - DAY - 1; await st.setJSON("t/" + tid, t);   // gilt wie „Zeit abgelaufen“: fehlende Plätze fahren Computer
      }
      const A = await tAdvance(st, t, id); t = A.t;
      if (b.a === "tgh") {
        const i = +b.i, s = +b.s, k = +b.k;
        if (!Number.isInteger(i) || !Number.isInteger(s) || !Number.isInteger(k) || !t.hu || !t.hu.includes(s) || i < 0 || i >= t.ph.length) return ok({});
        const v = await st.get("tr/" + tid + "/" + i + "/" + s, { type: "json" }), g = v && v.g && v.g[k];
        return ok(g ? { d: g.d, y: g.y, z: g.z } : {});
      }
      if (b.a === "tshot") {
        const i = tCur(t);
        if (i < 0 || +b.i !== i || tNow() > t.ph[i] + DAY) return err("Diese Runde ist schon vorbei.");
        if (!tNeed(t, i, A.R).includes(me)) return err("Du fährst in dieser Runde nicht mit.");
        const key = "tr/" + tid + "/" + i + "/" + me, v = (await st.get(key, { type: "json" })) || { s: [], g: [] }, k = b.k, r = b.r;
        if (!Number.isInteger(k) || k < 0 || k >= tTracks(t, i) || !Number.isInteger(r) || r < 0 || r >= T_SHOTS) return err("Dieser Schuss ist ungültig.");
        for (let j = 0; j < k; j++) if (!v.s[j] || v.s[j].length < T_SHOTS) return err("Erst die vorige Strecke fertig fahren.");
        const a = v.s[k] || (v.s[k] = []);
        if (CAR_RE.test(String(b.c || ""))) v.c = String(b.c);
        if (b.pre) { if (r !== a.length) return ok({ n: a.length }); a.push(0); v.p = [k, r]; await st.setJSON(key, v); return ok({ n: a.length }); }
        const d = b.d, y = String(b.y || ""), z = String(b.z || "");
        if (typeof d !== "number" || !(d >= 0 && d < 1e5) || (y && !SEQ_RE.test(y)) || (z && !SEQ_RE.test(z))) return err("Dieser Schuss ist ungültig.");
        if (v.p && v.p[0] === k && v.p[1] === r) { a[r] = r1(d); v.p = null; }
        else if (r === a.length) { a.push(r1(d)); v.p = null; }
        else return ok({ n: a.length });
        if (y && z && (!v.g[k] || d > v.g[k].d)) v.g[k] = { d: r1(d), y, z };
        await st.setJSON(key, v);
        const B = await tAdvance(st, t, id);
        return ok({ n: a.length, v: await tView(st, B.t, B.R, id) });
      }
      return ok(await tView(st, t, A.R, id));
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
      await st.setJSON("m/" + mid, { id: mid, a: id, b: other, lv, sd: LP_SEED + randomInt(1, 1000000), rounds, st: "inv", at: now, exp: now + INV_TIME, ca: c });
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
        mine.s.push(Object.assign({ d: Math.round(d * 10) / 10, y, z }, b.h === 1 ? { h: 1 } : {})); await st.setJSON(shotsKey(side), mine);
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
