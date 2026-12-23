/* Kuro 网页漫画阅读器 — 离线缓存。改动 index.html 后把 V 的数字加 1,可强制更新。 */
const V = 'kuro-v18';
const CORE = [
  './', './style.css', './app.js', './sw-register.js', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png',
  './vendor/jszip.min.js', './vendor/pdf.min.js', './vendor/pdf.worker.min.js', './vendor/archive-worker.js', './vendor/unrar-worker.js'
];
/* 经过重定向的响应不能直接给页面用(Chrome 会报错),所以存之前先复制成普通响应 */
async function clean(res) {
  if (!res.redirected && res.type !== 'opaqueredirect') return res;
  const b = await res.blob();
  return new Response(b, {status: 200, statusText: 'OK', headers: res.headers});
}
/* 用 ETag / Last-Modified / 长度判断文件有没有变,变了就通知页面显示“有新版本” */
const sig = r => r ? [r.headers.get('etag'), r.headers.get('last-modified'), r.headers.get('content-length')].join('|') : '';
async function notify() {
  const cs = await self.clients.matchAll({type: 'window'});
  cs.forEach(c => c.postMessage({type: 'UPDATED'}));
}
async function put(c, key, res) {
  if (!res || !res.ok) return;
  const cl = await clean(res);
  await c.put(key, cl.clone());
  if (key === './') await c.put('./index.html', cl);
}
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c =>
    Promise.all(CORE.map(async u => {
      try { await put(c, u, await fetch(new Request(u, {cache: 'reload'}))); } catch (_) {}
    }))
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
  const nav = r.mode === 'navigate';
  e.respondWith((async () => {
    const c = await caches.open(V);
    const key = nav ? './' : r;
    const hit = await c.match(key, {ignoreSearch: true});
    /* 有缓存就立刻用,同时在后台更新(下次打开即是新版) */
    const upd = fetch(nav ? new Request('./', {cache: 'no-cache'}) : r).then(async res => {
      if (res && res.ok && res.type === 'basic') {
        const changed = hit && sig(hit) !== '||' && sig(res) !== '||' && sig(hit) !== sig(res);
        await put(c, key, res.clone());
        if (changed) await notify();
      }
      return res;
    }).catch(() => null);
    if (hit) { e.waitUntil(upd); return hit; }
    const res = await upd;
    if (res) return res.ok ? clean(res) : res;
    return new Response('离线,且这个文件还没有缓存。', {status: 503});
  })());
});
