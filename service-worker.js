'use strict';
// Service Worker: speichert App-Dateien und Tesseract-Dateien zwischen,
// damit die App nach dem ersten Laden auch ohne Internet startet.
// Bei Änderungen an den App-Dateien die Versionsnummer erhöhen.
const VERSION = 'vorlese-v26';
const APP_DATEIEN = [
  './', './index.html', './style.css', './app.js', './manifest.json',
  './icons/icon-192.png', './icons/icon-512.png',
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(APP_DATEIEN)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((namen) => Promise.all(namen.filter((n) => n !== VERSION).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// Eigene Dateien: erst Netz (damit Updates ankommen), sonst Cache.
// Fremde Dateien (Tesseract-Worker, Sprachdaten): erst Cache, sonst Netz.
self.addEventListener('fetch', (e) => {
  const anfrage = e.request;
  if (anfrage.method !== 'GET') return;
  const eigen = new URL(anfrage.url).origin === self.location.origin;

  // Große, unveränderliche Dateien (Stimme, Rechenbausteine): erst Cache, sonst Netz
  const gross = eigen && /\/(vendor|stimmen)\//.test(new URL(anfrage.url).pathname);
  if (eigen && !gross) {
    e.respondWith(
      fetch(anfrage)
        .then((antwort) => {
          const kopie = antwort.clone();
          caches.open(VERSION).then((c) => c.put(anfrage, kopie));
          return antwort;
        })
        .catch(() => caches.match(anfrage))
    );
  } else {
    e.respondWith(
      caches.match(anfrage).then((treffer) => treffer || fetch(anfrage).then((antwort) => {
        if (antwort.ok) {
          const kopie = antwort.clone();
          caches.open(VERSION).then((c) => c.put(anfrage, kopie));
        }
        return antwort;
      }))
    );
  }
});
