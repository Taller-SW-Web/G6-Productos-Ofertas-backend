import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const ORIGIN_ID = 'abab3400-46eb-58f7-78d5-8204418b60d9';
export const REC_1 = '11111111-1111-4111-8111-111111111111';
export const REC_2 = '22222222-2222-4222-8222-222222222222';

export const priceBySku = new Map([
  [
    'REC-1-S0',
    {
      sku: 'REC-1-S0',
      precio_regular: 120,
      precio_oferta: 99,
      currency: 'PEN',
      channel_id: 'MARKETPLACE',
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      price_version: 1,
      vigencia_id: 'VIG-1',
      origen: 'PRODUCTO',
    },
  ],
  [
    'REC-1-S1',
    {
      sku: 'REC-1-S1',
      precio_regular: 130,
      precio_oferta: 105,
      currency: 'PEN',
      channel_id: 'MARKETPLACE',
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      price_version: 1,
      vigencia_id: 'VIG-1',
      origen: 'SKU_OVERRIDE',
    },
  ],
  [
    'REC-2-S0',
    {
      sku: 'REC-2-S0',
      precio_regular: 200,
      precio_oferta: null,
      currency: 'PEN',
      channel_id: null,
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      price_version: 2,
      vigencia_id: 'VIG-2',
      origen: 'PRODUCTO',
    },
  ],
  [
    'REC-2-S1',
    {
      sku: 'REC-2-S1',
      precio_regular: 180,
      precio_oferta: 150,
      currency: 'PEN',
      channel_id: 'MARKETPLACE',
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      price_version: 2,
      vigencia_id: 'VIG-2',
      origen: 'SKU_OVERRIDE',
    },
  ],
]);

export async function startFixtureServer(latencies = {
  originMs: 976,
  rec1Ms: 773,
  rec2Ms: 806,
  inventoryMs: 1072,
  pricingSingleMs: 120,
  pricingBatchMs: 150,
}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const started = performance.now();
    const url = new URL(req.url, 'http://127.0.0.1');
    const ac = new AbortController();
    let aborted = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        aborted = true;
        ac.abort();
      }
    });

    const record = (dep, skuCount = 0) => {
      requests.push({
        method: req.method,
        dep,
        path: url.pathname,
        skuCount,
        durationMs: performance.now() - started,
        aborted,
      });
    };

    try {
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1));
        const ms =
          id === REC_1
            ? latencies.rec1Ms
            : id === REC_2
              ? latencies.rec2Ms
              : latencies.originMs;
        await delay(ms, undefined, { signal: ac.signal });
        const variants =
          id === REC_1
            ? [
                { variant_id: 'V-10', sku: 'REC-1-S0' },
                { variant_id: 'V-11', sku: 'REC-1-S1' },
              ]
            : id === REC_2
              ? [
                  { variant_id: 'V-20', sku: 'REC-2-S0' },
                  { variant_id: 'V-21', sku: 'REC-2-S1' },
                ]
              : [{ variant_id: 'V-0', sku: 'ORIGIN-S0' }];
        record('catalog', variants.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            product_id: id,
            name: id,
            slug: id,
            tipo_producto_id: 'TYPE',
            marca_id: 'BRAND',
            marca: { marca_id: 'BRAND', name: 'Fixture' },
            categoria_id: 'CAT-1',
            tiene_variantes: true,
            variants,
          }),
        );
        return;
      }

      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        await delay(latencies.inventoryMs, undefined, { signal: ac.signal });
        record('inventory', skus.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({ sku, status: 'DISPONIBLE' })),
          }),
        );
        return;
      }

      if (url.pathname.includes('/precios/skus/')) {
        const sku = decodeURIComponent(url.pathname.split('/').at(-1));
        await delay(latencies.pricingSingleMs, undefined, { signal: ac.signal });
        const price = priceBySku.get(sku);
        record('pricing_single', 1);
        if (!price) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'PRECIO_NO_ENCONTRADO' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(price));
        return;
      }

      if (url.pathname.endsWith('/precios')) {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        await delay(latencies.pricingBatchMs, undefined, { signal: ac.signal });
        const items = skus.flatMap((sku) => {
          const p = priceBySku.get(sku);
          return p ? [p] : [];
        });
        record('pricing_batch', skus.length);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items }));
        return;
      }

      res.writeHead(404);
      res.end();
    } catch {
      record('aborted', 0);
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
