/*! LexDICOM Unified Cross-Origin Isolation + Offline PWA Service Worker v2 */
const CACHE_NAME = 'lexdicom-shell-v2';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

let coepCredentialless = false;

function withIsolationHeaders(response) {
  if (!response || response.status === 0) return response;
  const newHeaders = new Headers(response.headers);
  newHeaders.set('Cross-Origin-Embedder-Policy', coepCredentialless ? 'credentialless' : 'require-corp');
  newHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}

if (typeof window === 'undefined') {
  self.addEventListener('install', (event) => {
    event.waitUntil(
      caches
        .open(CACHE_NAME)
        .then((cache) => cache.addAll(CORE_ASSETS))
        .catch(() => {})
        .then(() => self.skipWaiting())
    );
  });

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
        .then(() => self.clients.claim())
    );
  });

  self.addEventListener('fetch', function (event) {
    const req = event.request;
    if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') {
      return;
    }
    if (req.method !== 'GET') return;

    event.respondWith(
      fetch(req)
        .then((response) => {
          if (response && response.status === 200 && req.url.startsWith(self.location.origin)) {
            const cacheClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, cacheClone)).catch(() => {});
          }
          return withIsolationHeaders(response);
        })
        .catch(() =>
          caches.match(req).then((cached) => (cached ? withIsolationHeaders(cached) : fetch(req)))
        )
    );
  });
} else {
  (() => {
    // Skip service worker registration inside native Tauri Windows desktop WebView
    if (window.__TAURI_INTERNALS__ || window.location.protocol === 'tauri:' || window.location.hostname === 'tauri.localhost') {
      return;
    }
    if ('serviceWorker' in navigator) {
      const scriptUrl = window.document.currentScript
        ? window.document.currentScript.src
        : new URL('./coi-serviceworker.js', window.location.href).href;

      navigator.serviceWorker.register(scriptUrl).then(
        (registration) => {
          if (window.crossOriginIsolated) return;
          const reloadedBySelf = window.sessionStorage.getItem('coiReloadedBySelf');
          window.sessionStorage.removeItem('coiReloadedBySelf');
          if (reloadedBySelf) return;

          registration.addEventListener('updatefound', () => {
            window.sessionStorage.setItem('coiReloadedBySelf', 'true');
            window.location.reload();
          });
          if (registration.active && !navigator.serviceWorker.controller) {
            window.sessionStorage.setItem('coiReloadedBySelf', 'true');
            window.location.reload();
          }
        },
        (err) => {
          console.warn('COI/Offline SW registration note:', err);
        }
      );
    }
  })();
}
