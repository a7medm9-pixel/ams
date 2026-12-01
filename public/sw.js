/* AS GROUP service worker — deliberately tiny.
 *
 * It exists so the portal can be installed on a phone and so an offline visitor sees a friendly page instead of a browser error.
 * It NEVER stores pages, API answers, tracking pages, order data, customer data or anything financial: navigations always go to the
 * network, and only fingerprinted build assets, fonts and the brand icons are cached. Everything else is left to the browser untouched.
 */
const VERSION = 'v1';
const STATIC_CACHE = `asg-static-${VERSION}`;
const OFFLINE_URL = '/offline.html';
const PRECACHE = [OFFLINE_URL, '/icon-192.png', '/fonts/cairo-400.woff2', '/fonts/cairo-600.woff2', '/fonts/cairo-700.woff2'];

const isStaticAsset = (url) => url.pathname.startsWith('/_next/static/') || url.pathname.startsWith('/fonts/') || /^\/(icon-(192|512|maskable-512)|apple-touch-icon)\.png$/.test(url.pathname);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(STATIC_CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('asg-') && k !== STATIC_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // pages: network only; the offline page is shown only when the network itself fails
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match(OFFLINE_URL).then((r) => r || Response.error())));
    return;
  }

  // static build assets: cache first (their names change whenever their content does)
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            const cc = res.headers.get('cache-control') || '';
            if (res.ok && res.type === 'basic' && !/no-store|private/i.test(cc) && !res.headers.has('set-cookie')) {
              const copy = res.clone();
              caches.open(STATIC_CACHE).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
  // anything else (API, RSC payloads, uploads, downloads …): not intercepted at all
});
