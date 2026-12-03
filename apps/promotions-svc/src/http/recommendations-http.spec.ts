import { HttpAdapterHost } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PromotionsProblemFilter,
  PromotionsQueryController,
} from './query-controller.js';
import { PromotionsQueryService } from './query-service.js';
import { PromotionsQueryGuard } from './promotions-identity.js';
import {
  COMMERCIAL_CONTEXT,
  type CommercialContext,
} from '../domain/commercial-context.js';
import { PROMOTIONS_CLOCK } from '../domain/clock.js';
import {
  PROMOTIONS_OPERATION_LOGGER,
  PromotionsOperationLogger,
} from '../infrastructure/logging/operation-logger.js';
import { PromotionsPersistence } from '../infrastructure/persistence/promotions-persistence.js';
import { PromotionsConfigService } from '../infrastructure/config/promotions-config.js';
import { PromotionsDependencyTimeout } from '../infrastructure/resilience/deadline.js';

const ORIGIN_ID = 'abab3400-46eb-58f7-78d5-8204418b60d9';
const REC_1 = '11111111-1111-4111-8111-111111111111';
const REC_2 = '22222222-2222-4222-8222-222222222222';
const CORR_ID = '3201bc5e-c9b5-4fff-81d0-c80827873e2f';

describe('Recommendations HTTP controller + PromotionsProblemFilter (P0-01 & P0-02)', () => {
  async function createApp(
    persistence: Partial<PromotionsPersistence>,
    facts: CommercialContext,
    timeouts = { contextTimeoutMs: 5500, requestTimeoutMs: 6500 },
  ): Promise<{ app: INestApplication; baseUrl: string }> {
    const logger = new PromotionsOperationLogger(() => {});
    const moduleRef = await Test.createTestingModule({
      controllers: [PromotionsQueryController],
      providers: [
        PromotionsQueryService,
        { provide: PromotionsPersistence, useValue: persistence },
        { provide: COMMERCIAL_CONTEXT, useValue: facts },
        {
          provide: PROMOTIONS_CLOCK,
          useValue: { now: () => new Date('2026-12-02T21:32:09Z') },
        },
        { provide: PROMOTIONS_OPERATION_LOGGER, useValue: logger },
        {
          provide: PromotionsConfigService,
          useValue: { settings: { recommendationsTimeouts: timeouts } },
        },
      ],
    })
      .overrideGuard(PromotionsQueryGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const app = moduleRef.createNestApplication();
    app.useGlobalFilters(
      new PromotionsProblemFilter(moduleRef.get(HttpAdapterHost), logger),
    );
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    return { app, baseUrl: `http://127.0.0.1:${addr.port}` };
  }

  const baseFacts: CommercialContext = {
    async basket() {
      throw new Error('unused');
    },
    async couponLines() {
      throw new Error('unused');
    },
    async verifyCouponCatalogLines() {},
    async recommendationOrigin() {
      return {
        active: true,
        channelEligible: true,
        categoryId: 'CAT-1',
      };
    },
    async recommendationProducts(ids) {
      return new Map(
        ids.map((id) => [
          id,
          {
            active: true,
            channelEligible: true,
            availability: 'DISPONIBLE' as const,
            currentPrice: 99,
          },
        ]),
      );
    },
  };

  it('maps commercial timeout, full request timeout, and pool acquire timeout to HTTP 503 with X-Correlation-Id, unexpected errors to 500, and empty rules to 200', async () => {
    let scenario: 'empty' | 'commercialTimeout' | 'poolTimeout' | 'unexpected' =
      'empty';
    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        if (scenario === 'poolTimeout') {
          throw new PromotionsDependencyTimeout();
        }
        if (scenario === 'unexpected') {
          throw new Error('UNEXPECTED_BUG');
        }
        return fn({
          queries: {
            hasActiveRules: async () => scenario !== 'empty',
            matchingRules: async () => [
              {
                id: 'RULE-1',
                recommendationType: 'CROSS_SELL',
                priority: 1,
                items: [{ productId: REC_1, itemOrder: 1 }],
              },
            ],
          },
        });
      },
    } as unknown as PromotionsPersistence;

    const facts: CommercialContext = {
      ...baseFacts,
      async recommendationProducts(ids, ch, sig, ctx) {
        if (scenario === 'commercialTimeout') {
          throw new PromotionsDependencyTimeout();
        }
        return baseFacts.recommendationProducts(ids, ch, sig, ctx);
      },
    };

    const { app, baseUrl } = await createApp(persistence, facts);
    try {
      const call = () =>
        fetch(
          `${baseUrl}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
          { headers: { 'X-Correlation-Id': CORR_ID } },
        );

      scenario = 'empty';
      const r200 = await call();
      expect(r200.status).toBe(200);
      expect(await r200.json()).toEqual({ recommendations: [] });

      for (const s of ['commercialTimeout', 'poolTimeout'] as const) {
        scenario = s;
        const r503 = await call();
        expect(r503.status).toBe(503);
        expect(r503.headers.get('x-correlation-id')).toBe(CORR_ID);
        const body = (await r503.json()) as Record<string, unknown>;
        expect(body.code).toBe('SERVICIO_NO_DISPONIBLE');
        expect(body.correlationId).toBe(CORR_ID);
      }

      scenario = 'unexpected';
      const r500 = await call();
      expect(r500.status).toBe(500);
      const body500 = (await r500.json()) as Record<string, unknown>;
      expect(body500.code).toBe('ERROR_INTERNO');
    } finally {
      await app.close();
    }
  });

  it('executes orchestration flow with simulated commercial dependencies (5500/6500ms)', async () => {
    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        await delay(60);
        return fn({
          queries: {
            hasActiveRules: async () => true,
            matchingRules: async () => [
              {
                id: 'RULE-1',
                recommendationType: 'CROSS_SELL',
                priority: 1,
                items: [
                  { productId: REC_1, itemOrder: 1 },
                  { productId: REC_2, itemOrder: 2 },
                ],
              },
            ],
          },
        });
      },
    } as unknown as PromotionsPersistence;

    const makeFacts = (pricingMs: number): CommercialContext => ({
      ...baseFacts,
      async recommendationOrigin() {
        await delay(976);
        return { active: true, channelEligible: true, categoryId: 'CAT-1' };
      },
      async recommendationProducts(ids, _ch, signal) {
        await Promise.all([
          delay(773, undefined, { signal }),
          delay(806, undefined, { signal }),
        ]);
        await delay(1072, undefined, { signal });
        await delay(pricingMs, undefined, { signal });
        return new Map(
          ids.map((id) => [
            id,
            {
              active: true,
              channelEligible: true,
              availability: 'DISPONIBLE' as const,
              currentPrice: 99,
            },
          ]),
        );
      },
    });

    const req = {
      query: { productoId: ORIGIN_ID, canal: 'MARKETPLACE' },
      headers: { 'x-correlation-id': CORR_ID },
      header: (name: string) =>
        name.toLowerCase() === 'x-correlation-id' ? CORR_ID : undefined,
      on: () => {},
      once: () => {},
      off: () => {},
      socket: { destroyed: false },
    } as unknown as Request;

    // Candidate C: batch (150ms) + 5500/6500ms
    const logger = new PromotionsOperationLogger(() => {});
    const svcC = new PromotionsQueryService(
      persistence,
      makeFacts(150),
      { now: () => new Date('2026-12-02T21:32:09Z') },
      logger,
      {
        settings: {
          recommendationsTimeouts: {
            contextTimeoutMs: 5500,
            requestTimeoutMs: 6500,
          },
        },
      } as PromotionsConfigService,
    );
    const t0 = performance.now();
    const resC = (await svcC.execute('obtenerRecomendaciones', req)) as {
      recommendations: Array<{ product_id: string }>;
    };
    const elapsedC = performance.now() - t0;
    expect(resC.recommendations.map((r) => r.product_id)).toEqual([
      REC_1,
      REC_2,
    ]);
    expect(elapsedC).toBeLessThan(5500);
    console.info(
      JSON.stringify({
        candidate: 'C',
        elapsedMs: elapsedC,
        count: resC.recommendations.length,
      }),
    );
  });

  it('A. triggers commercial timeout (80ms) via NestJS HTTP and aborts recommendationOrigin', async () => {
    let signalAborted = false;
    let postExpiryCalled = false;
    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        return fn({
          queries: {
            hasActiveRules: async () => true,
            matchingRules: async () => {
              postExpiryCalled = true;
              return [];
            },
          },
        });
      },
    } as unknown as PromotionsPersistence;

    const facts: CommercialContext = {
      ...baseFacts,
      async recommendationOrigin(_id, _ch, signal) {
        signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        await delay(500);
        return { active: true, channelEligible: true, categoryId: 'CAT-1' };
      },
    };

    const { app, baseUrl } = await createApp(persistence, facts, {
      contextTimeoutMs: 80,
      requestTimeoutMs: 120,
    });
    try {
      const started = performance.now();
      const res = await fetch(
        `${baseUrl}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
        { headers: { 'X-Correlation-Id': CORR_ID } },
      );
      const elapsed = performance.now() - started;
      expect(res.status).toBe(503);
      expect(res.headers.get('x-correlation-id')).toBe(CORR_ID);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe('SERVICIO_NO_DISPONIBLE');
      expect(body.correlationId).toBe(CORR_ID);
      expect(elapsed).toBeGreaterThanOrEqual(70);
      expect(elapsed).toBeLessThan(400);
      expect(signalAborted).toBe(true);
      expect(postExpiryCalled).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('B. triggers full outer timeout (120ms) in hasActiveRules before commercial context, aborts persistence signal, and never calls recommendationOrigin', async () => {
    let persistenceAborted = false;
    let originCalls = 0;
    let resolveRules!: (v: boolean) => void;
    const persistence = {
      async read(
        fn: (r: unknown) => Promise<unknown>,
        options?: { signal?: AbortSignal },
      ) {
        options?.signal?.addEventListener('abort', () => {
          persistenceAborted = true;
        });
        return fn({
          queries: {
            hasActiveRules: () =>
              new Promise<boolean>((resolve) => {
                resolveRules = resolve;
              }),
            matchingRules: async () => [],
          },
        });
      },
    } as unknown as PromotionsPersistence;

    const facts: CommercialContext = {
      ...baseFacts,
      async recommendationOrigin() {
        originCalls++;
        return { active: true, channelEligible: true, categoryId: 'CAT-1' };
      },
    };

    const { app, baseUrl } = await createApp(persistence, facts, {
      contextTimeoutMs: 80,
      requestTimeoutMs: 120,
    });
    try {
      const started = performance.now();
      const res = await fetch(
        `${baseUrl}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
        { headers: { 'X-Correlation-Id': CORR_ID } },
      );
      const elapsed = performance.now() - started;
      expect(res.status).toBe(503);
      expect(res.headers.get('x-correlation-id')).toBe(CORR_ID);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code).toBe('SERVICIO_NO_DISPONIBLE');
      expect(body.correlationId).toBe(CORR_ID);
      expect(elapsed).toBeGreaterThanOrEqual(105);
      expect(elapsed).toBeLessThan(400);
      expect(persistenceAborted).toBe(true);
      resolveRules(true);
      await delay(20);
      expect(originCalls).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('aborts service AbortSignal when HTTP consumer disconnects prematurely', async () => {
    let serviceSignalAborted = false;
    let reachedSlowDep = false;
    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        return fn({
          queries: {
            hasActiveRules: async () => true,
            matchingRules: async () => [],
          },
        });
      },
    } as unknown as PromotionsPersistence;

    const facts: CommercialContext = {
      ...baseFacts,
      async recommendationOrigin(_id, _ch, signal) {
        reachedSlowDep = true;
        signal?.addEventListener('abort', () => {
          serviceSignalAborted = true;
        });
        await delay(500);
        return { active: true, channelEligible: true, categoryId: 'CAT-1' };
      },
    };

    const { app, baseUrl } = await createApp(persistence, facts);
    try {
      const ac = new AbortController();
      const p = fetch(
        `${baseUrl}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
        { headers: { 'X-Correlation-Id': CORR_ID }, signal: ac.signal },
      );
      await delay(40);
      expect(reachedSlowDep).toBe(true);
      ac.abort();
      await expect(p).rejects.toThrow();
      await delay(30);
      expect(serviceSignalAborted).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('closes real HttpCommercialContext HTTP transport on consumer disconnect after fixture barrier without starting new batches', async () => {
    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    const { HttpCommercialContext } =
      await import('../infrastructure/http/commercial-http.js');
    let earlyCloseObserved = false;
    let invCalls = 0;
    let resolveArrived!: () => void;
    const arrived = new Promise<void>((r) => {
      resolveArrived = r;
    });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      if (url.pathname.includes('/productos/')) {
        resolveArrived();
        res.on('close', () => {
          if (!res.writableFinished) earlyCloseObserved = true;
        });
        await delay(500);
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({}));
        }
        return;
      }
      if (url.pathname.endsWith('/inventario/disponibilidad/comercial')) {
        invCalls++;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address() as { port: number };
    const realFacts = new HttpCommercialContext({
      origin: `http://127.0.0.1:${addr.port}`,
      mode: 'RESTRICTED_DEMO',
    });
    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        return fn({
          queries: {
            hasActiveRules: async () => true,
            matchingRules: async () => [],
          },
        });
      },
    } as unknown as PromotionsPersistence;
    const { app, baseUrl } = await createApp(persistence, realFacts);
    try {
      const ac = new AbortController();
      const p = fetch(
        `${baseUrl}/api/v1/recomendaciones?productoId=${ORIGIN_ID}&canal=MARKETPLACE`,
        { headers: { 'X-Correlation-Id': CORR_ID }, signal: ac.signal },
      );
      await arrived;
      ac.abort();
      await expect(p).rejects.toThrow();
      await delay(30);
      expect(earlyCloseObserved).toBe(true);
      expect(invCalls).toBe(0);
    } finally {
      await app.close();
      server.close();
    }
  });
});
