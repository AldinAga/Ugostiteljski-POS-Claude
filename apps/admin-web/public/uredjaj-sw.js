// Serves the device start page (/uredjaj) when the internet is down, so a till that already
// knows its gateway can still boot. Only that page and its static assets are cached; the API
// (/api/backend) and every other route go straight to the network untouched.
const CACHE = 'uredjaj-v1';
const PAGE = '/uredjaj';
// With the router's uplink unplugged, Wi-Fi stays up and a request can hang for a minute
// instead of failing, so the network gets this long before the cache answers.
const NETWORK_TIMEOUT_MS = 3000;

function withTimeout(promise) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), NETWORK_TIMEOUT_MS);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // The assets the page was first loaded with predate this worker, so they never pass
      // through the fetch handler. Read them off the page HTML so the very first offline
      // start works too.
      const res = await fetch(PAGE, { cache: 'reload' });
      if (!res.ok) throw new Error('status ' + res.status);
      const html = await res.clone().text();
      await cache.put(PAGE, res);
      const assets = new Set(html.match(/\/_next\/static\/[^"'\\\s)<>]+/g) || []);
      await Promise.all(
        [...assets].map((a) =>
          fetch(a)
            .then((r) => (r.ok ? cache.put(a, r) : undefined))
            .catch(() => undefined)
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  const isPage = event.request.mode === 'navigate' && url.pathname.replace(/\/$/, '') === PAGE;
  const isAsset = url.pathname.startsWith('/_next/static/');
  if (!isPage && !isAsset) return;
  const key = isPage ? PAGE : url.pathname;

  // Network first, so a fixed page reaches the device; the cache answers on timeout, network
  // error or a non-2xx response.
  event.respondWith(
    withTimeout(fetch(event.request))
      .then((res) => {
        if (!res.ok) throw new Error('status ' + res.status);
        const copy = res.clone();
        // waitUntil keeps the worker alive until the copy is stored, so a quick kill cannot drop it.
        event.waitUntil(caches.open(CACHE).then((c) => c.put(key, copy)));
        return res;
      })
      .catch(() => caches.match(key).then((hit) => hit || Promise.reject(new Error('not cached'))))
  );
});
