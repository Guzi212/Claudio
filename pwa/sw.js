// 极简 service worker：只缓存壳层（HTML/CSS/JS），不缓存音频和 /api/*
const CACHE = 'claudio-shell-v54';
const SHELL_DIGEST = 'b4ec6fe4f5986c7f';
const SHELL = [
  '/', '/index.html', '/app.js', '/session-url.js', '/theme-store.js', '/host-mood.js', '/volume-memory.js', '/client-id.js', '/leader-claim.js', '/mobile-mode.js', '/media-session.js', '/styles.css', '/styles-pixel.css', '/manifest.json', '/icon.svg',
  '/assets/ink/landscape-wide.webp', '/assets/ink/landscape-tall.webp', '/assets/ink/paper.webp',
  '/assets/ink/cover.webp', '/assets/ink/grokbot.webp', '/assets/ink/icon-512.png',
  '/assets/brand/mark-ink.svg', '/assets/brand/mark-pixel.png', '/assets/brand/mark-pixel@2x.png', '/assets/brand/mark-pixel@3x.png',
  '/assets/brand/icon-pixel-192.png', '/assets/brand/icon-pixel-512.png',
  '/assets/pixel/host-listen.webp', '/assets/pixel/host-overwhelmed.webp', '/assets/pixel/host-conductor.webp',
  '/assets/pixel/host-thumbsup.webp', '/assets/pixel/host-wave.webp', '/assets/pixel/host-head.webp',
  '/external-playback.js', '/runtime-sync.js', '/playback-recovery.js', '/player-mode.js', '/wait-keepalive.js',
  '/player-quality.js', '/player-telemetry.js', '/player-host.js', '/player-standalone.js',
  '/views/ui.js', '/views/player.js', '/views/playlists.js', '/views/profile.js', '/views/settings.js',
  '/components/lyrics.js',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) return;
  if (url.searchParams.has('token')) {
    e.respondWith(fetch(e.request));
    return;
  }
  if (e.request.method !== 'GET') return;

  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok && SHELL.includes(url.pathname)) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
      }
      return res;
    }).catch(() => caches.match(e.request))
  );
});
