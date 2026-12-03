// Real HTTP sockets, native Nest guards/query/adapters and local RS256 JWT.
// Synthetic fixtures reproduce the 2026-12-02 F-015 trace timings locally;
// they do not prove Azure runtime, G7 grants or live Marketplace E2E.
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { PromotionsSvcModule } from '../src/promotions-svc.module.js';
import {
  PromotionsConfigService,
  validatePromotionsConfiguration,
} from '../src/infrastructure/config/promotions-config.js';
import { PromotionsPersistence } from '../src/infrastructure/persistence/promotions-persistence.js';
import { PROMOTIONS_SERVICE_TOKENS } from '../src/infrastructure/http/integration-providers.js';
import { PROMOTIONS_JWKS } from '../src/http/promotions-identity.js';
import { createEnvironmentFixture } from './support/environment.js';

const ORIGIN_ID = 'abab3400-46eb-58f7-78d5-8204418b60d9';
const CORRELATION_ID = '3201bc5e-c9b5-4fff-81d0-c80827873e2f';
const CAND_1 = '11111111-1111-4111-8111-111111111101';
const CAND_2 = '11111111-1111-4111-8111-111111111102';

function createSemaphore(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await work();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

interface TraceHarnessOptions {
  withTraceDelays?: boolean;
  pricingBatchOverride?: (skus: string[]) => { status: number; body: unknown };
}

describe('F-015 recommendations Nike Pitch trace reproduction', () => {
  const fixture = createEnvironmentFixture();
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...pair.publicKey.export({ format: 'jwk' }),
    kid: 'f015-repro',
    alg: 'RS256',
    use: 'sig',
  };
  const issuer = 'https://f015.fixture/api/v1/auth';
  const ownToken = 'synthetic-own-service-token';

  const bearer = () => {
    const now = Math.floor(Date.now() / 1000);
    const parts = [
      { alg: 'RS256', kid: jwk.kid },
      {
        iss: issuer,
        sub: 'modulo-marketplace',
        tipo: 'servicio',
        aud: ['api-productos'],
        scope: 'recomendaciones:leer',
        iat: now,
        exp: now + 600,
        jti: randomUUID(),
      },
    ].map((v) => Buffer.from(JSON.stringify(v)).toString('base64url'));
    return (
      parts.join('.') +
      '.' +
      sign(
        'RSA-SHA256',
        Buffer.from(parts.join('.')),
        pair.privateKey,
      ).toString('base64url')
    );
  };

  afterAll(() => fixture.cleanup());

  async function runScenario(options: TraceHarnessOptions = {}) {
    const withDelays = options.withTraceDelays ?? false;
    const calls: Array<{
      path: string;
      startedMs: number;
      finishedMs?: number;
    }> = [];
    const started = performance.now();
    // Mirrors pricing-svc PRICING_PG_POOL_MAX = 2 (max 2 concurrent DB tx).
    const pricingDbPool = createSemaphore(2);
    const priceBySku: Record<
      string,
      { regular: number; offer: number | null }
    > = {
      'SKU-EQ-1A': { regular: 75, offer: 59.9 },
      'SKU-EQ-1B': { regular: 75, offer: 54.9 },
      'SKU-EQ-2A': { regular: 89, offer: null },
      'SKU-EQ-2B': { regular: 89, offer: 79.5 },
    };
    const priceDto = (sku: string) => {
      const entry = priceBySku[sku];
      return {
        sku,
        precio_regular: entry.regular,
        precio_oferta: entry.offer,
        currency: 'PEN',
        channel_id: 'MARKETPLACE',
        valid_from: '2026-01-01T00:00:00Z',
        valid_until: null,
        price_version: 1,
        vigencia_id: 'V-' + sku,
        origen: 'SKU_OVERRIDE',
      };
    };

    const handler = async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url!, 'http://fixture');
      const record: { path: string; startedMs: number; finishedMs?: number } = {
        path: url.pathname + url.search,
        startedMs: Math.round(performance.now() - started),
      };
      calls.push(record);
      const send = (status: number, body: unknown) => {
        if (res.destroyed || res.writableEnded) return;
        record.finishedMs = Math.round(performance.now() - started);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === `/api/v1/productos/${ORIGIN_ID}`) {
        if (withDelays) await delay(976);
        send(200, {
          product_id: ORIGIN_ID,
          name: 'Nike Pitch',
          slug: 'nike-pitch',
          categoria_id: 'CAT-FUTBOL',
          marca_id: 'NIKE',
          tipo_producto_id: 'BALON',
          tiene_variantes: false,
          sku_base: 'NIKE-PITCH-5',
          marca: { marca_id: 'NIKE', name: 'Nike' },
          variants: [],
        });
        return;
      }
      if (url.pathname === `/api/v1/productos/${CAND_1}`) {
        if (withDelays) await delay(773);
        send(200, {
          product_id: CAND_1,
          name: 'Canilleras Nike Charge',
          slug: 'canilleras-nike-charge',
          categoria_id: 'CAT-FUTBOL',
          marca_id: 'NIKE',
          tipo_producto_id: 'ACCESORIO',
          tiene_variantes: true,
          sku_base: null,
          marca: { marca_id: 'NIKE', name: 'Nike' },
          variants: [
            { variant_id: 'V-1A', sku: 'SKU-EQ-1A' },
            { variant_id: 'V-1B', sku: 'SKU-EQ-1B' },
          ],
        });
        return;
      }
      if (url.pathname === `/api/v1/productos/${CAND_2}`) {
        if (withDelays) await delay(806);
        send(200, {
          product_id: CAND_2,
          name: 'Guantes Arquero Match',
          slug: 'guantes-arquero-match',
          categoria_id: 'CAT-FUTBOL',
          marca_id: 'NIKE',
          tipo_producto_id: 'ACCESORIO',
          tiene_variantes: true,
          sku_base: null,
          marca: { marca_id: 'NIKE', name: 'Nike' },
          variants: [
            { variant_id: 'V-2A', sku: 'SKU-EQ-2A' },
            { variant_id: 'V-2B', sku: 'SKU-EQ-2B' },
          ],
        });
        return;
      }
      if (url.pathname === '/api/v1/inventario/disponibilidad/comercial') {
        if (withDelays) await delay(1072);
        send(200, {
          items: [
            { sku: 'SKU-EQ-1A', status: 'DISPONIBLE' },
            { sku: 'SKU-EQ-1B', status: 'STOCK_BAJO' },
            { sku: 'SKU-EQ-2A', status: 'STOCK_BAJO' },
            { sku: 'SKU-EQ-2B', status: 'STOCK_BAJO' },
          ],
        });
        return;
      }
      if (url.pathname.startsWith('/api/v1/precios/skus/')) {
        const sku = decodeURIComponent(
          url.pathname.slice('/api/v1/precios/skus/'.length),
        );
        // Individual Pricing path: Catalog context GET (240 ms) + 1 DB tx on max=2 pool (240 ms).
        if (withDelays) {
          await delay(240);
          await pricingDbPool(() => delay(240));
        }
        send(200, priceDto(sku));
        return;
      }
      if (url.pathname === '/api/v1/precios') {
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        // Batch Pricing path: 1 Catalog context POST lote (240 ms) + 1 DB batch tx on max=2 pool (240 ms).
        if (withDelays) {
          await delay(240);
          await pricingDbPool(() => delay(240));
        }
        if (options.pricingBatchOverride) {
          const override = options.pricingBatchOverride(skus);
          send(override.status, override.body);
          return;
        }
        send(200, { items: skus.filter((s) => s in priceBySku).map(priceDto) });
        return;
      }
      send(404, { status: 404, code: 'NO_ENCONTRADO' });
    };

    const upstream = createServer((req, res) => {
      void handler(req, res);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const address = upstream.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing port');
    const origin = `http://127.0.0.1:${address.port}`;

    const tokenCache = new Map<string, string>();
    const tokenFlights = new Map<string, Promise<string>>();
    const tokenDelayByScope: Record<string, number> = {
      'catalogo:leer': 100,
      'inventario:disponibilidad:leer': 170,
      'precios:leer': 188,
    };
    const getServiceAccessToken = async (
      request: { scope: string },
      signal: AbortSignal,
    ) => {
      signal.throwIfAborted();
      const cached = tokenCache.get(request.scope);
      if (cached) return cached;
      let flight = tokenFlights.get(request.scope);
      if (!flight) {
        flight = (async () => {
          if (withDelays) await delay(tokenDelayByScope[request.scope] ?? 185);
          tokenCache.set(request.scope, ownToken);
          tokenFlights.delete(request.scope);
          return ownToken;
        })();
        tokenFlights.set(request.scope, flight);
      }
      const token = await flight;
      signal.throwIfAborted();
      return token;
    };

    const read = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce([
        {
          id: 'rule-completa-equipamiento',
          name: 'Completa tu Equipamiento',
          recommendationType: 'CROSS_SELL',
          priority: 1,
          items: [
            { productId: CAND_1, itemOrder: 1 },
            { productId: CAND_2, itemOrder: 2 },
          ],
        },
      ]);

    const module = await Test.createTestingModule({
      imports: [PromotionsSvcModule],
    })
      .overrideProvider(PromotionsConfigService)
      .useValue(
        new PromotionsConfigService({
          ...validatePromotionsConfiguration(fixture.environment),
          localDemoEnabled: false,
          auth: { issuer, jwksUrl: issuer + '/jwks' },
          upstreams: {
            catalog: origin,
            pricing: origin,
            inventory: origin,
            taxonomy: origin,
          },
        }),
      )
      .overrideProvider(PROMOTIONS_JWKS)
      .useValue(async () => [jwk])
      .overrideProvider(PROMOTIONS_SERVICE_TOKENS)
      .useValue(getServiceAccessToken)
      .overrideProvider(PromotionsPersistence)
      .useValue({ read })
      .compile();

    const app: INestApplication = module.createNestApplication({
      logger: false,
    });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();

    try {
      const requestStarted = performance.now();
      const response = await fetch(
        `${base}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
        {
          headers: {
            authorization: 'Bearer ' + bearer(),
            'x-correlation-id': CORRELATION_ID,
          },
          signal: AbortSignal.timeout(8000),
        },
      );
      const elapsedMs = Math.round(performance.now() - requestStarted);
      const body: unknown = await response.json();
      return { status: response.status, body, elapsedMs, calls };
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await app.close();
    }
  }

  it('completes F-015 with representative trace latencies within the shared 4000 ms commercial deadline', async () => {
    const result = await runScenario({ withTraceDelays: true });
    console.info(
      JSON.stringify({
        evidence: 'F-015-NIKE-PITCH-TRACE',
        status: result.status,
        elapsedMs: result.elapsedMs,
        outboundCallCount: result.calls.length,
        pricingCallCount: result.calls.filter((c) =>
          c.path.startsWith('/api/v1/precios'),
        ).length,
        calls: result.calls,
        body: result.body,
      }),
    );
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      recommendations: [
        {
          product_id: CAND_1,
          type: 'CROSS_SELL',
          rule_priority: 1,
          presentation_order: 1,
          current_price: 54.9,
          availability: 'DISPONIBLE',
        },
        {
          product_id: CAND_2,
          type: 'CROSS_SELL',
          rule_priority: 1,
          presentation_order: 2,
          current_price: 79.5,
          availability: 'STOCK_BAJO',
        },
      ],
    });
    expect(
      result.calls.filter((c) => c.path.startsWith('/api/v1/precios')),
    ).toHaveLength(1);
    expect(result.calls).toHaveLength(5);
  }, 15000);

  it('excludes a candidate with no price in the batch response while keeping priced candidates', async () => {
    const result = await runScenario({
      pricingBatchOverride: () => ({
        status: 200,
        body: {
          items: [
            {
              sku: 'SKU-EQ-1A',
              precio_regular: 75,
              precio_oferta: 59.9,
              currency: 'PEN',
              channel_id: 'MARKETPLACE',
              valid_from: '2026-01-01T00:00:00Z',
              valid_until: null,
              price_version: 1,
              vigencia_id: 'V-SKU-EQ-1A',
              origen: 'SKU_OVERRIDE',
            },
          ],
        },
      }),
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      recommendations: [
        {
          product_id: CAND_1,
          type: 'CROSS_SELL',
          rule_priority: 1,
          presentation_order: 1,
          current_price: 59.9,
          availability: 'DISPONIBLE',
        },
      ],
    });
  });

  it('returns HTTP 503 SERVICIO_NO_DISPONIBLE on invalid batch response or Pricing technical failure', async () => {
    for (const override of [
      { status: 200, body: { items: 'not-an-array' } },
      {
        status: 200,
        body: {
          items: [
            {
              sku: 'UNEXPECTED-SKU',
              precio_regular: 50,
              precio_oferta: null,
              currency: 'PEN',
              channel_id: 'MARKETPLACE',
              valid_from: '2026-01-01T00:00:00Z',
              valid_until: null,
              price_version: 1,
              vigencia_id: 'V-UNEXPECTED',
              origen: 'PRODUCTO',
            },
          ],
        },
      },
      { status: 503, body: { status: 503, code: 'SERVICIO_NO_DISPONIBLE' } },
    ]) {
      const result = await runScenario({
        pricingBatchOverride: () => override,
      });
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({
        status: 503,
        code: 'SERVICIO_NO_DISPONIBLE',
        correlationId: CORRELATION_ID,
      });
    }
  });
});
