import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ORIGIN_ID,
  REC_1,
  REC_2,
  startFixtureServer,
} from './fixture-server.mjs';
import { HttpCommercialContext } from '../../../dist/apps/promotions-svc/apps/promotions-svc/src/infrastructure/http/commercial-http.js';
import { PromotionsQueryService } from '../../../dist/apps/promotions-svc/apps/promotions-svc/src/http/query-service.js';
import { PromotionsOperationLogger } from '../../../dist/apps/promotions-svc/apps/promotions-svc/src/infrastructure/logging/operation-logger.js';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, idx))];
}

function summarize(samples, totalWallMs, errors, httpCalls) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    samples: samples.length,
    p50Ms: Number(percentile(sorted, 50).toFixed(2)),
    p95Ms: Number(percentile(sorted, 95).toFixed(2)),
    p99Ms: Number(percentile(sorted, 99).toFixed(2)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(2)),
    throughputRps: Number(((samples.length / totalWallMs) * 1000).toFixed(2)),
    errors,
    httpCalls,
  };
}

const persistence = {
  async read(fn) {
    await delay(15);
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
};

function makeReq() {
  return {
    query: { productoId: ORIGIN_ID, canal: 'MARKETPLACE' },
    headers: { 'x-correlation-id': '3201bc5e-c9b5-4fff-81d0-c80827873e2f' },
    header: (n) =>
      n.toLowerCase() === 'x-correlation-id'
        ? '3201bc5e-c9b5-4fff-81d0-c80827873e2f'
        : undefined,
    on: () => {},
    once: () => {},
    off: () => {},
    socket: { destroyed: false },
  };
}

async function runCandidate(name, origin, timeouts) {
  const createSvc = () =>
    new PromotionsQueryService(
      persistence,
      new HttpCommercialContext({ origin, mode: 'RESTRICTED_DEMO' }),
      { now: () => new Date('2026-12-02T21:32:09Z') },
      new PromotionsOperationLogger(() => {}),
      { settings: { recommendationsTimeouts: timeouts } },
    );

  // 10 cold (recreating service/context each time)
  const cold = [];
  let coldErr = 0;
  const coldStart = performance.now();
  for (let i = 0; i < 10; i++) {
    const svc = createSvc();
    const t0 = performance.now();
    try {
      await svc.execute('obtenerRecomendaciones', makeReq());
    } catch {
      coldErr++;
    }
    cold.push(performance.now() - t0);
  }
  const coldWall = performance.now() - coldStart;

  // 20 warm
  const svcWarm = createSvc();
  const warm = [];
  let warmErr = 0;
  const warmStart = performance.now();
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    try {
      await svcWarm.execute('obtenerRecomendaciones', makeReq());
    } catch {
      warmErr++;
    }
    warm.push(performance.now() - t0);
  }
  const warmWall = performance.now() - warmStart;

  // 20 concurrent (concurrency=4)
  const conc = [];
  let concErr = 0;
  const concStart = performance.now();
  for (let batch = 0; batch < 5; batch++) {
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        const t0 = performance.now();
        try {
          await svcWarm.execute('obtenerRecomendaciones', makeReq());
        } catch {
          concErr++;
        }
        conc.push(performance.now() - t0);
      }),
    );
  }
  const concWall = performance.now() - concStart;

  return {
    candidate: name,
    timeouts,
    cold: summarize(cold, coldWall, coldErr, 0),
    warm: summarize(warm, warmWall, warmErr, 0),
    concurrent4: summarize(conc, concWall, concErr, 0),
    rawSamples: { cold, warm, concurrent4: conc },
  };
}

const server = await startFixtureServer({
  originMs: 976,
  rec1Ms: 773,
  rec2Ms: 806,
  inventoryMs: 1072,
  pricingSingleMs: 120,
  pricingBatchMs: 150,
});

try {
  const b = await runCandidate('B (HEAD batch, 4000/6500ms)', server.origin, {
    contextTimeoutMs: 4000,
    requestTimeoutMs: 6500,
  });
  const bCalls = server.requests.length;
  server.requests.length = 0;

  const c = await runCandidate('C (HEAD batch, 5500/6500ms)', server.origin, {
    contextTimeoutMs: 5500,
    requestTimeoutMs: 6500,
  });
  const cCalls = server.requests.length;
  server.requests.length = 0;

  // Transport cancellation check
  const cancelSvc = new PromotionsQueryService(
    persistence,
    new HttpCommercialContext({ origin: server.origin, mode: 'RESTRICTED_DEMO' }),
    { now: () => new Date('2026-12-02T21:32:09Z') },
    new PromotionsOperationLogger(() => {}),
    { settings: { recommendationsTimeouts: { contextTimeoutMs: 4000, requestTimeoutMs: 4500 } } },
  );
  // Force commercial timeout on B (4000ms) or check aborted requests in server
  const out = {
    note: 'Controlled local HTTP fixture benchmark (not Azure certification). p99 with n=10..20 has low statistical resolution. Persistence is fixture (does not measure real PgPool).',
    candidates: {
      B: { ...b, totalHttpCalls: bCalls },
      C: { ...c, totalHttpCalls: cCalls },
    },
  };
  writeFileSync(
    resolve('scripts/h6/recommendations/benchmark-results.json'),
    JSON.stringify(out, null, 2),
  );
  console.log(
    JSON.stringify({
      B_cold_p50: b.cold.p50Ms,
      B_cold_err: b.cold.errors,
      C_cold_p50: c.cold.p50Ms,
      C_cold_err: c.cold.errors,
      C_warm_p95: c.warm.p95Ms,
      C_conc_p95: c.concurrent4.p95Ms,
      C_totalCalls: cCalls,
    }),
  );
  void cancelSvc;
} finally {
  await server.close();
}
