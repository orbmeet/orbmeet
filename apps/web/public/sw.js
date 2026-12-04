// Replaces the retired Workbox service worker: clears legacy caches and
// unregisters itself so browsers fall back cleanly to standard HTTP caching.
self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.map((name) => caches.delete(name))))
      .catch(() => undefined)
      .then(() => self.registration.unregister()),
  );
});
