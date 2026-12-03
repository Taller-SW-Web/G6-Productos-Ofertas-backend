import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const ORIGIN_ID = 'abab3400-46eb-58f7-78d5-8204418b60d9';
export const REC_1 = '11111111-1111-4111-8111-111111111111';
export const REC_2 = '22222222-2222-4222-8222-222222222222';
export const REC_24_IDS = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
  '33333333-3333-4333-8333-333333333333',
  '33333333-3333-4333-8333-333333333334',
  '33333333-3333-4333-8333-333333333335',
  '33333333-3333-4333-8333-333333333336',
];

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
for (let p = 0; p < 6; p++) {
  for (let v = 0; v < 4; v++) {
    const sku = `REC24-${p}-S${v}`;
    const regular = 100 + p * 20 + v * 5;
    priceBySku.set(sku, {
      sku,
      precio_regular: regular,
      precio_oferta: v % 2 === 0 ? regular - 10 : null,
      currency: 'PEN',
      channel_id: 'MARKETPLACE',
      valid_from: '2026-01-01T00:00:00Z',
      valid_until: null,
      price_version: 1,
      vigencia_id: `VIG-24-${p}`,
      origen: v % 2 === 0 ? 'SKU_OVERRIDE' : 'PRODUCTO',
    });
  }
}

export async function startFixtureServer(
  latencies = {
    originMs: 976,
    rec1Ms: 773,
    rec2Ms: 806,
    inventoryMs: 1072,
    pricingSingleMs: 120,
    pricingBatchMs: 150,
  },
) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const startedAt = performance.now();
    const url = new URL(req.url, 'http://127.0.0.1');
    const correlationId = String(req.headers['x-correlation-id'] ?? '');
    const dep = url.pathname.includes('/productos/')
      ? 'catalog'
      : url.pathname.endsWith('/inventario/disponibilidad/comercial')
        ? 'inventory'
        : url.pathname.includes('/precios/skus/')
          ? 'pricing_single'
          : url.pathname.endsWith('/precios')
            ? 'pricing_batch'
            : 'unknown';

    const entry = {
      correlationId,
      method: req.method,
      dep,
      operation: url.pathname,
      startedAt,
      endedAt: null,
      durationMs: null,
      skuCount: 0,
      statusCode: null,
      aborted: false,
    };
    requests.push(entry);

    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) {
        entry.aborted = true;
        entry.endedAt = performance.now();
        entry.durationMs = entry.endedAt - startedAt;
        ac.abort();
      }
    });

    const finish = (statusCode, body) => {
      entry.statusCode = statusCode;
      entry.endedAt = performance.now();
      entry.durationMs = entry.endedAt - startedAt;
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    try {
      if (dep === 'catalog') {
        const id = decodeURIComponent(url.pathname.split('/').at(-1));
        const ms =
          id === REC_1
            ? latencies.rec1Ms
            : id === REC_2
              ? latencies.rec2Ms
              : latencies.originMs;
        await delay(ms, undefined, { signal: ac.signal });
        const rec24Index = REC_24_IDS.indexOf(id);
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
              : rec24Index >= 0
                ? [0, 1, 2, 3].map((v) => ({
                    variant_id: `V-24-${rec24Index}-${v}`,
                    sku: `REC24-${rec24Index}-S${v}`,
                  }))
                : [{ variant_id: 'V-0', sku: 'ORIGIN-S0' }];
        entry.skuCount = variants.length;
        finish(200, {
          product_id: id,
          name: id,
          slug: id,
          tipo_producto_id: 'TYPE',
          marca_id: 'BRAND',
          marca: { marca_id: 'BRAND', name: 'Fixture' },
          categoria_id: 'CAT-1',
          tiene_variantes: true,
          variants,
        });
        return;
      }

      if (dep === 'inventory') {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        entry.skuCount = skus.length;
        await delay(latencies.inventoryMs, undefined, { signal: ac.signal });
        finish(200, {
          items: skus.map((sku) => ({ sku, status: 'DISPONIBLE' })),
        });
        return;
      }

      if (dep === 'pricing_single') {
        const sku = decodeURIComponent(url.pathname.split('/').at(-1));
        entry.skuCount = 1;
        await delay(latencies.pricingSingleMs, undefined, {
          signal: ac.signal,
        });
        const price = priceBySku.get(sku);
        if (!price) {
          finish(404, { code: 'PRECIO_NO_ENCONTRADO' });
          return;
        }
        finish(200, price);
        return;
      }

      if (dep === 'pricing_batch') {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        entry.skuCount = skus.length;
        await delay(latencies.pricingBatchMs, undefined, {
          signal: ac.signal,
        });
        const items = skus.flatMap((sku) => {
          const p = priceBySku.get(sku);
          return p ? [p] : [];
        });
        finish(200, { items });
        return;
      }

      finish(404, { code: 'NOT_FOUND' });
    } catch {
      if (entry.endedAt === null) {
        entry.endedAt = performance.now();
        entry.durationMs = entry.endedAt - startedAt;
      }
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
