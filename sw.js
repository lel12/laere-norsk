/* Service Worker for LÆRE NORSK — 100% Offline Cache with Android Chrome Range-Request MP3 Support.
 * Security hardening (v1.2.2):
 * - Strictly same-origin GET requests only (never intercepts or caches external sites like Google Translate).
 * - Only cleans up caches belonging to `laere-norsk-*` so other apps on the same origin are never touched.
 */
const CACHE_PREFIX = "laere-norsk-";
const CACHE_NAME = "laere-norsk-v1.2.2";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./scheduler.js",
  "./app.js",
  "./manifest.json",
  "./words.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

async function notifyClients(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const c of clients) {
    c.postMessage(msg);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_ASSETS);

    try {
      const res = await fetch("./words.json");
      const data = await res.json();
      const audioUrls = [];
      for (const w of data.words || []) {
        audioUrls.push(`./audio/${w.id}_word.mp3`);
        audioUrls.push(`./audio/${w.id}_sent.mp3`);
      }
      let done = 0;
      const total = audioUrls.length;
      for (let i = 0; i < total; i += 8) {
        const batch = audioUrls.slice(i, i + 8);
        await Promise.all(batch.map(async (u) => {
          try {
            const resp = await fetch(u);
            if (resp && resp.ok) {
              await cache.put(u, resp);
              done += 1;
            }
          } catch {}
        }));
        await notifyClients({ type: "CACHE_PROGRESS", done, total });
      }
      if (done >= total) {
        await notifyClients({ type: "CACHE_READY", done, total });
      }
    } catch {}
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

async function serveAudioWithRange(request, cachedResponse) {
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader) return cachedResponse;

  const buf = await cachedResponse.arrayBuffer();
  const total = buf.byteLength;
  const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
  if (!m) return cachedResponse;

  const start = parseInt(m[1], 10);
  const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
  if (start >= total || start > end) {
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
  }
  const chunk = buf.slice(start, end + 1);
  return new Response(chunk, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": cachedResponse.headers.get("Content-Type") || "audio/mpeg",
      "Content-Length": String(chunk.byteLength),
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Accept-Ranges": "bytes",
    },
  });
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(event.request, { ignoreSearch: true });
    if (cached) {
      if (reqUrl.pathname.endsWith(".mp3")) {
        return serveAudioWithRange(event.request, cached);
      }
      return cached;
    }
    try {
      const net = await fetch(event.request);
      if (net && net.ok && net.status === 200 && net.type === "basic") {
        cache.put(event.request, net.clone());
      }
      return net;
    } catch {
      return cache.match("./index.html");
    }
  })());
});
