// rev: rc.7-pilot-hardening
const CACHE_NAME = "xylokiln-app-v1.0.0-rc.7";
const ASSETS = [
  "./",
  "./index.html",
  "./app.css",
  "./app.js",
  "./db.js",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-512-maskable.png",
  "./apple-touch-icon.png",
  "./manifest.webmanifest",
  "./core/index.js",
  "./core/psychrometrics.js",
  "./core/emc.js",
  "./core/economics.js",
  "./core/shrinkage.js",
  "./core/scheduler.js",
  "./core/kiln_balance.js",
  "./core/pilot.js",
  "./packs/xylokiln_usda_base_v1.json",
  "./packs/xylokiln_usda_base_v1.sig.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(
      ASSETS.map(async (url) => {
        const resp = await fetch(new Request(url, { cache: "reload" }));
        if (!resp.ok) throw new Error(`Precache failed: ${url} (${resp.status})`);
        await cache.put(url, resp);
      })
    );
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((resp) => {
        if (resp && resp.status === 200 && resp.type === "basic") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
        }
        return resp;
      });
    })
  );
});
