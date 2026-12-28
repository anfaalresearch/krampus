// Opt-in installation. Let the browser wait for old game tabs to close before activation.
importScripts('offline-files.js');
const { version, files } = KRAMPUS_FILES;
const scope = self.registration.scope;
const prefix = 'krampus:' + scope + ':';
const cacheName = prefix + version;
const urls = new Map(Object.keys(files).map(path => [new URL(path, scope).href, path]));
const isGame = client => [scope, scope + 'index.html'].includes(client.url.split(/[?#]/)[0]);
const gameTabs = async () => (await self.clients.matchAll({ includeUncontrolled: true })).filter(isGame);
let percent = 0;

// A matching URL alone cannot establish that the stored bytes are still good.
async function verified(response, hash) {
  if (response?.status !== 200) return false;
  try {
    const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
    return btoa(String.fromCharCode(...new Uint8Array(digest))) === hash;
  } catch { return false; }
}

async function syncFiles(mode) {
  const cache = await caches.open(cacheName);
  const install = mode === 'install';
  let source = cache;
  if (install) {
    const old = (await caches.keys()).find(key => key.startsWith(prefix) && key !== cacheName);
    source = old ? await caches.open(old) : null;
  }
  const pending = [...urls];
  let failure, damaged = false, count = 0;
  percent = 0;
  async function next() {
    while (!failure && !damaged && pending.length) {
      const [url, path] = pending.pop();
      try {
        const hit = await source?.match(url);
        if (await verified(install ? hit?.clone() : hit, files[path])) {
          if (install) await cache.put(url, hit);
        } else if (mode === 'check') {
          damaged = true;
          return;
        } else {
          const response = await fetch(url, {
            cache: 'no-store', redirect: 'error', integrity: 'sha256-' + files[path],
            signal: AbortSignal.timeout(15000)
          });
          if (response.status !== 200) throw Error(path);
          await cache.put(url, response);
        }
        if (mode !== 'check' && (++count % 10 === 0 || count === urls.size)) {
          percent = Math.floor(count * 100 / urls.size);
          for (const tab of await gameTabs()) tab.postMessage({ krampusProgress: percent });
        }
      } catch (error) { failure = error; }
    }
  }
  // Bound memory and wait for in-flight writes before discarding a failed install.
  await Promise.all(Array.from({ length: 6 }, next));
  if (failure) throw failure;
  return !damaged;
}

self.addEventListener('install', event => {
  event.waitUntil(syncFiles('install').catch(async error => {
    await caches.delete(cacheName);
    throw error;
  }));
});

async function clearCaches(keep) {
  for (const key of await caches.keys()) {
    if (key.startsWith(prefix) && key !== keep) await caches.delete(key);
  }
}

self.addEventListener('activate', event => {
  event.waitUntil(Promise.all([self.clients.claim(), clearCaches(cacheName)]));
});

async function removeDownload(caller) {
  const tabs = await gameTabs();
  if (self.registration.installing || tabs.some(tab => tab.id !== caller)) return 'busy';
  await clearCaches();
  await self.registration.unregister();
  return true;
}

// Tabs share a worker. Coalesce identical requests and never remove during a write.
let work, operation;
async function manage(task, caller) {
  while (work) {
    if (operation === 'remove' || task === 'remove') return 'busy';
    if (operation === 'repair' || operation === task) return work;
    await work; // A repair may follow an existing check.
  }
  operation = task;
  work = task === 'remove' ? removeDownload(caller) : syncFiles(task);
  try { return await work; }
  finally { work = null; }
}

self.addEventListener('message', event => {
  if (!event.source || !isGame(event.source)) return;
  if (event.data === 'progress') event.source.postMessage({ krampusProgress: percent });
  if (!event.ports.length || !['check', 'repair', 'remove'].includes(event.data)) return;
  const reply = result => event.ports[0].postMessage(result);
  event.waitUntil(manage(event.data, event.source.id).then(reply, () => reply('error')));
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
    const path = urls.get(url.href);
    event.respondWith(caches.match(url.href, { cacheName }).catch(() => null).then(async hit => {
      // A broken entry point must not prevent reaching the repair button online.
      if (hit && (path.startsWith('assets/') || await verified(hit.clone(), files[path]))) return hit;
      return fetch(request);
    }));
  }
});
