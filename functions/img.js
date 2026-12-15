// Cloudflare Pages Function: GET /img?u=<url da foto no ImgBB>&w=<largura>
//
// As fotos ficam no ImgBB (i.ibb.co), que em várias conexões no Brasil
// carrega muito devagar ou nem carrega, e podem estar na resolução original da
// câmera (1–4 MB cada). Aqui a Cloudflare busca a foto e a guarda no cache da
// borda; daí em diante ela sai da rede da Cloudflare, perto do cliente.
//
// Caminho rápido (1 salto): pede a original ao ImgBB. Se for pequena
// (<= SMALL_BYTES), entrega como está — redimensionar custaria mais tempo do que
// economiza. Só as fotos grandes passam pelo wsrv.nl (WebP, na largura pedida).
// Se o redimensionamento falhar, usa a original.
//
// Só aceita i.ibb.co (para não virar um proxy aberto) e larguras fixas (para
// o cache não ser inflado com tamanhos arbitrários).
const ALLOWED_HOST = "i.ibb.co";
const WIDTHS = [240, 640, 1280, 1920];
const ONE_YEAR = 31536000;
const SMALL_BYTES = 120 * 1024;

function pickWidth(raw) {
  const asked = Number(raw);
  if (!Number.isFinite(asked) || asked <= 0) return null;
  return WIDTHS.find((w) => w >= asked) ?? WIDTHS[WIDTHS.length - 1];
}

function fetchOriginal(target) {
  return fetch(target.toString(), { cf: { cacheEverything: true, cacheTtl: ONE_YEAR } });
}

async function fetchResized(target, width) {
  const resizer = new URL("https://wsrv.nl/");
  resizer.searchParams.set("url", target.toString());
  resizer.searchParams.set("w", String(width));
  resizer.searchParams.set("we", ""); // não aumenta fotos menores que a largura
  resizer.searchParams.set("output", "webp");
  resizer.searchParams.set("q", "80");
  try {
    const res = await fetch(resizer.toString(), { cf: { cacheEverything: true, cacheTtl: ONE_YEAR } });
    if (res.ok && (res.headers.get("Content-Type") || "").startsWith("image/")) return res;
  } catch {
    // cai para a original
  }
  return null;
}

export async function onRequestGet({ request, waitUntil }) {
  const url = new URL(request.url);
  let target;
  try {
    target = new URL(url.searchParams.get("u") || "");
  } catch {
    return new Response("URL inválida", { status: 400 });
  }
  if (target.protocol !== "https:" || target.hostname !== ALLOWED_HOST) {
    return new Response("Origem não permitida", { status: 400 });
  }
  const width = pickWidth(url.searchParams.get("w"));

  const cacheUrl = new URL(url.origin + url.pathname);
  cacheUrl.searchParams.set("u", target.toString());
  if (width) cacheUrl.searchParams.set("w", String(width));
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });
  const cache = caches.default;
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  let upstream = null;

  // 1) Original pela borda (1 salto). Pequena: serve direto.
  try {
    const original = await fetchOriginal(target);
    if (original.status === 404) return new Response(null, { status: 404 });
    if (original.ok) {
      const size = Number(original.headers.get("Content-Length")) || 0;
      if (!width || (size > 0 && size <= SMALL_BYTES)) {
        upstream = original;
      } else {
        // Grande (ou tamanho desconhecido): descarta esta e redimensiona.
        try { await original.body?.cancel(); } catch { /* ignora */ }
      }
    }
  } catch {
    // tenta o redimensionador abaixo
  }

  // 2) Grande: WebP redimensionado.
  if (!upstream && width) upstream = await fetchResized(target, width);

  // 3) Último recurso: a original, mesmo grande.
  if (!upstream) {
    try {
      const original = await fetchOriginal(target);
      if (original.ok) upstream = original;
    } catch {
      // sem resposta
    }
  }

  if (!upstream) return new Response(null, { status: 502 });

  const response = new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": upstream.headers.get("Content-Type") || "image/jpeg",
      // As URLs do ImgBB nunca mudam de conteúdo, então podem ficar em cache para sempre.
      "Cache-Control": `public, max-age=${ONE_YEAR}, immutable`,
      "Access-Control-Allow-Origin": "*",
    },
  });
  waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
