import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Request } from 'express';
import { HttpCommercialContext } from '../../../apps/promotions-svc/src/infrastructure/http/commercial-http.js';
import { PromotionsQueryService } from '../../../apps/promotions-svc/src/http/query-service.js';
import { PromotionsOperationLogger } from '../../../apps/promotions-svc/src/infrastructure/logging/operation-logger.js';

const ORIGIN_ID = 'abab3400-46eb-58f7-78d5-8204418b60d9';
const REC_1 = '11111111-1111-4111-8111-111111111111';
const REC_2 = '22222222-2222-4222-8222-222222222222';
const REC_24_IDS = [
  '33333333-3333-4333-8333-333333333331',
  '33333333-3333-4333-8333-333333333332',
  '33333333-3333-4333-8333-333333333333',
  '33333333-3333-4333-8333-333333333334',
  '33333333-3333-4333-8333-333333333335',
  '33333333-3333-4333-8333-333333333336',
];

const benchmarkEnabled = process.env.H6_RECOMMENDATIONS_BENCHMARK === '1';
const benchmarkDescribe = benchmarkEnabled ? describe : describe.skip;

benchmarkDescribe('H6 differential candidate runner', () => {
  const candidate = process.env.H6_CANDIDATE ?? '';
  const fixtureUrl = process.env.H6_FIXTURE_URL ?? '';
  const outFile = process.env.H6_OUT_FILE ?? '';
  const contextTimeoutMs = Number(process.env.H6_CONTEXT_TIMEOUT_MS ?? '5500');
  const requestTimeoutMs = Number(process.env.H6_REQUEST_TIMEOUT_MS ?? '6500');
  const is24Sku = process.env.H6_SCENARIO === '24sku';

  it(`runs candidate ${candidate} across recreated, warm, and concurrent scenarios`, async () => {
    expect(['A', 'B', 'C']).toContain(candidate);
    const parsed = new URL(fixtureUrl);
    expect(parsed.protocol).toBe('http:');
    expect(parsed.hostname).toBe('127.0.0.1');
    expect(outFile.length).toBeGreaterThan(0);

    const persistence = {
      async read(fn: (r: unknown) => Promise<unknown>) {
        await delay(15);
        return fn({
          queries: {
            hasActiveRules: async () => true,
            matchingRules: async () => [
              {
                id: 'RULE-1',
                recommendationType: 'CROSS_SELL',
                priority: 1,
                items: is24Sku
                  ? REC_24_IDS.map((productId, idx) => ({
                      productId,
                      itemOrder: idx + 1,
                    }))
                  : [
                      { productId: REC_1, itemOrder: 1 },
                      { productId: REC_2, itemOrder: 2 },
                    ],
              },
            ],
          },
        });
      },
    };

    const createSvc = () => {
      const facts = new HttpCommercialContext({
        origin: fixtureUrl,
        mode: 'RESTRICTED_DEMO',
      });
      const clock = { now: () => new Date('2026-12-02T21:32:09Z') };
      const logger = new PromotionsOperationLogger(() => {});
      if (candidate === 'A') {
        return Reflect.construct(PromotionsQueryService, [
          persistence,
          facts,
          clock,
          logger,
        ]) as PromotionsQueryService;
      }
      return Reflect.construct(PromotionsQueryService, [
        persistence,
        facts,
        clock,
        logger,
        {
          settings: {
            recommendationsTimeouts: { contextTimeoutMs, requestTimeoutMs },
          },
        },
      ]) as PromotionsQueryService;
    };

    const makeReq = (correlationId: string) =>
      ({
        query: { productoId: ORIGIN_ID, canal: 'MARKETPLACE' },
        headers: { 'x-correlation-id': correlationId },
        header: (n: string) =>
          n.toLowerCase() === 'x-correlation-id' ? correlationId : undefined,
        on: () => {},
        once: () => {},
        off: () => {},
        socket: { destroyed: false },
      }) as unknown as Request;

    const runOne = async (svc: PromotionsQueryService, scenario: string) => {
      const correlationId = randomUUID();
      const t0 = performance.now();
      try {
        const res = (await svc.execute(
          'obtenerRecomendaciones',
          makeReq(correlationId),
        )) as { recommendations: unknown[] };
        return {
          candidate,
          scenario,
          correlationId,
          durationMs: performance.now() - t0,
          outcome: 'success',
          recommendations: res.recommendations,
          errorCode: null,
        };
      } catch (err) {
        return {
          candidate,
          scenario,
          correlationId,
          durationMs: performance.now() - t0,
          outcome: 'error',
          recommendations: null,
          errorCode: err instanceof Error ? err.message : 'UNKNOWN_ERROR',
        };
      }
    };

    const samples = [];
    const wallMsByScenario: Record<string, number> = {};

    const recCount = is24Sku ? 5 : 10;
    const warmCount = is24Sku ? 10 : 20;
    const concBatches = is24Sku ? 3 : 5;

    const recStart = performance.now();
    for (let i = 0; i < recCount; i++) {
      samples.push(await runOne(createSvc(), 'recreated_context'));
    }
    wallMsByScenario.recreated_context = performance.now() - recStart;

    const warmSvc = createSvc();
    const warmStart = performance.now();
    for (let i = 0; i < warmCount; i++) {
      samples.push(await runOne(warmSvc, 'warm'));
    }
    wallMsByScenario.warm = performance.now() - warmStart;

    const concStart = performance.now();
    for (let b = 0; b < concBatches; b++) {
      const batch = await Promise.all(
        Array.from({ length: 4 }, () => runOne(warmSvc, 'concurrent_4')),
      );
      samples.push(...batch);
    }
    wallMsByScenario.concurrent_4 = performance.now() - concStart;

    writeFileSync(
      outFile,
      JSON.stringify({ candidate, wallMsByScenario, samples }, null, 2),
    );
    expect(samples).toHaveLength(is24Sku ? 27 : 50);
  }, 180000);
});
