// Offline-Speicher: Spiel einmal laden, danach läuft es auch ohne Internet.
// Neue Versionen werden im Hintergrund geholt. Die Seite fragt nach der Version und lädt sich im Menü selbst neu (tools/update.js).
const BUILD = "v106-36b96b0f8c", CACHE = "gummiflitzer-" + BUILD;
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
