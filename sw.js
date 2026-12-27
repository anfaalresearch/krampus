// Registration is opt-in. The browser keeps an updated worker waiting until the
// last window on the old release closes. Never skipWaiting during a battle.
importScripts('offline-files.js');
const { version, files } = KRAMPUS_FILES;
const scope = self.registration.scope;
const prefix = 'krampus:' + scope + ':';
const cacheName = prefix + version;
const urls = new Map(Object.keys(files).map(path => [new URL(path, scope).href, path]));

let percent = 0;

async function download() {
  const cache = await caches.open(cacheName);
  const present = new Set((await cache.keys()).map(r => r.url));
  let count = 0;
  const pending = [...urls].filter(([url]) => !present.has(url));
  const total = pending.length;
  // Bound parallel requests and let in-flight writes finish before cleanup.
  let failure;
  async function next() {
    while (!failure && pending.length) {
      const [url, path] = pending.pop();
      try {
        const response = await fetch(url, {
          cache: 'no-store', redirect: 'error', integrity: 'sha256-' + files[path]
        });
        if (response.status !== 200) throw Error(path);
        await cache.put(url, response);
        if (++count % 10 === 0 || count === total) {
          // Include tabs opened after the download began, even before activation.
          const clients = await self.clients.matchAll({ includeUncontrolled: true });
          percent = Math.floor(count * 100 / total);
          for (const client of clients) {
            const page = client.url.split(/[?#]/)[0];
            if (page === scope || page === scope + 'index.html') {
              client.postMessage({ krampusProgress: percent });
            }
          }
        }
      } catch (error) { failure = error; }
    }
  }
  await Promise.all(Array.from({ length: 6 }, next));
  if (failure) throw failure;
  const saved = new Set((await cache.keys()).map(r => r.url));
  if ([...urls.keys()].some(url => !saved.has(url))) throw Error('Incomplete game download');
}

self.addEventListener('install', event => {
  event.waitUntil(download().catch(async error => {
    await caches.delete(cacheName);
    throw error; // reject install, preserving the active worker and its cache
  }));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'progress') event.source?.postMessage({ krampusProgress: percent });
  if (event.data === 'repair') {
    event.waitUntil(download().then(() => event.ports[0].postMessage(true), () => event.ports[0].postMessage(false)));
  }
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (request.mode === 'navigate') {
    url.search = '';
    if (url.href === scope) url.pathname += 'index.html';
  }
  // Serve the exact inventory embedded in this worker, even while an update waits.
  if (url.href === scope + 'offline-files.js') {
    event.respondWith(new Response('self.KRAMPUS_FILES = ' + JSON.stringify(KRAMPUS_FILES) + ';',
      { headers: { 'Content-Type': 'text/javascript' } }));
  } else if (urls.has(url.href)) {
    event.respondWith(caches.match(url.href, { cacheName }).catch(() => null).then(hit => hit || fetch(request)));
  }
});
