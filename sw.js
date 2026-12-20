/* Kuro 网页漫画阅读器 — 离线缓存。改动 index.html 后把 V 的数字加 1,可强制更新。 */
const V = 'kuro-v1';
const CORE = [
  './', './index.html', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png',
  './vendor/jszip.min.js', './vendor/pdf.min.js', './vendor/pdf.worker.min.js'
];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c =>
    Promise.all(CORE.map(u => c.add(new Request(u, {cache: 'reload'})).catch(() => {})))
  ).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin !== location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(V);
    const hit = await c.match(r, {ignoreSearch: true});
    /* 有缓存就立刻用,同时在后台更新(下次打开即是新版) */
    const net = fetch(r).then(res => {
      if (res && res.ok && res.type === 'basic') c.put(r, res.clone());
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(net); return hit; }
    const res = await net;
    if (res) return res;
    if (r.mode === 'navigate') {
      const idx = await c.match('./index.html');
      if (idx) return idx;
    }
    return new Response('离线,且这个文件还没有缓存。', {status: 503});
  })());
});
