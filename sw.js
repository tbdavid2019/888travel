/* Travel - service worker. Network-first for everything, cache fallback for
   offline. The app lives at /app; the marketing site is /. The sync API
   (/trips, /sync) is never cached. */
const CACHE = "travel-v8";
const SHELL = ["/app", "/manifest.webmanifest", "/icon-180.png", "/icon-192.png", "/icon-512.png"];
const CACHEABLE_PATHS = new Set([
  "/", "/index.html", "/app", "/app.html", "/manifest.webmanifest",
  "/favicon.ico", "/favicon.svg", "/favicon-16x16.png", "/favicon-32x32.png",
  "/icon-180.png", "/icon-192.png", "/icon-512.png", "/og.png", "/robots.txt", "/sitemap.xml"
]);

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.map((k) => (k === CACHE ? null : caches.delete(k))))));
  self.clients.claim();
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // let cross-origin (Wikipedia, images, fonts) go straight to network
  if (!CACHEABLE_PATHS.has(url.pathname) && !url.pathname.startsWith("/screenshots/")) return; // allowlist only static shell & public assets; never cache private APIs/diagnostics
  e.respondWith(
    fetch(req)
      .then((res) => {
        const cc = (res.headers.get("Cache-Control") || "").toLowerCase();
        if (res.ok && !cc.includes("no-store") && !cc.includes("private")) {
          const cp = res.clone();
          e.waitUntil(caches.open(CACHE).then((c) => c.put(req, cp)).catch(() => {}));
        }
        return res;
      })
      .catch(() => caches.match(req).then((m) => m || (req.mode === "navigate" ? caches.match("/app") : Response.error())))
  );
});
