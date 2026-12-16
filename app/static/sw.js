/* Deckarr Lightweight Pass-Through Service Worker (PWA Desktop Window Support)
 * Intentionally never intercepts /api/ calls or Range-based FLAC audio streams,
 * ensuring zero interference with streaming playback and instant UI updates after rebuilds.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never touch API endpoints or audio/range requests
  if (url.pathname.startsWith("/api/") || req.headers.has("range")) return;
  event.respondWith(fetch(req));
});
