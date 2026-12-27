// Воск ASMR: works offline. The page is taken from the network when there is one (so updates arrive), otherwise from the cache.
const CACHE = 'wax-asmr-v1';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; /* v330: a bad answer (404 while a deploy is broken) is shown but not kept, so offline still gets the last good copy */ }).catch(() => caches.match(e.request).then(r => r || caches.match('index.html'))));
});
// v299: pushes. Firebase sends {data:{title, body, tag}}; when the game is open in front it shows everything itself, so nothing is shown then
// v308: chat lines pile up in ONE notification: the last 3 lines (the newest at the bottom), the title shows how many came in total. They are handled one after another so that lines arriving together do not overwrite each other.
let pushChain = Promise.resolve();
self.addEventListener('push', e => {
  let p = {}; try { p = e.data ? e.data.json() : {}; } catch (x) { }
  const d = p.data || p.notification || p || {};
  const job = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    if (cs.some(c => c.visibilityState === 'visible')) return;
    const opt = { body: d.body || '', icon: 'icon-192.png', badge: 'badge-96.png', tag: d.tag || undefined, renotify: !!d.tag };
    if (d.tag !== 'chat') return self.registration.showNotification(d.title || 'Воск ASMR', opt);
    return self.registration.getNotifications({ tag: 'chat' }).then(old => {
      const prev = (old[0] && old[0].data) || {}, lines = (prev.lines || []).slice();
      lines.push({ n: String(d.title || '').replace(/^💬\s*/, ''), t: d.body || '' }); while (lines.length > 3) lines.shift();
      const cnt = (prev.cnt || 0) + 1, same = lines.every(l => l.n === lines[0].n);
      // Android can flatten newlines in the collapsed view; prefix every sender in a mixed chat.
      opt.body = lines.map(l => same ? l.t : '· ' + l.n + ': ' + l.t).join('\n'); opt.data = { lines, cnt };
      return self.registration.showNotification('💬 ' + (same ? lines[0].n : 'Чат') + (cnt > 1 ? ' (' + cnt + ')' : ''), opt);
    });
  });
  pushChain = pushChain.then(job, job);
  e.waitUntil(pushChain);
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => { for (const c of cs) { if ('focus' in c) return c.focus(); } return self.clients.openWindow('./'); }));
});
