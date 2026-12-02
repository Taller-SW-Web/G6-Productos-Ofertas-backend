// Runs inside the disposable PostgreSQL suite. JWT signatures and DB queries are real.
// Commercial facts below are explicit test fixtures; production keeps its blocked provider.
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import os from 'node:os';
import { Test } from '@nestjs/testing';
import { PromotionsSvcModule } from '../../../../dist/apps/promotions-svc/promotions-svc.module.js';
import { PromotionsConfigService } from '../../../../dist/apps/promotions-svc/infrastructure/config/promotions-config.js';
import { PromotionsPersistence } from '../../../../dist/apps/promotions-svc/infrastructure/persistence/promotions-persistence.js';
import { COUPON_RESOURCES } from '../../../../dist/apps/promotions-svc/coupons/coupon-providers.js';
import { PROMOTIONS_JWKS } from '../../../../dist/apps/promotions-svc/http/promotions-identity.js';
import { COMMERCIAL_CONTEXT } from '../../../../dist/apps/promotions-svc/domain/commercial-context.js';
import { httpContracts } from '../../../../dist/apps/promotions-svc/http/http-contract.generated.js';
import { valid } from '../../../../dist/apps/promotions-svc/http/http-validation.js';
import { PROMOTIONS_CLOCK } from '../../../../dist/apps/promotions-svc/domain/clock.js';
import {
  PROMOTIONS_OPERATION_LOGGER,
  PromotionsOperationLogger,
} from '../../../../dist/apps/promotions-svc/infrastructure/logging/operation-logger.js';
import {
  assertPromotion,
  assertCoupon,
} from '../../../../dist/apps/promotions-svc/domain/promotion-rules.js';

