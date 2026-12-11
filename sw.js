// Service worker: guarda la "cáscara" de la app para que abra rápido.
// Los datos (Supabase) siempre se piden en vivo: nunca se muestra stock viejo.
const CACHE = 'insumos-web-v27';
const CASCARA = ['./', 'index.html', 'app.js', 'reservas.js', 'pedidos.js', 'ingreso.js', 'config.js', 'styles.css', 'tema-tab.css', 'manifest.webmanifest',
  'vendor/supabase.js', 'vendor/qrcode.js', 'icons/icon-192.png', 'icons/utec-logo.png', 'icons/utec-logo-neg.png', 'icons/utec-login.png', 'icons/carrera-ilog.png', 'icons/utec-marca.png'];

self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(CASCARA)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys()
      .then((claves) => Promise.all(claves.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (ev) => {
  const url = new URL(ev.request.url);
  // Solo archivos propios de la app; Supabase (otro dominio) pasa directo.
  if (ev.request.method !== 'GET' || url.origin !== location.origin) return;

  // Primero la red (versión más nueva); sin conexión, lo guardado.
  // 'no-cache' pregunta siempre al servidor si hay versión nueva (GitHub Pages guarda 10 min en el navegador).
  ev.respondWith(
    fetch(ev.request, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copia = res.clone();
          caches.open(CACHE).then((c) => c.put(ev.request, copia));
        }
        return res;
      })
      .catch(() => caches.match(ev.request).then((r) => r || caches.match('./'))),
  );
});
