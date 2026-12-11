// Pocket Bazar service worker: শুধু app shell cache করে।
// Firebase Auth/Firestore/API অনুরোধ কখনো cache করা হয় না।
const CACHE_NAME = 'pocket-bazar-shell-v3';
const SHELL_FILES = [
  './',
  './index.html',
  './manifest.webmanifest',
  './js/qrcode.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_FILES))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Cross-origin (Firebase, Google APIs, CDN) সবসময় network থেকে।
  if (url.origin !== self.location.origin) return;
  // Firebase config/app কোড cache নয়, যাতে আপডেট সঙ্গে সঙ্গে পাওয়া যায়।
  if (url.pathname.includes('/js/firebase-')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          return response;
        })
        .catch(() => caches.match('./index.html', { ignoreSearch: true })),
    );
    return;
  }

  const isShellFile = SHELL_FILES.some((file) => {
    const shellUrl = new URL(file, self.location.href);
    return shellUrl.pathname === url.pathname;
  });
  if (!isShellFile) return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then((cached) => cached || fetch(request)),
  );
});
