const V = 'mdc-v15';
const CORE = ['./', 'index.html', 'manifest.webmanifest', 'mech.webp', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png',
  ...Array.from({ length: 15 }, (_, i) => 'robots/r' + i + '.webp'), 'anat/front.webp', 'anat/front_g.webp', 'anat/back.webp', 'anat/back_g.webp',
  'idols/arnold.webp', 'idols/ronnie.webp', 'idols/dorian.webp', 'idols/cutler.webp', 'idols/cbum.webp', 'idols/holland.webp', 'idols/hemsworth.webp', 'idols/jackman.webp', 'idols/cavill.webp'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => Promise.all(CORE.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.hostname === 'api.anthropic.com') return;
  if (r.mode === 'navigate') {
    e.respondWith(fetch(r).then(res => { const cp = res.clone(); caches.open(V).then(c => c.put('index.html', cp)); return res; })
      .catch(() => caches.match('index.html')));
    return;
  }
  const ok = u.origin === location.origin || /(^|\.)fonts\.(googleapis|gstatic)\.com$|^cdnjs\.cloudflare\.com$/.test(u.hostname);
  if (!ok) return;
  e.respondWith(caches.match(r).then(m => m || fetch(r).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(V).then(c => c.put(r, cp)); }
    return res;
  })));
});
