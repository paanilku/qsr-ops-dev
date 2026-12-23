'use strict';

const CACHE_VERSION = 'v3';
const CACHE_NAME = `qsr-ops-shell-${CACHE_VERSION}`;

const SHELL_ASSETS = [
  '/css/tokens.css',
  '/css/components.css',
  '/css/layout.css',
  '/js/app.js',
  '/js/kitchen-offline.js',
  '/js/pair.js',
  '/js/haccp.js',
  '/offline-sync.js',
  '/manifest.json',
  '/icons/icon.svg',
  '/pair',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  // Clean old shell caches ONLY; never touch IndexedDB offline queue or localStorage drafts
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache sensitive API responses
  if (url.pathname.startsWith('/api/')) return;

  // Network-first for HTML navigations and JS/CSS assets so deployments are picked up immediately
  // while preserving full offline fallback from cache.
  if (
    req.mode === 'navigate' ||
    req.headers.get('accept')?.includes('text/html') ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css')
  ) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && SHELL_ASSETS.includes(url.pathname)) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Static icons/manifest: cache-first with network fallback
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req))
  );
});