export async function verifyHttpReadQueries(resources, baseConfig, adminPool) {
  const checks = [];
  let performanceProfileWritten = false;
  const policy = {
    pricingOffer: false,
    automaticPromotion: false,
    coupon: false,
  };
  const persistence = new PromotionsPersistence(resources.pool);
  const campaign = {
    name: 'ISOLATED-HTTP',
    discountType: 'PORCENTAJE',
    discountValue: '10',
    modality: 'CUPON',
    state: 'ACTIVO',
    validFrom: '2026-10-01T00:00:00Z',
    validUntil: '2026-12-01T00:00:00Z',
    priority: 1,
    enabledChannels: ['MARKETPLACE'],
  };
  const seeded = await persistence.transaction(async (r) => {
    assertPromotion(campaign, [{ sku: 'HTTP-SKU' }], policy);
    const p = await r.promotions.create(
      campaign,
      [{ sku: 'HTTP-SKU' }],
      policy,
    );
    const c = {
      promotionId: p.id,
      code: 'HTTP_ONLY',
      state: 'ACTIVO',
      maxGlobalUses: 2,
      cancellationPolicy: 'RESTAURAR_EN_CANCELACION',
    };
    assertCoupon(c);
    const coupon = await r.coupons.create(c);
    const draft = await r.promotions.create(
      { ...campaign, name: 'NEVER-ACTIVATED', state: 'INACTIVO' },
      [{ productId: 'HTTP-PRODUCT' }],
      policy,
    );
    const rule = await r.recommendations.create(
      {
        name: 'HTTP-CROSS',
        recommendationType: 'CROSS_SELL',
        originType: 'PRODUCTO',
        originId: 'HTTP-ORIGIN',
        priority: 1,
        state: 'ACTIVO',
        validFrom: campaign.validFrom,
        validUntil: campaign.validUntil,
      },
      [
        { productId: 'HTTP-A', itemOrder: 1 },
        { productId: 'HTTP-OUT', itemOrder: 2 },
      ],
    );
    await r.recommendations.create(
      {
        name: 'HTTP-CROSS-SECOND',
        recommendationType: 'CROSS_SELL',
        originType: 'CATEGORIA',
        originId: 'HTTP-CATEGORY',
        priority: 2,
        state: 'ACTIVO',
        validFrom: campaign.validFrom,
        validUntil: campaign.validUntil,
      },
      [
        { productId: 'HTTP-A', itemOrder: 1 },
        { productId: 'HTTP-B', itemOrder: 2 },
      ],
    );
    return { p, coupon, draft, rule };
  });
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = {
    ...pair.publicKey.export({ format: 'jwk' }),
    kid: 'isolated-http-key',
    alg: 'RS256',
    use: 'sig',
  };
  const config = new PromotionsConfigService({
    ...baseConfig.settings,
    auth: {
      issuer: 'https://isolated.test/auth',
      jwksUrl: 'https://isolated.test/jwks',
    },
  });
  function token(claims = {}) {
    const now = Math.floor(Date.now() / 1000);
    const parts = [
      { alg: 'RS256', kid: key.kid, typ: 'JWT' },
      {
        iss: config.settings.auth.issuer,
        sub: randomUUID(),
        tipo: 'acceso',
        roles: ['GESTOR_COMERCIAL'],
        iat: now,
        exp: now + 600,
        jti: randomUUID(),
        ...claims,
      },
    ].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url'));
    return (
      parts.join('.') +
      '.' +
      sign(
        'RSA-SHA256',
        Buffer.from(parts.join('.')),
        pair.privateKey,
      ).toString('base64url')
    );
  }
  const user = token();
  const service = (scope) =>
    token({
      sub: 'modulo-marketplace',
      tipo: 'servicio',
      aud: ['api-productos'],
      scope,
      roles: undefined,
    });
  const before = await resources.pool.query(
    'SELECT (SELECT count(*)::int FROM promotions.coupon_uses) AS uses, (SELECT count(*)::int FROM promotions.coupon_command_receipts) AS receipts, (SELECT count(*)::int FROM promotions.inbox) AS inbox, (SELECT count(*)::int FROM promotions.outbox) AS outbox',
  );
  let app;
  async function start(facts) {
    const observations = [];
    const builder = Test.createTestingModule({ imports: [PromotionsSvcModule] })
      .overrideProvider(PromotionsConfigService)
      .useValue(config)
      .overrideProvider(PROMOTIONS_CLOCK)
      .useValue({ now: () => new Date('2026-10-22T12:00:00Z') })
      .overrideProvider(COUPON_RESOURCES)
      .useValue({ ...resources, onApplicationShutdown: async () => undefined })
      .overrideProvider(PROMOTIONS_JWKS)
      .useValue(async () => [key])
      .overrideProvider(PROMOTIONS_OPERATION_LOGGER)
      .useValue(
        new PromotionsOperationLogger((line) =>
          observations.push(JSON.parse(line)),
        ),
      );
    if (facts) builder.overrideProvider(COMMERCIAL_CONTEXT).useValue(facts);
    const module = await builder.compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    if (
      !performanceProfileWritten &&
      process.env.G6_PERFORMANCE_HTTP === '1' &&
      facts
    ) {
      performanceProfileWritten = true;
      const profiles = [
        {
          path: '/api/v1/promociones?canal=MARKETPLACE',
          bearer: service('promociones:leer'),
        },
        {
          path: '/api/v1/cupones?pagina=1&tamanio=20',
          bearer: user,
        },
        {
          path: '/api/v1/recomendaciones/reglas?tipo=CROSS_SELL&tamanio=20',
          bearer: user,
        },
        {
          path: '/api/v1/recomendaciones?productoId=HTTP-ORIGIN&canal=MARKETPLACE',
          bearer: service('recomendaciones:leer'),
        },
      ];
      const concurrencyLevels = [1, 8, 32];
      const warmupRequests = 10;
      const samplesPerLevel = 1000;
      const rows = [];
      const latencies = [];
      let totalFailures = 0;
      let totalTimeouts = 0;
      const explainPlans = {};
      if (adminPool) {
        const plans = {
          promotionsList:
            "SELECT * FROM promotions.promotions WHERE modality='CUPON' ORDER BY priority,id LIMIT 20",
          couponList:
            'SELECT * FROM promotions.coupons ORDER BY code,id LIMIT 20',
          recommendationRuleList:
            "SELECT * FROM promotions.recommendation_rules WHERE recommendation_type='CROSS_SELL' ORDER BY priority,id LIMIT 20",
          productRecommendationMatch:
            "SELECT * FROM promotions.recommendation_rules WHERE state='ACTIVO' AND valid_from <= TIMESTAMPTZ '2026-10-22T12:00:00Z' AND valid_until > TIMESTAMPTZ '2026-10-22T12:00:00Z' AND ((origin_type='PRODUCTO' AND origin_id='HTTP-ORIGIN') OR (origin_type='CATEGORIA' AND origin_id='HTTP-CATEGORY')) ORDER BY priority,id",
        };
        for (const [name, statement] of Object.entries(plans)) {
          const result = await adminPool.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
          );
          explainPlans[name] = result.rows[0]['QUERY PLAN'];
        }
      }
      const percentile = (sorted, fraction) =>
        sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
      for (const profileCase of profiles) {
        const { path, bearer } = profileCase;
        const headers = { authorization: 'Bearer ' + bearer };
        const requestTargetAndBearerBytes =
          Buffer.byteLength(`GET ${path} HTTP/1.1\r\n`) +
          Buffer.byteLength(`authorization: Bearer ${bearer}\r\n`);
        for (const concurrency of concurrencyLevels) {
          for (let index = 0; index < warmupRequests; index += 1) {
            const response = await fetch(base + path, {
              headers,
              signal: AbortSignal.timeout(10000),
            });
            await response.arrayBuffer();
            if (!response.ok)
              throw new Error(
                `HTTP profile rejected GET ${path.split('?')[0]} with ${response.status}`,
              );
          }
          if (adminPool)
            await adminPool.query('SELECT pg_stat_statements_reset()');
          const samples = Array.from({ length: samplesPerLevel });
          let levelFailures = 0;
          let levelTimeouts = 0;
          let responseBodyBytes = 0;
          let next = 0;
          let peakPoolTotal = resources.pool.totalCount;
          let peakPoolActive =
            resources.pool.totalCount - resources.pool.idleCount;
          let peakPoolWaiting = resources.pool.waitingCount;
          let monitoring = true;
          const monitor = (async () => {
            while (monitoring) {
              peakPoolTotal = Math.max(
                peakPoolTotal,
                resources.pool.totalCount,
              );
              peakPoolActive = Math.max(
                peakPoolActive,
                resources.pool.totalCount - resources.pool.idleCount,
              );
              peakPoolWaiting = Math.max(
                peakPoolWaiting,
                resources.pool.waitingCount,
              );
              if (monitoring)
                await new Promise((resolveDelay) =>
                  setTimeout(resolveDelay, 100),
                );
            }
          })();
          const started = performance.now();
          await Promise.all(
            Array.from({ length: concurrency }, async () => {
              while (true) {
                const index = next++;
                if (index >= samplesPerLevel) return;
                const startedRequest = performance.now();
                try {
                  const response = await fetch(base + path, {
                    headers,
                    signal: AbortSignal.timeout(10000),
                  });
                  const body = await response.arrayBuffer();
                  samples[index] = performance.now() - startedRequest;
                  if (!response.ok) levelFailures += 1;
                  else responseBodyBytes += body.byteLength;
                } catch (error) {
                  samples[index] = performance.now() - startedRequest;
                  levelFailures += 1;
                  if (error?.name === 'TimeoutError') levelTimeouts += 1;
                }
              }
            }),
          );
          monitoring = false;
          await monitor;
          const durationMs = performance.now() - started;
          const sorted = samples.sort((left, right) => left - right);
          const sqlStats = adminPool
            ? await adminPool.query(
                `SELECT COALESCE(sum(calls),0)::text calls, COALESCE(sum(shared_blks_hit),0)::text shared_blks_hit, COALESCE(sum(shared_blks_read),0)::text shared_blks_read, COALESCE(json_agg(json_build_object('query',left(query,240),'calls',calls,'shared_blks_hit',shared_blks_hit,'shared_blks_read',shared_blks_read)), '[]'::json) statements FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND query NOT LIKE '%pg_stat_statements%'`,
              )
            : { rows: [] };
          latencies.push(...sorted);
          totalFailures += levelFailures;
          totalTimeouts += levelTimeouts;
          rows.push({
            evidenceClass: 'HTTP_PROCESS_BENCHMARK',
            service: 'promotions-svc',
            endpoint: `GET ${path}`,
            variant: process.env.G6_PERFORMANCE_VARIANT ?? 'candidate',
            sha:
              process.env.G6_PERFORMANCE_SHA ??
              process.env.GITHUB_SHA ??
              'local-unset',
            concurrency,
            samples: samplesPerLevel,
            warmupRequests,
            p50Ms: percentile(sorted, 0.5),
            p95Ms: percentile(sorted, 0.95),
            p99Ms: percentile(sorted, 0.99),
            throughputRequestsPerSecond: (samplesPerLevel * 1000) / durationMs,
            durationMs,
            requestUrlBytes: requestTargetAndBearerBytes * samplesPerLevel,
            requestBodyBytes: 0,
            requestTargetAndBearerBytes:
              requestTargetAndBearerBytes * samplesPerLevel,
            responseBodyBytes,
            poolConnectionsObservedAfter: resources.pool.totalCount,
            activeConnectionsObservedAfter:
              resources.pool.totalCount - resources.pool.idleCount,
            poolWaitingClientsObservedAfter: resources.pool.waitingCount,
            peakPoolConnections: peakPoolTotal,
            peakActiveConnections: peakPoolActive,
            peakWaitingClients: peakPoolWaiting,
            failures: levelFailures,
            timeouts: levelTimeouts,
            recovery:
              'not exercised; separate persistence E2E recovery checks remain in CI',
            sqlCalls: Number(sqlStats.rows[0]?.calls ?? 0),
            sharedBlocksHit: Number(sqlStats.rows[0]?.shared_blks_hit ?? 0),
            sharedBlocksRead: Number(sqlStats.rows[0]?.shared_blks_read ?? 0),
            sqlStatements: sqlStats.rows[0]?.statements ?? [],
            buffersAndExplain: explainPlans,
            pool: {
              max: resources.pool.options?.max ?? null,
              totalAfterWindow: resources.pool.totalCount,
              idleAfterWindow: resources.pool.idleCount,
              waitingAfterWindow: resources.pool.waitingCount,
              peakTotal: peakPoolTotal,
              peakActive: peakPoolActive,
              peakWaiting: peakPoolWaiting,
              observationIntervalMs: 100,
              observerOverhead:
                'in-process pg Pool counters; no SQL polling added',
            },
          });
        }
      }
      const profile = {
        schemaVersion: 1,
        evidenceClass: 'HTTP_PROCESS_BENCHMARK',
        benchmark: 'promotions-http-real-postgres-tls',
        service: 'promotions-svc',
        variant: process.env.G6_PERFORMANCE_VARIANT ?? 'candidate',
        sha:
          process.env.G6_PERFORMANCE_SHA ??
          process.env.GITHUB_SHA ??
          'local-unset',
        composition:
          'Nest TestingModule assembled from PromotionsSvcModule; real loopback HTTP listener and isolated PostgreSQL TLS provider; recommendation commercial facts use the existing deterministic test provider, while persisted promotions/coupons/rules use PostgreSQL',
        pairedRun: process.env.G6_PERFORMANCE_PAIR_ID ?? null,
        runner: {
          platform: process.platform,
          architecture: process.arch,
          nodeVersion: process.version,
          cpuCount: os.cpus().length,
          cpuModel: os.cpus()[0]?.model ?? null,
        },
        routeCoverage: profiles.map(({ path }) => `GET ${path}`),
        sampleDefinition:
          '1,000 measured requests per route and concurrency after 10 warmups per route/window',
        recovery:
          'not exercised; service persistence E2E includes its own recovery checks',
        measurement:
          'PostgreSQL pg_stat_statements calls and shared buffer totals reset per route/concurrency window; EXPLAIN ANALYZE BUFFERS plans are representative seeded queries; pool peaks are sampled every 100ms via in-process counters',
        requestBytesDefinition:
          'request-target and bearer line; excludes transport framing and other HTTP headers',
        responseBytesDefinition: 'exact response body bytes',
        results: rows,
        overall: {
          samples: latencies.length,
          p50Ms: percentile(
            [...latencies].sort((left, right) => left - right),
            0.5,
          ),
          p95Ms: percentile(
            [...latencies].sort((left, right) => left - right),
            0.95,
          ),
          p99Ms: percentile(
            [...latencies].sort((left, right) => left - right),
            0.99,
          ),
          failures: totalFailures,
          timeouts: totalTimeouts,
        },
      };
      const { mkdir, writeFile } = await import('node:fs/promises');
      const { join, resolve } = await import('node:path');
      const outputDirectory = resolve(
        process.env.G6_PERFORMANCE_OUTPUT ?? '.ci/performance',
      );
      await mkdir(outputDirectory, { recursive: true });
      await writeFile(
        join(outputDirectory, 'promotions-http-profile.json'),
        `${JSON.stringify(profile, null, 2)}\n`,
      );
      const columns = Object.keys(rows[0] ?? {});
      await writeFile(
        join(outputDirectory, 'promotions-http-profile.csv'),
        `${[columns.join(','), ...rows.map((row) => columns.map((key) => JSON.stringify(row[key])).join(','))].join('\n')}\n`,
      );
    }
    return async (id, path, bearer, body, expected = 200) => {
      const trace = randomUUID();
      const headers = {
        'X-Correlation-Id': trace,
        ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      };
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers,
        ...(body
          ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
        signal: AbortSignal.timeout(7000),
      });
      const data = await response.json();
      assert.equal(response.status, expected, `${id}: ${JSON.stringify(data)}`);
      assert.equal(response.headers.get('x-correlation-id'), trace);
      const matching = observations.filter(
        (entry) =>
          entry.correlation_id === trace && entry.event !== 'commercial_stage',
      );
      if (id === 'evaluarPromociones' || id === 'validarCupon') {
        const stages = observations.filter(
          (entry) =>
            entry.correlation_id === trace &&
            entry.event === 'commercial_stage',
        );
        for (const entry of stages.filter((stage) =>
          [
            'evaluation_total',
            'postgres_promotion_read',
            'basket_processing',
          ].includes(stage.stage),
        )) {
          assert.equal(
            Object.hasOwn(entry, 'deadline_ms'),
            false,
            `${entry.stage} is outside the commercial-context deadline`,
          );
          assert.equal(
            Object.hasOwn(entry, 'budget_remaining_ms'),
            false,
            `${entry.stage} must not report commercial budget`,
          );
        }
        for (const entry of stages.filter(
          (stage) => stage.stage === 'commercial_context',
        )) {
          // Performance comparisons also run this harness on the prior revision.
          assert.ok(
            entry.deadline_ms === 4000 ||
              (entry.deadline_ms === 6000 &&
                body.lines.some((line) => !line.product_id)),
            `Unexpected commercial deadline: ${entry.deadline_ms}`,
          );
        }
      }
      assert.equal(
        matching.length,
        1,
        'exactly one operation observation per request',
      );
      assert.equal(
        matching[0].operation,
        id,
        'static routes must not be attributed to parameterized routes',
      );
      assert.equal(matching[0].status, expected);
      assert.ok(Number.isFinite(matching[0].duration_ms));
      const serialized = JSON.stringify(matching);
      for (const secret of [
        bearer,
        baseConfig.settings.database.password,
        body?.customer_ref,
        body?.coupon_code,
      ].filter(Boolean))
        assert.equal(
          serialized.includes(secret),
          false,
          'no credentials or business identifiers in telemetry',
        );
      if (expected === 200) {
        assert.equal(
          valid(data, httpContracts[id].response),
          true,
          id + ' official response schema',
        );
      } else {
        assert.match(
          response.headers.get('content-type'),
          /^application\/problem\+json/,
        );
        assert.equal(data.correlationId, trace);
        assert.equal(data.status, expected);
        assert.ok(
          httpContracts[id].errors[String(expected)].includes(data.code),
        );
        assert.equal(
          JSON.stringify(data).includes(baseConfig.settings.database.password),
          false,
        );
      }
      return data;
    };
  }
  try {
    let call = await start();
    for (const [id, path] of [
      ['listarPromociones', '/api/v1/promociones?canal=MARKETPLACE'],
      ['listarPromocionesAdmin', '/api/v1/promociones/administracion'],
      ['listarCupones', '/api/v1/cupones'],
      ['listarReglasRecomendacion', '/api/v1/recomendaciones/reglas'],
    ])
      await call(id, path, undefined, undefined, 401);
    await call(
      'listarCupones',
      '/api/v1/cupones',
      service('promociones:leer'),
      undefined,
      403,
    );
    await call(
      'listarPromociones',
      '/api/v1/promociones?canal=MARKETPLACE',
      token({
        sub: 'modulo-ventas',
        tipo: 'servicio',
        aud: ['api-productos'],
        scope: 'promociones:leer',
      }),
      undefined,
      403,
    );
    await call(
      'listarPromociones',
      '/api/v1/promociones?canal=MARKETPLACE',
      service('cupones:validar'),
      undefined,
      403,
    );
    const active = await call(
      'listarPromociones',
      '/api/v1/promociones?canal=MARKETPLACE',
      service('promociones:leer'),
    );
    assert.ok(active.items.some((p) => p.promotion_id === seeded.p.id));
    assert.ok(active.items.every((p) => p.status === 'ACTIVA'));
    await call(
      'listarPromociones',
      '/api/v1/promociones?canal=BAD',
      user,
      undefined,
      400,
    );
    await call(
      'listarPromociones',
      '/api/v1/promociones?canal=MARKETPLACE&vigentes=1',
      user,
      undefined,
      400,
    );
    await call(
      'listarCupones',
      '/api/v1/cupones?pagina=0',
      user,
      undefined,
      400,
    );
    await call(
      'listarCupones',
      '/api/v1/cupones?tamanio=201',
      user,
      undefined,
      400,
    );
    await call(
      'listarCupones',
      '/api/v1/cupones?estado=ACTIVA',
      user,
      undefined,
      400,
    );
    const empty = await call(
      'listarCupones',
      '/api/v1/cupones?estado=INACTIVO',
      user,
    );
    assert.deepEqual(empty.items, []);
    assert.equal(empty.meta.totalPaginas, 0);
    const first = await call(
      'listarCupones',
      '/api/v1/cupones?pagina=1&tamanio=1',
      user,
    );
    const second = await call(
      'listarCupones',
      '/api/v1/cupones?pagina=2&tamanio=1',
      user,
    );
    assert.equal(first.meta.tamanio, 1);
    assert.equal(first.meta.total, second.meta.total);
    assert.notEqual(first.items[0].cuponId, second.items[0].cuponId);
    await call(
      'listarPromocionesAdmin',
      '/api/v1/promociones/administracion?modalidad=CUPON&estado=INACTIVO',
      user,
    );
    await call(
      'listarReglasRecomendacion',
      '/api/v1/recomendaciones/reglas?tipo=CROSS_SELL&tamanio=1',
      user,
    );
    await call(
      'obtenerCuponAdmin',
      '/api/v1/cupones/' + seeded.coupon.id,
      user,
    );
    const draft = await call(
      'obtenerPromocionAdmin',
      '/api/v1/promociones/' + seeded.draft.id,
      user,
    );
    assert.equal(draft.puedeCambiarModalidad, true);
    assert.equal(
      (
        await call(
          'obtenerPromocionAdmin',
          '/api/v1/promociones/' + seeded.p.id,
          user,
        )
      ).puedeCambiarModalidad,
      false,
    );
    await call(
      'obtenerReglaRecomendacion',
      '/api/v1/recomendaciones/reglas/' + seeded.rule.id,
      user,
    );
    for (const [id, path] of [
      ['obtenerCuponAdmin', '/api/v1/cupones/'],
      ['obtenerPromocionAdmin', '/api/v1/promociones/'],
      ['obtenerReglaRecomendacion', '/api/v1/recomendaciones/reglas/'],
    ]) {
      await call(id, path + randomUUID(), user, undefined, 404);
      await call(id, path + 'opaque-invalid-id', user, undefined, 404);
    }
    const basket = {
      channel_id: 'MARKETPLACE',
      lines: [{ sku: 'HTTP-SKU', quantity: 1 }],
    };
    await call(
      'evaluarPromociones',
      '/api/v1/promociones/evaluar',
      service('promociones:evaluar'),
      '{broken',
      400,
    );
    await call(
      'evaluarPromociones',
      '/api/v1/promociones/evaluar',
      service('promociones:evaluar'),
      { ...basket, lines: [] },
      400,
    );
    await call(
      'evaluarPromociones',
      '/api/v1/promociones/evaluar',
      service('promociones:evaluar'),
      basket,
      503,
    );
    await call(
      'validarCupon',
      '/api/v1/cupones/validar',
      service('cupones:validar'),
      { ...basket, coupon_code: 'HTTP_ONLY' },
      503,
    );
    await call(
      'obtenerRecomendaciones',
      '/api/v1/recomendaciones?productoId=HTTP-ORIGIN&canal=MARKETPLACE',
      service('recomendaciones:leer'),
      undefined,
      503,
    );
    checks.push(
      'real HTTP/PG: seven master/list/detail routes, official DTOs, filters/pagination, 400/401/403/404 and explicit production commercial-source gates',
    );
    await app.close();
    app = undefined;
    const fixtureFacts = {
      basket: async (body) => ({
        lines: body.lines.map((l) => ({
          sku: l.sku,
          productId: 'HTTP-PRODUCT',
          quantity: l.quantity,
          regular: '100',
          offer: null,
          currency: 'PEN',
          active: true,
          channelEligible: true,
        })),
      }),
      recommendationOrigin: async (id) => ({
        active: id !== 'HTTP-NONE',
        channelEligible: true,
        categoryId: 'HTTP-CATEGORY',
      }),
      recommendationProducts: async (ids) =>
        new Map(
          ids.map((id) => [
            id,
            {
              active: true,
              channelEligible: true,
              availability: id === 'HTTP-OUT' ? 'AGOTADO' : 'DISPONIBLE',
              currentPrice: null,
            },
          ]),
        ),
    };
    call = await start(fixtureFacts);
    const evaluated = await call(
      'evaluarPromociones',
      '/api/v1/promociones/evaluar',
      service('promociones:evaluar'),
      { ...basket, coupon_code: 'HTTP_ONLY' },
    );
    assert.equal(evaluated.promotion_id, seeded.p.id);
    assert.equal(evaluated.original_amount, 100);
    assert.equal(evaluated.discount_amount, 10);
    assert.equal(evaluated.result_amount, 90);
    for (let i = 0; i < 2; i++)
      assert.equal(
        (
          await call(
            'validarCupon',
            '/api/v1/cupones/validar',
            service('cupones:validar'),
            { ...basket, coupon_code: ' http_only ' },
          )
        ).valid,
        true,
      );
    const missing = await call(
      'validarCupon',
      '/api/v1/cupones/validar',
      service('cupones:validar'),
      { ...basket, coupon_code: 'MISSING' },
    );
    assert.equal(missing.valid, false);
    assert.equal(missing.code, 'CUPON_NO_ENCONTRADO');
    const recs = await call(
      'obtenerRecomendaciones',
      '/api/v1/recomendaciones?productoId=HTTP-ORIGIN&canal=MARKETPLACE',
      service('recomendaciones:leer'),
    );
    assert.deepEqual(
      recs.recommendations.map((r) => r.product_id),
      ['HTTP-A', 'HTTP-B'],
    );
    const noRecs = await call(
      'obtenerRecomendaciones',
      '/api/v1/recomendaciones?productoId=HTTP-NONE&canal=MARKETPLACE',
      service('recomendaciones:leer'),
    );
    assert.deepEqual(noRecs.recommendations, []);
    await app.close();
    app = undefined;
    let timeoutCalls = 0;
    let timeoutSignal;
    call = await start({
      ...fixtureFacts,
      basket: async (_body, _at, signal) => {
        timeoutCalls++;
        timeoutSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () =>
              reject(
                new Error('fixture transport aborted; secret diagnostics'),
              ),
            { once: true },
          );
        });
      },
      recommendationProducts: async () => {
        throw new Error('fixture upstream failure with private customer data');
      },
    });
    await call(
      'evaluarPromociones',
      '/api/v1/promociones/evaluar',
      service('promociones:evaluar'),
      basket,
      503,
    );
    assert.equal(timeoutCalls, 1, 'no implicit commercial retry');
    assert.equal(timeoutSignal.aborted, true, 'deadline reaches the transport');
    await call(
      'obtenerRecomendaciones',
      '/api/v1/recomendaciones?productoId=HTTP-ORIGIN&canal=MARKETPLACE',
      service('recomendaciones:leer'),
      undefined,
      503,
    );
    checks.push(
      'commercial timeout aborts its explicit fixture transport once; upstream errors become sanitized contractual 503, never empty recommendations',
    );
    const after = await resources.pool.query(
      'SELECT (SELECT count(*)::int FROM promotions.coupon_uses) AS uses, (SELECT count(*)::int FROM promotions.coupon_command_receipts) AS receipts, (SELECT count(*)::int FROM promotions.inbox) AS inbox, (SELECT count(*)::int FROM promotions.outbox) AS outbox',
    );
    assert.deepEqual(after.rows, before.rows);
    checks.push(
      'real HTTP/PG with explicit isolated facts: evaluate/validate success and coupon rejection, recommendation ordering/filter/dedupe, zero new uses/receipts/Inbox/Outbox after retries',
    );
    await resources.pool.end();
    await call('listarCupones', '/api/v1/cupones', user, undefined, 503);
    checks.push(
      'closed real PG pool produces sanitized contractual 503 without leaking driver/configuration values',
    );
    return checks;
  } finally {
    await app?.close();
  }
}
