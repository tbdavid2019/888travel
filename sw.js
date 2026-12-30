/* Travel - service worker. Network-first for everything, cache fallback for
   offline. The app lives at /app; the marketing site is /. The sync API
   (/trips, /sync) is never cached. */
const CACHE = "travel-v10";
const OFFLINE_CACHE = "travel-offline-v1";
const SHELL = ["/app", "/manifest.webmanifest", "/icon-180.png", "/icon-192.png", "/icon-512.png"];
const CACHEABLE_PATHS = new Set([
  "/", "/index.html", "/app", "/app.html", "/manifest.webmanifest",
  "/favicon.ico", "/favicon.svg", "/favicon-16x16.png", "/favicon-32x32.png",
  "/icon-180.png", "/icon-192.png", "/icon-512.png", "/og-888travel.png", "/robots.txt", "/sitemap.xml"
]);

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => (k === CACHE || k === OFFLINE_CACHE ? null : caches.delete(k))))));
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const p = url.pathname;
  const isAppShell = CACHEABLE_PATHS.has(p) || p.startsWith("/app/") || p.startsWith("/screenshots/");
  const isSharePage = /^\/t\/[a-f0-9]{32}\/?$/.test(p);
  const isVaultAsset = /^\/files\/[a-zA-Z0-9_-]+\/?$/.test(p) || /^\/t\/[a-f0-9]{32}\/files\/[a-zA-Z0-9_-]+\/?$/.test(p);
  if (!isAppShell && !isSharePage && !isVaultAsset) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        const cc = (res.headers.get("Cache-Control") || "").toLowerCase();
        if (res.ok && isAppShell && !cc.includes("no-store") && !cc.includes("private")) {
          const cp = res.clone();
          e.waitUntil(caches.open(CACHE).then((c) => c.put(req, cp)).catch(() => {}));
        } else if ((isSharePage || isVaultAsset) && (res.status === 404 || res.status === 410)) {
          e.waitUntil(Promise.all([
            caches.open(CACHE).then((c) => c.delete(req, { ignoreSearch: true })).catch(() => {}),
            caches.open(OFFLINE_CACHE).then((c) => c.delete(req, { ignoreSearch: true })).catch(() => {})
          ]));
        }
        return res;
      })
      .catch(() => caches.match(req, isSharePage ? { ignoreSearch: true } : undefined)
        .then((m) => m || (req.mode === "navigate" && isAppShell ? caches.match("/app") : Response.error())))
  );
});
