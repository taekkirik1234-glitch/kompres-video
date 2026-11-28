// Service worker: simpan semua file situs di perangkat supaya cepat dan bisa dipakai offline.
// Ubah VERSION kalau file situs diperbarui supaya cache lama dibuang.
const VERSION = "v1";
const CACHE = "kompres-" + VERSION;
const SHELL = [
  "./",
  "index.html",
  "style.css",
  "app.js",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "vendor/ffmpeg/index.js",
  "vendor/ffmpeg/classes.js",
  "vendor/ffmpeg/const.js",
  "vendor/ffmpeg/errors.js",
  "vendor/ffmpeg/types.js",
  "vendor/ffmpeg/utils.js",
  "vendor/ffmpeg/worker.js",
  "vendor/core/ffmpeg-core.js"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith("kompres-") && k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const big = url.pathname.endsWith(".gz"); // mesin ffmpeg: cukup diunduh sekali

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (big && hit) return hit;

    const net = fetch(req).then((res) => {
      if (res && res.status === 200) cache.put(req, res.clone()).catch(() => {});
      return res;
    });
    if (hit) { net.catch(() => {}); return hit; } // pakai cache, perbarui di belakang layar
    try {
      return await net;
    } catch (err) {
      if (req.mode === "navigate") {
        const idx = await cache.match("index.html");
        if (idx) return idx;
      }
      throw err;
    }
  })());
});
