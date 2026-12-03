const CACHE_NAME = 'campusstream-pwa-v1';
const SHELL_URLS = [
  '/mobile/',
  '/mobile/index.html',
  '/mobile/styles.css',
  '/mobile/mobile_app.js',
  '/mobile/touch_controller.js',
  '/mobile/toolbar.js',
  '/mobile/pairing_ui.js',
  '/mobile/manifest.webmanifest',
  '/mobile/icon.svg',
  '/shared/protocol_browser.js',
  '/shared/annexb.js',
  '/shared/video_worker.js',
  '/shared/video_fallback.js',
  '/shared/pcm_worklet.js',
  '/shared/audio_player.js',
  '/shared/ime_bridge.js',
  '/shared/hud.js',
  '/shared/stream_client.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_URLS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache dynamic API, CA download, or WebSocket endpoints
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/ca.crt' ||
    url.pathname === '/ws' ||
    url.pathname === '/healthz'
  ) {
    return;
  }

  if (
    url.pathname === '/' ||
    url.pathname.startsWith('/mobile/') ||
    url.pathname.startsWith('/shared/')
  ) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});
