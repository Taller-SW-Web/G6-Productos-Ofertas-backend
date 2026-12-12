import { Logger } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { vi } from 'vitest';
import { ComboError, CombosSvcService } from './combos-svc.service.js';
import { IntegrationFailure } from './integrations/catalog-sku-context.client.js';
import type { CombosDatabase } from './persistence/combos.database.js';
import type { CombosRepository } from './persistence/combos.repository.js';
import type { CombosServiceIdentity } from './integrations/combos-service-identity.js';

describe('CombosSvcService validateReferences parallelization', () => {
  const originalEnv = { ...process.env };
  let server: Server;
  let origin: string;
  let catalogDelayMs = 0;
  let pricingDelayMs = 0;
  let catalogStatus = 200;
  let pricingStatus = 200;
  let pricingAborted = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://fixture.invalid');
      const isCatalog = url.pathname.includes('/productos/skus/');
      const delay = isCatalog ? catalogDelayMs : pricingDelayMs;
      const status = isCatalog ? catalogStatus : pricingStatus;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (!isCatalog) {
        req.on('close', () => {
          if (!res.writableEnded) {
            pricingAborted = true;
            if (timer) clearTimeout(timer);
          }
        });
      }
      const send = () => {
        if (res.writableEnded) return;
        if (isCatalog) {
          if (status === 404) {
            res.writeHead(404, { 'content-type': 'application/problem+json' });
            res.end(JSON.stringify({ status: 404, code: 'SKU_NO_ENCONTRADO' }));
            return;
          }
          res.writeHead(status, { 'content-type': 'application/json' });
          const sku = decodeURIComponent(
            url.pathname.slice(
              '/api/v1/productos/skus/'.length,
              -'/contexto'.length,
            ),
          );
          res.end(
            JSON.stringify({
              sku,
              productId: 'prod-' + sku,
              isVariant: false,
              active: true,
              eligible: true,
            }),
          );
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        if (status !== 200) {
          res.end(JSON.stringify({ status, code: 'SERVICIO_NO_DISPONIBLE' }));
          return;
        }
        const skus = (url.searchParams.get('skus') ?? '')
          .split(',')
          .filter(Boolean);
        res.end(
          JSON.stringify({
            items: skus.map((sku) => ({
              sku,
              precio_regular: 100,
              precio_oferta: null,
              currency: 'PEN',
              channel_id: null,
              valid_from: '2026-01-01T00:00:00Z',
              valid_until: null,
              price_version: 1,
              vigencia_id: 'v-1',
              origen: 'PRODUCTO',
            })),
          }),
        );
      };
      if (delay > 0) timer = setTimeout(send, delay).unref();
      else send();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Missing port');
    origin = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(() => {
    catalogDelayMs = 0;
    pricingDelayMs = 0;
    catalogStatus = 200;
    pricingStatus = 200;
    pricingAborted = false;
    process.env.COMBOS_CATALOG_URL = origin;
    process.env.COMBOS_PRICING_URL = origin;
    process.env.COMBOS_CATALOG_CONTEXT_AUTHORIZED = 'true';
  });

  afterAll(async () => {
    process.env = originalEnv;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function makeService() {
    const comboId = '00000000-0000-4000-8000-000000000001';
    const repository = {
      create: vi.fn(async () => comboId),
      get: vi.fn(async () => ({
        combo: {
          id: comboId,
          status: 'ACTIVO',
          comboPrice: '150.00',
          currency: 'PEN',
          name: 'Combo Paralelo',
          description: null,
          version: 1n,
        },
        components: [
          { sku: 'SKU-1', quantity: 1 },
          { sku: 'SKU-2', quantity: 1 },
        ],
      })),
    } as unknown as CombosRepository;
    const identity = {
      authorization: vi.fn(async () => 'Bearer synthetic-token'),
      invalidate: vi.fn(),
    } as unknown as CombosServiceIdentity;
    return {
      service: new CombosSvcService({} as CombosDatabase, repository, identity),
      repository,
    };
  }

  it('REACT reconcilia un componente reactivado sin reactivar administrativamente el combo', async () => {
    const { repository } = makeService();
    const aggregate = (await repository.get(
      '00000000-0000-4000-8000-000000000001',
    ))!;
    const projections = aggregate.components.map((item, index) => ({
      id: String(index),
      catalogDeactivated: true,
      catalogObservedAt: new Date(),
    }));
    const repo = {
      get: vi.fn(async () => ({
        ...aggregate,
        components: aggregate.components.map((item, index) => ({
          ...item,
          id: String(index),
        })),
      })),
      projections: vi.fn(async () => projections),
    };
    const identity = {
      authorization: vi.fn(async () => 'Bearer fixture'),
      invalidate: vi.fn(),
    };
    const service = new CombosSvcService(
      {} as CombosDatabase,
      repo as unknown as CombosRepository,
      identity as unknown as CombosServiceIdentity,
    );
    const id = '00000000-0000-4000-8000-000000000001';
    expect((await service.evaluateEligibility(id)).commercialEligibility).toBe(
      'ELEGIBLE',
    );
    aggregate.combo.status = 'INACTIVO';
    expect((await service.evaluateEligibility(id)).commercialEligibility).toBe(
      'INELEGIBLE',
    );
    expect(aggregate.combo.status).toBe('INACTIVO');
    catalogStatus = 503;
    expect(
      (await service.evaluateEligibility(id)).components.every(
        (item) => item.status === 'INDETERMINADO',
      ),
    ).toBe(true);
  });

  it('overlaps Catalog context and Pricing batch reads in parallel during create', async () => {
    catalogDelayMs = 250;
    pricingDelayMs = 250;
    const { service, repository } = makeService();
    const started = performance.now();
    const created = await service.create({
      nombre: 'Combo Paralelo',
      precioCombo: 150,
      componentes: [
        { sku: 'SKU-1', cantidad: 1 },
        { sku: 'SKU-2', cantidad: 1 },
      ],
    });
    const elapsed = performance.now() - started;
    expect(created.combo_id).toBe('00000000-0000-4000-8000-000000000001');
    expect(elapsed).toBeLessThan(420);
    expect(repository.create).toHaveBeenCalledOnce();
  });

  it('preserves Catalog 404 precedence and aborts hanging Pricing when SKU is missing', async () => {
    catalogStatus = 404;
    pricingDelayMs = 2000;
    const { service, repository } = makeService();
    const started = performance.now();
    await expect(
      service.create({
        nombre: 'Combo Invalido',
        precioCombo: 150,
        componentes: [
          { sku: 'SKU-1', cantidad: 1 },
          { sku: 'SKU-2', cantidad: 1 },
        ],
      }),
    ).rejects.toMatchObject({ status: 404, code: 'SKU_NO_ENCONTRADO' });
    expect(performance.now() - started).toBeLessThan(1000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pricingAborted).toBe(true);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('fails closed with 503 when Pricing fails after Catalog succeeds', async () => {
    pricingStatus = 503;
    const { service, repository } = makeService();
    await expect(
      service.create({
        nombre: 'Combo Pricing Fail',
        precioCombo: 150,
        componentes: [
          { sku: 'SKU-1', cantidad: 1 },
          { sku: 'SKU-2', cantidad: 1 },
        ],
      }),
    ).rejects.toBeInstanceOf(ComboError);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('devuelve disponibilidad estructurada NO_VERIFICABLE con motivo explícito (G6-01)', async () => {
    const { service } = makeService();
    const result = await service.availability(
      '00000000-0000-4000-8000-000000000001',
    );
    expect(result).toMatchObject({
      comboId: '00000000-0000-4000-8000-000000000001',
      status: 'ACTIVO',
      verificable: false,
      estado: 'NO_VERIFICABLE',
      cantidadInformativa: null,
      estadoActualizacion: 'INCOMPLETA',
    });
    expect(typeof result.motivo).toBe('string');
    expect(result.motivo.length).toBeGreaterThan(10);
  });

  it('reactiva combo INACTIVO y maneja idempotencia, 404, 409 VERSION_CONFLICT y 422 SKU_INACTIVO (G6-01)', async () => {
    const comboId = '00000000-0000-4000-8000-000000000001';
    let currentStatus: 'ACTIVO' | 'INACTIVO' = 'INACTIVO';
    const repository = {
      get: vi.fn(async () => ({
        combo: {
          id: comboId,
          status: currentStatus,
          comboPrice: '150.00',
          currency: 'PEN',
          name: 'Combo Reactivable',
          description: null,
          version: 2n,
        },
        components: [
          { sku: 'SKU-1', quantity: 1 },
          { sku: 'SKU-2', quantity: 2 },
        ],
      })),
      reactivate: vi.fn(async () => {
        currentStatus = 'ACTIVO';
        return 'REACTIVATED' as const;
      }),
    } as unknown as CombosRepository;
    const identity = {
      authorization: vi.fn(async () => 'Bearer synthetic-token'),
      invalidate: vi.fn(),
    } as unknown as CombosServiceIdentity;
    const service = new CombosSvcService(
      {} as CombosDatabase,
      repository,
      identity,
    );

    const reactivated = await service.reactivate(comboId, { version: 2 });
    expect(reactivated.status).toBe('ACTIVO');
    expect(repository.reactivate).toHaveBeenCalledOnce();

    // Idempotente si ya está ACTIVO
    const idempotent = await service.reactivate(comboId, { version: 2 });
    expect(idempotent.status).toBe('ACTIVO');
    expect(repository.reactivate).toHaveBeenCalledOnce();

    // VERSION_CONFLICT 409
    currentStatus = 'INACTIVO';
    await expect(
      service.reactivate(comboId, { version: 1 }),
    ).rejects.toMatchObject({ status: 409, code: 'VERSION_CONFLICT' });

    // SKU_INACTIVO 422 cuando Catálogo devuelve 404 para componente
    catalogStatus = 404;
    await expect(
      service.reactivate(comboId, { version: 2 }),
    ).rejects.toMatchObject({ status: 422, code: 'SKU_INACTIVO' });
    catalogStatus = 200;

    // 404 cuando combo no existe
    (repository.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    await expect(service.reactivate(comboId)).rejects.toMatchObject({
      status: 404,
      code: 'COMBO_NO_ENCONTRADO',
    });
  });

  it('rechaza con 503 y traza stage=config cuando falta COMBOS_CATALOG_CONTEXT_AUTHORIZED o URLs (P0-COMBOS-503)', async () => {
    delete process.env.COMBOS_CATALOG_CONTEXT_AUTHORIZED;
    const errorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      const { service, repository } = makeService();
      await expect(
        service.create(
          {
            nombre: 'Combo Sin Autorizacion',
            precioCombo: 150,
            componentes: [
              { sku: 'SKU-1', cantidad: 1 },
              { sku: 'SKU-2', cantidad: 1 },
            ],
          },
          '3d241431-5e0c-444d-9108-456c0fb041a9',
        ),
      ).rejects.toMatchObject({ status: 503, code: 'SERVICIO_NO_DISPONIBLE' });
      expect(repository.create).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledOnce();
      const logged = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as Record<
        string,
        unknown
      >;
      expect(logged).toEqual({
        event: 'combos_dependency_unavailable',
        stage: 'config',
        dependency: 'COMBOS_CONFIG',
        reason: 'CATALOG_CONTEXT_NOT_AUTHORIZED',
        correlation_id: '3d241431-5e0c-444d-9108-456c0fb041a9',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('traza stage=m2m_token en 503 cuando falla la emisión M2M sin filtrar credenciales', async () => {
    const errorSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    try {
      const repository = { create: vi.fn() } as unknown as CombosRepository;
      const identity = {
        authorization: vi.fn(async () => {
          throw new IntegrationFailure('CATALOG', 'AUTH_UNAVAILABLE');
        }),
        invalidate: vi.fn(),
      } as unknown as CombosServiceIdentity;
      const service = new CombosSvcService(
        {} as CombosDatabase,
        repository,
        identity,
      );
      await expect(
        service.create(
          {
            nombre: 'Combo M2M Fail',
            precioCombo: 150,
            componentes: [
              { sku: 'SKU-1', cantidad: 1 },
              { sku: 'SKU-2', cantidad: 1 },
            ],
          },
          'corr-m2m-fail',
        ),
      ).rejects.toMatchObject({ status: 503, code: 'SERVICIO_NO_DISPONIBLE' });
      expect(errorSpy).toHaveBeenCalledOnce();
      const rawLog = String(errorSpy.mock.calls[0]?.[0]);
      expect(JSON.parse(rawLog)).toEqual({
        event: 'combos_dependency_unavailable',
        stage: 'm2m_token',
        dependency: 'CATALOG',
        reason: 'AUTH_UNAVAILABLE',
        correlation_id: 'corr-m2m-fail',
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    [401, 'SERVICE_AUTHENTICATION_FAILED'],
    [403, 'SERVICE_AUTHORIZATION_FAILED'],
    [503, 'UNAVAILABLE'],
  ])(
    'traza stage=catalog para Catalog %i en 503',
    async (statusCode, expectedReason) => {
      catalogStatus = statusCode;
      const errorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { service, repository } = makeService();
        await expect(
          service.create(
            {
              nombre: 'Combo Catalog Fail',
              precioCombo: 150,
              componentes: [
                { sku: 'SKU-1', cantidad: 1 },
                { sku: 'SKU-2', cantidad: 1 },
              ],
            },
            `corr-cat-${statusCode}`,
          ),
        ).rejects.toMatchObject({
          status: 503,
          code: 'SERVICIO_NO_DISPONIBLE',
        });
        expect(repository.create).not.toHaveBeenCalled();
        expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
          event: 'combos_dependency_unavailable',
          stage: 'catalog',
          dependency: 'CATALOG',
          reason: expectedReason,
          upstream_status: statusCode,
          correlation_id: `corr-cat-${statusCode}`,
        });
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it.each([
    [401, 'SERVICE_AUTH_REJECTED'],
    [403, 'SERVICE_AUTH_REJECTED'],
    [503, 'UNAVAILABLE'],
  ])(
    'traza stage=pricing para Pricing %i en 503',
    async (statusCode, expectedReason) => {
      pricingStatus = statusCode;
      const errorSpy = vi
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const { service, repository } = makeService();
        await expect(
          service.create(
            {
              nombre: 'Combo Pricing Status Fail',
              precioCombo: 150,
              componentes: [
                { sku: 'SKU-1', cantidad: 1 },
                { sku: 'SKU-2', cantidad: 1 },
              ],
            },
            `corr-pri-${statusCode}`,
          ),
        ).rejects.toMatchObject({
          status: 503,
          code: 'SERVICIO_NO_DISPONIBLE',
        });
        expect(repository.create).not.toHaveBeenCalled();
        expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
          event: 'combos_dependency_unavailable',
          stage: 'pricing',
          dependency: 'PRICING',
          reason: expectedReason,
          upstream_status: statusCode,
          correlation_id: `corr-pri-${statusCode}`,
        });
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it('distingue configuración comercial de conectividad comprobada en readiness sin bloquear el arranque ni filtrar secretos', async () => {
    const db = {
      readyDetailed: vi.fn(async () => ({
        available: true,
        permissionsOk: true,
      })),
    } as unknown as CombosDatabase;
    const service = new CombosSvcService(db, {} as CombosRepository);

    delete process.env.COMBOS_CATALOG_CONTEXT_AUTHORIZED;
    process.env.NODE_ENV = 'production';
    process.env.G6_SECURITY_MODE = 'G7_AUTHENTICATED';
    delete process.env.COMBOS_G7_TOKEN_URL;
    delete process.env.COMBOS_G7_CLIENT_SECRET;

    const misconfigured = await service.readiness('disabled');
    expect(misconfigured).toEqual({
      status: 'ok',
      service: 'combos-svc',
      dependencies: {
        postgres: 'ok',
        commercial_integration_config: 'misconfigured',
        commercial_connectivity: 'not_probed',
      },
      commercial_integration_reasons: [
        'CATALOG_CONTEXT_NOT_AUTHORIZED',
        'MISSING_M2M_CREDENTIALS',
      ],
    });

    process.env.COMBOS_CATALOG_CONTEXT_AUTHORIZED = 'true';
    process.env.COMBOS_G7_TOKEN_URL = 'https://g7.example/api/v1/auth/token';
    process.env.COMBOS_G7_CLIENT_SECRET = 'super-secret-fixture';
    const configured = await service.readiness('disabled');
    expect(configured).toEqual({
      status: 'ok',
      service: 'combos-svc',
      dependencies: {
        postgres: 'ok',
        commercial_integration_config: 'configured',
        commercial_connectivity: 'not_probed',
      },
    });
    expect(JSON.stringify(misconfigured)).not.toContain('super-secret-fixture');
    expect(JSON.stringify(configured)).not.toContain('super-secret-fixture');
  });
});
