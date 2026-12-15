// Service worker do Novo Jeito: o app abre do aparelho (sem esperar a rede) e se atualiza em segundo plano.
const VERSION = 'nj-v1';
const STATIC_CACHE = `${VERSION}-static`;
const PAGES_CACHE = `${VERSION}-pages`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Só guarda resposta que é mesmo o arquivo (evita guardar o index.html que o SPA devolve no lugar de um arquivo que sumiu).
function isRealAsset(response, url) {
  if (!response || !response.ok) return false;
  const type = response.headers.get('content-type') || '';
  if (url.pathname.startsWith('/assets/')) return !type.includes('text/html');
  return true;
}

async function cacheFirst(request, url) {
  const cache = await caches.open(STATIC_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isRealAsset(response, url)) cache.put(request, response.clone());
  return response;
}

// Página: mostra a cópia guardada na hora e atualiza para a próxima abertura.
async function staleWhileRevalidatePage(event) {
  const cache = await caches.open(PAGES_CACHE);
  const cached = await cache.match('/index.html');
  const refresh = fetch('/', { cache: 'no-cache' })
    .then((response) => {
      const type = response.headers.get('content-type') || '';
      if (response.ok && type.includes('text/html')) cache.put('/index.html', response.clone());
      return response;
    })
    .catch(() => null);
  if (cached) {
    event.waitUntil(refresh);
    return cached;
  }
  return (await refresh) || fetch(event.request);
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Arquivos com nome versionado (nunca mudam), logo/ícones e fotos já redimensionadas: guardados de vez.
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname === '/img' ||
    /^\/(logo|cover|icon-\d+|apple-touch-icon)\.(png|jpg)$/.test(url.pathname)
  ) {
    event.respondWith(cacheFirst(request, url));
    return;
  }

  // Abrir o app (rota do próprio app, não o painel de arquivos).
  if (request.mode === 'navigate') {
    event.respondWith(staleWhileRevalidatePage(event));
  }
});
