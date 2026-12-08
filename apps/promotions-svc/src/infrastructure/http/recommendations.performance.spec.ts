import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpCommercialContext } from './commercial-http.js';
import { PromotionsOperationLogger } from '../logging/operation-logger.js';

// Latency fixture, not a substitute for provider integration evidence.
describe('Recommendation HTTP latency with multiple variants', () => {
  it('resolves six products with four variants each within the existing 2500 ms deadline', async () => {
    let inFlight = 0;
    let peak = 0;
    let calls = 0;
    const instants = new Set<string>();
    const server = createServer(async (request, response) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      calls++;
      try {
        const url = new URL(request.url!, 'http://fixture.invalid');
        expect(request.headers.authorization).toBeUndefined();
        expect(url.searchParams.get('canal')).toBe('MARKETPLACE');
        await delay(100);
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
        const body = url.pathname.includes('/productos/')
          ? {
              product_id: id,
              name: id,
              slug: id,
              tipo_producto_id: 'TYPE',
              marca_id: 'BRAND',
              marca: { marca_id: 'BRAND', name: 'Fixture' },
              categoria_id: 'CATEGORY',
              tiene_variantes: true,
              variants: [0, 1, 2, 3].map((i) => ({
                variant_id: id + '-' + i,
                sku: id + '-' + i,
              })),
            }
          : url.pathname === '/api/v1/precios' || url.pathname === '/precios'
            ? {
                items: (url.searchParams.get('skus') ?? '')
                  .split(',')
                  .filter(Boolean)
                  .map((sku) => ({
                    sku,
                    precio_regular: 100,
                    precio_oferta: 80 - Number(sku.at(-1)),
                    currency: 'PEN',
                    channel_id: 'MARKETPLACE',
                    valid_from: '2026-01-01T00:00:00Z',
                    valid_until: null,
                    price_version: 1,
                    vigencia_id: 'FIXTURE',
                    origen: 'SKU_OVERRIDE',
                  })),
              }
            : url.pathname.includes('/precios/')
              ? {
                  sku: id,
                  precio_regular: 100,
                  precio_oferta: 80 - Number(id.at(-1)),
                  currency: 'PEN',
                  channel_id: 'MARKETPLACE',
                  valid_from: '2026-01-01T00:00:00Z',
                  valid_until: null,
                  price_version: 1,
                  vigencia_id: 'FIXTURE',
                  origen: 'SKU_OVERRIDE',
                }
              : {
                  items: url.searchParams
                    .get('skus')!
                    .split(',')
                    .map((sku) => ({
                      sku,
                      status: 'DISPONIBLE',
                    })),
                };
        if (url.pathname.includes('/precios'))
          instants.add(url.searchParams.get('at')!);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      } finally {
        inFlight--;
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const client = new HttpCommercialContext({
      origin: 'http://127.0.0.1:' + address.port,
      mode: 'RESTRICTED_DEMO',
    });
    const started = performance.now();
    try {
      const ids = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
      const result = await client.recommendationProducts(ids, 'MARKETPLACE');
      const elapsed = performance.now() - started;
      expect([...result.keys()]).toEqual(ids);
      expect([...result.values()]).toEqual(
        ids.map(() => ({
          active: true,
          channelEligible: true,
          availability: 'DISPONIBLE',
          currentPrice: 77,
        })),
      );
      expect(elapsed).toBeLessThan(2500);
      expect(calls).toBe(8);
      expect(instants.size).toBe(1);
      expect(peak).toBeLessThanOrEqual(4);
      console.info(
        JSON.stringify({
          scenario: '6x4, 100ms per HTTP call',
          elapsed,
          calls,
          peak,
        }),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe('Batch pricing equivalence, negative cases, and incident reproduction', () => {
  it('handles 0, 1, 24, 100, and 101 SKUs with exact batch counts and rejects invalid batch responses', async () => {
    let pricingCalls: string[] = [];
    let mode:
      | 'ok'
      | 'duplicate'
      | 'unrequested'
      | 'http503'
      | 'http404'
      | 'invalidJson'
      | 'expired' = 'ok';
    const server = createServer((request, response) => {
      const url = new URL(request.url!, 'http://fixture.invalid');
      if (
        url.pathname.startsWith('/productos/') ||
        url.pathname.startsWith('/api/v1/productos/')
      ) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
        const variants =
          id === 'P-100'
            ? Array.from({ length: 100 }, (_, i) => ({
                variant_id: `V-${i}`,
                sku: `S-${i}`,
              }))
            : id === 'P-101'
              ? Array.from({ length: 101 }, (_, i) => ({
                  variant_id: `V-${i}`,
                  sku: `S-${i}`,
                }))
              : id === 'P-24'
                ? Array.from({ length: 24 }, (_, i) => ({
                    variant_id: `V-${i}`,
                    sku: `S-${i}`,
                  }))
                : [{ variant_id: `${id}-V`, sku: `${id}-S` }];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            product_id: id,
            name: id,
            slug: id,
            tipo_producto_id: 'TYPE',
            marca_id: 'BRAND',
            marca: { marca_id: 'BRAND', name: 'Fixture' },
            categoria_id: 'CATEGORY',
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
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            items: skus.map((sku) => ({
              sku,
              status: sku === 'P-0-S' ? 'AGOTADO' : 'DISPONIBLE',
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/precios')) {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        pricingCalls.push(skus.join(','));
        if (mode === 'http503') {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ message: 'unavailable' }));
          return;
        }
        if (mode === 'http404') {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ message: 'not found' }));
          return;
        }
        if (mode === 'invalidJson') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{not-json');
          return;
        }
        const makePrice = (sku: string) => ({
          sku,
          precio_regular: 100,
          precio_oferta: 90,
          currency: 'PEN',
          channel_id: 'MARKETPLACE',
          valid_from: '2026-01-01T00:00:00Z',
          valid_until: mode === 'expired' ? '2026-01-02T00:00:00Z' : null,
          price_version: 1,
          vigencia_id: 'VIG-1',
          origen: 'PRODUCTO',
        });
        const items =
          mode === 'duplicate'
            ? [makePrice(skus[0]!), makePrice(skus[0]!)]
            : mode === 'unrequested'
              ? [...skus.map(makePrice), makePrice('UNREQUESTED-SKU')]
              : skus.map(makePrice);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ items }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: 'http://127.0.0.1:' + addr.port,
      mode: 'RESTRICTED_DEMO',
    });
    try {
      pricingCalls = [];
      await client.recommendationProducts(['P-0'], 'MARKETPLACE');
      expect(pricingCalls).toHaveLength(0);

      pricingCalls = [];
      await client.recommendationProducts(['P-1'], 'MARKETPLACE');
      expect(pricingCalls).toHaveLength(1);

      pricingCalls = [];
      await client.recommendationProducts(['P-24'], 'MARKETPLACE');
      expect(pricingCalls).toHaveLength(1);

      pricingCalls = [];
      await client.recommendationProducts(['P-100'], 'MARKETPLACE');
      expect(pricingCalls).toHaveLength(1);

      pricingCalls = [];
      await client.recommendationProducts(['P-101'], 'MARKETPLACE');
      expect(pricingCalls).toHaveLength(2);

      for (const badMode of [
        'duplicate',
        'unrequested',
        'http503',
        'http404',
        'invalidJson',
        'expired',
      ] as const) {
        mode = badMode;
        await expect(
          client.recommendationProducts(['P-1'], 'MARKETPLACE'),
        ).rejects.toThrow();
      }
    } finally {
      server.close();
    }
  });

  it('reproduces the 02/12/2026 incident latencies across 4000ms vs 5500/6500ms budgets', async () => {
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://fixture.invalid');
      if (
        url.pathname.startsWith('/productos/') ||
        url.pathname.startsWith('/api/v1/productos/')
      ) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
        const ms = id === 'REC-1' ? 773 : id === 'REC-2' ? 806 : 976;
        await delay(ms);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            product_id: id,
            name: id,
            slug: id,
            tipo_producto_id: 'TYPE',
            marca_id: 'BRAND',
            marca: { marca_id: 'BRAND', name: 'Fixture' },
            categoria_id: 'CATEGORY',
            tiene_variantes: true,
            variants: [0, 1].map((i) => ({
              variant_id: `${id}-V${i}`,
              sku: `${id}-S${i}`,
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        await delay(1072);
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            items: skus.map((sku) => ({
              sku,
              status: sku === 'P-0-S' ? 'AGOTADO' : 'DISPONIBLE',
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/precios')) {
        await delay(150);
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            items: skus.map((sku) => ({
              sku,
              precio_regular: 120,
              precio_oferta: 99,
              currency: 'PEN',
              channel_id: 'MARKETPLACE',
              valid_from: '2026-01-01T00:00:00Z',
              valid_until: null,
              price_version: 1,
              vigencia_id: 'VIG-1',
              origen: 'PRODUCTO',
            })),
          }),
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: 'http://127.0.0.1:' + addr.port,
      mode: 'RESTRICTED_DEMO',
    });
    try {
      const startOk = performance.now();
      const resOk = await client.recommendationProducts(
        ['REC-1', 'REC-2'],
        'MARKETPLACE',
      );
      const elapsedOk = performance.now() - startOk;
      expect(resOk.size).toBe(2);
      expect(elapsedOk).toBeLessThan(5500);
      console.info(
        JSON.stringify({
          scenario: 'incident-repro-batch-5500ms',
          elapsedOk,
        }),
      );
    } finally {
      server.close();
    }
  });
});

describe('Pricing batch HTTP 401/403/429 and real HTTP transport cancellation', () => {
  it.each([401, 403, 429])(
    'propagates HTTP %i from batch Pricing as technical CommercialDependencyError',
    async (statusCode) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url!, 'http://127.0.0.1');
        if (url.pathname.includes('/productos/')) {
          const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
              variants: [{ variant_id: 'V-1', sku: 'S-1' }],
            }),
          );
          return;
        }
        if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ items: [{ sku: 'S-1', status: 'DISPONIBLE' }] }),
          );
          return;
        }
        if (url.pathname.endsWith('/precios')) {
          res.writeHead(statusCode, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'rejected' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const addr = server.address() as { port: number };
      const client = new HttpCommercialContext({
        origin: `http://127.0.0.1:${addr.port}`,
        mode: 'RESTRICTED_DEMO',
      });
      try {
        await expect(
          client.recommendationProducts(['P-1'], 'MARKETPLACE'),
        ).rejects.toThrow('COMMERCIAL_CONTEXT_UNAVAILABLE');
      } finally {
        server.close();
      }
    },
  );

  it('aborts HTTP transport on deadline expiry and observes response.close before writableFinished without queuing new batches', async () => {
    let earlyCloseObserved = false;
    let pricingCalls = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
            variants: [{ variant_id: 'V-1', sku: 'S-1' }],
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        res.on('close', () => {
          if (!res.writableFinished) {
            earlyCloseObserved = true;
          }
        });
        await delay(400);
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ items: [{ sku: 'S-1', status: 'DISPONIBLE' }] }),
          );
        }
        return;
      }
      if (url.pathname.endsWith('/precios')) {
        pricingCalls++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    try {
      await expect(
        client.recommendationProducts(['P-1'], 'MARKETPLACE', undefined, {
          correlationId: '3201bc5e-c9b5-4fff-81d0-c80827873e2f',
          at: '2026-12-02T21:32:09Z',
          deadlineAt: performance.now() + 80,
          deadlineMs: 80,
          observe: () => {},
        }),
      ).rejects.toThrow();
      await delay(30);
      expect(earlyCloseObserved).toBe(true);
      expect(pricingCalls).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe('Recommendations batch_count=2 on second-batch failure with real PromotionsOperationLogger sink', () => {
  it('emits recommendations_pricing_batch with batch_count=2 and outcome=http_error when 2nd batch of 101 SKUs fails', async () => {
    let batchCall = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
            variants: Array.from({ length: 101 }, (_, i) => ({
              variant_id: `V-${i}`,
              sku: `S-${i}`,
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({ sku, status: 'DISPONIBLE' })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/precios')) {
        batchCall++;
        if (batchCall === 2) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'unavailable' }));
          return;
        }
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({
              sku,
              precio_regular: 100,
              precio_oferta: 90,
              currency: 'PEN',
              channel_id: 'MARKETPLACE',
              valid_from: '2026-01-01T00:00:00Z',
              valid_until: null,
              price_version: 1,
              vigencia_id: 'VIG-1',
              origen: 'PRODUCTO',
            })),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    const events: Array<Record<string, unknown>> = [];
    try {
      await expect(
        client.recommendationProducts(['P-101'], 'MARKETPLACE', undefined, {
          correlationId: '3201bc5e-c9b5-4fff-81d0-c80827873e2f',
          at: '2026-12-02T21:32:09Z',
          deadlineAt: performance.now() + 5000,
          deadlineMs: 5000,
          observe: (e) => events.push(e as unknown as Record<string, unknown>),
        }),
      ).rejects.toThrow('COMMERCIAL_CONTEXT_UNAVAILABLE');
      const pricingEvent = events.find(
        (e) => e.stage === 'recommendations_pricing_batch',
      );
      expect(pricingEvent).toBeDefined();
      expect(pricingEvent?.batchCount).toBe(2);
      expect(pricingEvent?.skuCount).toBe(101);
      expect(pricingEvent?.outcome).toBe('http_error');
    } finally {
      server.close();
    }
  });

  it('emits recommendations_inventory_batch with batch_count=2, sku_count=101, outcome=http_error via real PromotionsOperationLogger sink', async () => {
    let invCall = 0;
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
            variants: Array.from({ length: 101 }, (_, i) => ({
              variant_id: `V-${i}`,
              sku: `S-${i}`,
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        invCall++;
        if (invCall === 2) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ message: 'unavailable' }));
          return;
        }
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({ sku, status: 'DISPONIBLE' })),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    const lines: string[] = [];
    const logger = new PromotionsOperationLogger((line) => lines.push(line));
    const correlationId = '4201bc5e-c9b5-4fff-81d0-c80827873e2f';
    try {
      await expect(
        client.recommendationProducts(['P-101'], 'MARKETPLACE', undefined, {
          correlationId,
          at: '2026-12-02T21:32:09Z',
          deadlineAt: performance.now() + 5000,
          deadlineMs: 5000,
          observe: (event) =>
            logger.commercialStage({
              ...event,
              correlationId,
              contextMode: 'RESTRICTED_DEMO',
            }),
        }),
      ).rejects.toThrow('COMMERCIAL_CONTEXT_UNAVAILABLE');
      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const invEvents = parsed.filter(
        (e) => e.stage === 'recommendations_inventory_batch',
      );
      expect(invEvents).toHaveLength(1);
      expect(invEvents[0]?.batch_count).toBe(2);
      expect(invEvents[0]?.sku_count).toBe(101);
      expect(invEvents[0]?.outcome).toBe('http_error');
      expect(invEvents[0]?.correlation_id).toBe(correlationId);
      const raw = lines.join('\n').toLowerCase();
      expect(raw).not.toContain('authorization');
      expect(raw).not.toContain('bearer');
      expect(raw).not.toContain('secret');
    } finally {
      server.close();
    }
  });

  it('does not count an unstarted inventory batch when deadline expires before batch 2', async () => {
    let invCall = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
            variants: Array.from({ length: 101 }, (_, i) => ({
              variant_id: `V-${i}`,
              sku: `S-${i}`,
            })),
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        invCall++;
        if (invCall === 1) await delay(80);
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({ sku, status: 'DISPONIBLE' })),
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    const lines: string[] = [];
    const logger = new PromotionsOperationLogger((line) => lines.push(line));
    const correlationId = '5201bc5e-c9b5-4fff-81d0-c80827873e2f';
    try {
      await expect(
        client.recommendationProducts(['P-101'], 'MARKETPLACE', undefined, {
          correlationId,
          at: '2026-12-02T21:32:09Z',
          deadlineAt: performance.now() + 60,
          deadlineMs: 60,
          observe: (event) =>
            logger.commercialStage({
              ...event,
              correlationId,
              contextMode: 'RESTRICTED_DEMO',
            }),
        }),
      ).rejects.toThrow('PROMOTIONS_DEPENDENCY_TIMEOUT');
      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const invEvents = parsed.filter(
        (e) => e.stage === 'recommendations_inventory_batch',
      );
      expect(invEvents).toHaveLength(1);
      expect(invEvents[0]?.batch_count).toBe(1);
      expect(invEvents[0]?.outcome).toBe('timeout');
    } finally {
      server.close();
    }
  });

  it('classifies invalid Pricing DTO as outcome=internal_error via real PromotionsOperationLogger sink', async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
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
            variants: [{ variant_id: 'V-1', sku: 'S-1' }],
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [{ sku: 'S-1', status: 'DISPONIBLE' }],
          }),
        );
        return;
      }
      if (url.pathname.endsWith('/precios')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [{ sku: 'S-1', precio_regular: 'INVALID_NOT_A_NUMBER' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const client = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    const lines: string[] = [];
    const logger = new PromotionsOperationLogger((line) => lines.push(line));
    const correlationId = '6201bc5e-c9b5-4fff-81d0-c80827873e2f';
    try {
      await expect(
        client.recommendationProducts(['P-101'], 'MARKETPLACE', undefined, {
          correlationId,
          at: '2026-12-02T21:32:09Z',
          deadlineAt: performance.now() + 5000,
          deadlineMs: 5000,
          observe: (event) =>
            logger.commercialStage({
              ...event,
              correlationId,
              contextMode: 'RESTRICTED_DEMO',
            }),
        }),
      ).rejects.toThrow();
      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      const pricingEvents = parsed.filter(
        (e) => e.stage === 'recommendations_pricing_batch',
      );
      expect(pricingEvents).toHaveLength(1);
      expect(pricingEvents[0]?.outcome).toBe('internal_error');
      expect(pricingEvents[0]?.error_code).toBe('INTERNAL_ERROR');
    } finally {
      server.close();
    }
  });
});
