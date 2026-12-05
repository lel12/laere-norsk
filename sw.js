/* Service Worker for LÆRE NORSK v1.2.6 — Instant <1s Updates + Persistent Offline Audio Cache.
 * Architecture:
 * - APP_CACHE (`laere-norsk-app-v1.2.6`): ONLY the 9 tiny core files (~50 KB), fetched fresh in `install` -> immediate skipWaiting()!
 * - AUDIO_CACHE (`laere-norsk-audio-v1`): Permanent 300-MP3 audio cache, NEVER wiped on UI updates!
 * - On upgrade from legacy `laere-norsk-v1.x` caches, existing MP3s are migrated locally (0 network!) before deleting legacy caches.
 * - Missing MP3s are fetched resumingly ONLY via page `FILL_MISSING_AUDIO` message after load, never blocking install/activate.
 * - Strictly same-origin GET requests only + Android Chrome Range-request MP3 support.
 */
const APP_CACHE_PREFIX = "laere-norsk-app-";
const LEGACY_CACHE_PREFIX = "laere-norsk-v";
const APP_CACHE = "laere-norsk-app-v1.2.7";
const AUDIO_CACHE = "laere-norsk-audio-v1";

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

let fillingAudio = false;

async function notifyClients(msg) {
  const clients = await self.clients.matchAll({ includeUncontrolled: true });
  for (const c of clients) {
    c.postMessage(msg);
  }
}

self.addEventListener("install", (event) => {
  // Fast <1s install: cache ONLY the 9 tiny core files fresh, NEVER block on 300 MP3s!
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    await Promise.all(
      CORE_ASSETS.map(async (u) => {
        const resp = await fetch(new Request(u, { cache: "reload" }));
        if (!resp || !resp.ok) throw new Error(`Core precache failed: ${u}`);
        await cache.put(u, resp);
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const audioCache = await caches.open(AUDIO_CACHE);

    // Migrate any already-cached MP3s locally from legacy single-cache versions (ZERO network!)
    for (const k of keys) {
      if (k.startsWith(LEGACY_CACHE_PREFIX)) {
        try {
          const oldCache = await caches.open(k);
          const reqs = await oldCache.keys();
          for (const req of reqs) {
            if (req.url.endsWith(".mp3")) {
              const already = await audioCache.match(req, { ignoreSearch: true });
              if (!already) {
                const resp = await oldCache.match(req);
                if (resp) await audioCache.put(req, resp);
              }
            }
          }
        } catch {}
      }
    }

    // Delete ONLY old app caches & legacy caches — NEVER touch AUDIO_CACHE or unrelated origin caches!
    await Promise.all(
      keys
        .filter((k) =>
          (k.startsWith(APP_CACHE_PREFIX) && k !== APP_CACHE) ||
          k.startsWith(LEGACY_CACHE_PREFIX)
        )
        .map((k) => caches.delete(k))
    );
    await self.clients.claim();
  })());
});

async function fillMissingAudio() {
  if (fillingAudio) return;
  fillingAudio = true;
  try {
    const appCache = await caches.open(APP_CACHE);
    let res = await appCache.match("./words.json", { ignoreSearch: true });
    if (!res) res = await fetch("./words.json");
    if (!res || !res.ok) return;
    const data = await res.json();

    const audioUrls = [];
    for (const w of data.words || []) {
      audioUrls.push(`./audio/${w.id}_word.mp3`);
      audioUrls.push(`./audio/${w.id}_sent.mp3`);
    }
    const total = audioUrls.length;
    if (!total) return;

    const audioCache = await caches.open(AUDIO_CACHE);
    const missing = [];
    let done = 0;
    for (const u of audioUrls) {
      const hit = await audioCache.match(u, { ignoreSearch: true });
      if (hit) done += 1;
      else missing.push(u);
    }

    if (missing.length === 0) {
      await notifyClients({ type: "CACHE_READY", done, total });
      return;
    }

    await notifyClients({ type: "CACHE_PROGRESS", done, total });
    for (let i = 0; i < missing.length; i += 4) {
      const batch = missing.slice(i, i + 4);
      await Promise.all(
        batch.map(async (u) => {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const resp = await fetch(u);
              if (resp && resp.ok && resp.status === 200 && resp.type === "basic") {
                await audioCache.put(u, resp);
                done += 1;
                return;
              }
              if (resp && (resp.status === 429 || resp.status === 503)) {
                await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
                continue;
              }
              return;
            } catch {
              return;
            }
          }
        })
      );
      await notifyClients({ type: "CACHE_PROGRESS", done, total });
    }
    if (done >= total) {
      await notifyClients({ type: "CACHE_READY", done, total });
    }
  } catch {
    // Offline or interrupted — cleanly resumes next time app opens!
  } finally {
    fillingAudio = false;
  }
}

self.addEventListener("message", (event) => {
  const d = event.data || {};
  if (d.type === "FILL_MISSING_AUDIO") {
    event.waitUntil(fillMissingAudio());
  }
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

  if (reqUrl.pathname.endsWith(".mp3")) {
    event.respondWith((async () => {
      const audioCache = await caches.open(AUDIO_CACHE);
      const cached = await audioCache.match(event.request, { ignoreSearch: true });
      if (cached) return serveAudioWithRange(event.request, cached);
      try {
        const net = await fetch(event.request);
        if (net && net.ok && net.status === 200 && net.type === "basic") {
          await audioCache.put(event.request, net.clone());
        }
        return net;
      } catch {
        return new Response(null, { status: 503 });
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const appCache = await caches.open(APP_CACHE);
    const cached = await appCache.match(event.request, { ignoreSearch: true });
    if (cached) return cached;
    try {
      const net = await fetch(event.request);
      if (net && net.ok && net.status === 200 && net.type === "basic") {
        appCache.put(event.request, net.clone());
      }
      return net;
    } catch {
      return appCache.match("./index.html");
    }
  })());
});
