// Pocket Bazar service worker: শুধু app shell cache করে।
// Firebase Auth/Firestore/API অনুরোধ কখনো cache করা হয় না।
// v43: শেল HTML network-first করা হলো, যাতে কোনো ডিভাইস পুরনো cache করা
// কপিতে আটকে না থাকে (পুরনো কপির পেমেন্ট ধাপের তথ্য ভুল হতে পারে)।
// v44: English মোডের বাকি অনূদিত লেখাগুলো (সার্চ placeholder, কার্ট বোতাম,
// কাস্টমার কেয়ার চ্যাটসহ পুরো অ্যাপ) দ্বিভাষিক করা হলো।
const CACHE_NAME = 'pocket-bazar-shell-v44';
// শুধু সার্ভারে সত্যিই আছে এমন ফাইল। একটি ফাইলও 404 হলে আগের cache.addAll
// পুরো service worker install ব্যর্থ করে দিত, ফলে Chrome ইনস্টল prompt দিত না।
const SHELL_FILES = [
  './',
  './index.html',
  './manifest.webmanifest',
  './js/qrcode.js',
  './icons/icon.svg',
  './privacy.html',
  './terms.html',
  './support.html',
  './delete-account.html',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      // একটি ফাইল ব্যর্থ হলেও বাকিগুলো cache হবে এবং SW install হবে।
      .then((cache) => Promise.allSettled(SHELL_FILES.map((file) => cache.add(file))))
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
          if (url.pathname === '/' || url.pathname === '/index.html') caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          return response;
        })
        .catch(() => caches.match('./index.html', { ignoreSearch: true })),
    );
    return;
  }

  // শেল HTML-এর সরাসরি fetch-ও network-first (উপরে navigate-এর মতোই):
  // অনলাইনে থাকলে সবসময় সার্ভারের হালনাগাদ কপি, অফলাইনে cache।
  if (url.pathname === '/' || url.pathname === '/index.html') {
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
