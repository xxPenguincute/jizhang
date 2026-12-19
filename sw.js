// 离线缓存：没网也能打开记账
const CACHE = 'jizhang-v2';
const FILES = [
  './',
  './index.html',
  './manifest.json',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(FILES).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 网络优先，失败回落到缓存，保证改版后能拿到新版
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // 只处理本站静态文件；GitHub API 等外部请求直接交给浏览器，不经过缓存
  let origin = '';
  try { origin = new URL(e.request.url).origin; } catch (err) { return; }
  if (origin !== self.location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then(resp => {
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        return resp;
      })
      .catch(() => caches.match(e.request).then(r => r || caches.match('./index.html')))
  );
});
