// Offline-Speicher: Spiel einmal laden, danach läuft es auch ohne Internet.
// Neue Versionen werden im Hintergrund geholt. Die Seite fragt nach der Version und lädt sich im Menü selbst neu (tools/update.js).
const BUILD = "v108-331fcee9d1", CACHE = "gummiflitzer-" + BUILD;
const FILES = ["./manifest.webmanifest", "./icon-180.png", "./icon-192.png", "./icon-512.png"];
self.addEventListener("install", e => { e.waitUntil((async () => {
  const fresh = u => new Request(u, { cache: "no-cache" });
  const res = await fetch(fresh("./"));
  // Nur eine vollständige, passende Seite speichern. Sonst bleibt die alte Version, der nächste Versuch kommt von selbst.
  if (!res.ok || !(await res.clone().text()).includes(BUILD)) throw new Error("Seite passt nicht zur Version");
  const c = await caches.open(CACHE);
  await c.put("./index.html", res.clone()); await c.put("./", res);
  await c.addAll(FILES.map(fresh));
  await self.skipWaiting();
})()); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("message", e => { if (e.data === "version" && e.ports[0]) e.ports[0].postMessage(BUILD); });
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req, { ignoreSearch: true });
    // Die Seite selbst ändert sich nur mit einem neuen Service-Worker
    if (hit && new URL(req.url).origin === location.origin) return hit;
    const net = fetch(req).then(res => { if (res && (res.ok || res.type === "opaque")) c.put(req, res.clone()); return res; }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    return res || (req.mode === "navigate" ? c.match("./index.html") : Response.error());
  }));
});

// ---------- Push-Nachrichten ----------
// Der Server schickt nur die Art (k). Die Texte stehen fest hier, Namen kommen nicht vor.
const PUSH = {
  tinv: ["🏆 Einladung zum Turnier", "Du wurdest zu einem Turnier eingeladen! Machst du mit?"],
  turn: ["🏁 Du bist dran!", "In deinem Turnier läuft eine neue Runde. Du hast einen Tag Zeit."],
  duel: ["⚔️ Neue Herausforderung", "Ein Freund fordert dich heraus. Fährst du weiter?"],
  trade: ["🎴 Sticker-Tausch", "Ein Freund möchte einen Sticker mit dir tauschen."],
  test: ["🔔 Es klappt!", "So sehen Nachrichten vom Gummibandflitzer aus."],
};
self.addEventListener("push", e => { e.waitUntil((async () => {
  let k = ""; try { k = e.data.json().k; } catch { }
  const open = (await self.clients.matchAll({ type: "window", includeUncontrolled: true })).filter(c => c.visibilityState === "visible");
  for (const c of open) c.postMessage({ push: k });
  // Wer gerade spielt, sieht es im Spiel. Apple verlangt trotzdem immer eine sichtbare Nachricht.
  if (open.length && k !== "test" && !/iPhone|iPad|Macintosh/.test(navigator.userAgent)) return;
  const [title, body] = PUSH[k] || ["Crazy Gummibandflitzer", "Im Spiel wartet etwas Neues auf dich!"];
  await self.registration.showNotification(title, { body, tag: "gf-" + k, renotify: true, icon: "icon-192.png", lang: "de", data: { k } });
})()); });
self.addEventListener("notificationclick", e => { e.notification.close(); e.waitUntil((async () => {
  const k = (e.notification.data || {}).k || "", c = (await self.clients.matchAll({ type: "window", includeUncontrolled: true }))[0];
  if (c) { c.postMessage({ push: k, open: 1 }); try { await c.focus(); return; } catch { } }
  await self.clients.openWindow("./?p=" + k);
})()); });
