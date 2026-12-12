import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { HttpAdminReferences } from './admin-references-http.js';
import type { InternalHttpOptions } from './internal-http.js';
import {
  ADMIN_REFERENCE_BASE_TIMEOUT_MS,
  ADMIN_REFERENCE_MAX_TIMEOUT_MS,
  adminReferenceDeadlineMs,
  type AdminReferences,
} from '../../domain/admin-references.js';
import { CommercialDependencyError } from '../../domain/commercial-context.js';
import { PromotionsWriteService } from '../../http/write-service.js';
import type { PromotionsPersistence } from '../persistence/promotions-persistence.js';

async function fixture(
  work: (client: HttpAdminReferences, calls: string[]) => Promise<void>,
  change: (
    path: string,
    value: unknown,
  ) => { status?: number; body?: unknown; delayMs?: number } = (_p, body) => ({
    body,
  }),
  options: Omit<InternalHttpOptions, 'origin'> = { mode: 'RESTRICTED_DEMO' },
) {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url!;
    calls.push(path);
    expect(req.headers.authorization).toBe(
      options.getServiceAccessToken
        ? 'Bearer synthetic-own-service-token'
        : undefined,
    );
    const productMatch = path.match(/^\/api\/v1\/productos\/([^/?]+)/);
    const productId = productMatch ? decodeURIComponent(productMatch[1]) : 'P';
    const raw = path.includes('/skus/')
      ? {
          sku: '0001',
          productId: 'P',
          isVariant: false,
          active: true,
          eligible: true,
        }
      : path.includes('/categorias/')
        ? { categoriaId: 'C', nombre: 'Category', estado: 'ACTIVO', version: 1 }
        : {
            product_id: productId,
            name: productId,
            slug: productId.toLowerCase(),
            categoria_id: 'C',
            marca_id: 'M',
            tipo_producto_id: 'T',
            tiene_variantes: false,
            sku_base: '0001',
            marca: { marca_id: 'M', name: 'M' },
            variants: [],
          };
    const value = change(path, raw);
    const send = () => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(value.status ?? 200, {
        'content-type': 'application/json',
      });
      res.end(JSON.stringify(value.body ?? {}));
    };
    if (value.delayMs === undefined) send();
    else setTimeout(send, value.delayMs).unref();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  try {
    await work(
      new HttpAdminReferences({
        origin: `http://127.0.0.1:${address.port}`,
        ...options,
      }),
      calls,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
const refs = { products: ['P', 'P'], skus: ['0001'], categories: ['C'] };
describe('Authoritative HTTP admin references #74', () => {
  it('reads real HTTP DTOs, deduplicates and preserves opaque SKU without JWT in explicit demo', async () => {
    await fixture(async (client, calls) => {
      const result = await client.verify(refs, new AbortController().signal);
      expect([...result.products]).toEqual(['P']);
      expect([...result.skus]).toEqual(['0001']);
      expect([...result.categories]).toEqual(['C']);
      expect(calls).toHaveLength(3);
      expect(new Set(calls)).toEqual(
        new Set([
          '/api/v1/productos/P?canal=MARKETPLACE',
          '/api/v1/productos/skus/0001/contexto',
          '/api/v1/categorias/C',
        ]),
      );
    });
  });
  it.each(['PUBLIC_READ_ONLY', 'AUTHENTICATED'] as const)(
    'supplies the required Marketplace channel in %s while preserving the credential boundary',
    async (mode) => {
      const tokens = vi.fn(async () => 'synthetic-own-service-token');
      await fixture(
        async (client, calls) => {
          const result = await client.verify(
            { products: ['P'], skus: [], categories: [] },
            new AbortController().signal,
          );
          expect([...result.products]).toEqual(['P']);
          expect(calls).toEqual(['/api/v1/productos/P?canal=MARKETPLACE']);
        },
        (path, body) => {
          if (
            new URL(path, 'http://fixture').searchParams.get('canal') !==
            'MARKETPLACE'
          )
            return { status: 400, body: { status: 400, code: 'VALIDACION' } };
          return { body };
        },
        { mode, getServiceAccessToken: tokens },
      );
      if (mode === 'AUTHENTICATED' || mode === 'PUBLIC_READ_ONLY') {
        expect(tokens).toHaveBeenCalledExactlyOnceWith(
          {
            operationId: 'obtenerProducto',
            audience: 'api-productos',
            scope: 'catalogo:leer',
          },
          expect.any(AbortSignal),
        );
      } else expect(tokens).not.toHaveBeenCalled();
    },
  );
  it('treats a commercially hidden product as ineligible without claiming administrative absence', async () => {
    await fixture(
      async (client, calls) => {
        const result = await client.verify(
          { products: ['P'], skus: [], categories: [] },
          new AbortController().signal,
        );
        expect(result.products.size).toBe(0);
        expect(calls).toEqual(['/api/v1/productos/P?canal=MARKETPLACE']);
      },
      () => ({
        status: 404,
        body: { status: 404, code: 'PRODUCTO_NO_ENCONTRADO' },
      }),
      {
        mode: 'AUTHENTICATED',
        getServiceAccessToken: async () => 'synthetic-own-service-token',
      },
    );
  });
  it('excludes inactive references while preserving their distinction from technical failure', async () => {
    await fixture(
      async (client) => {
        const result = await client.verify(refs, new AbortController().signal);
        expect(result.products.has('P')).toBe(true);
        expect(result.skus.size).toBe(0);
        expect(result.categories.size).toBe(0);
      },
      (path, body) => ({
        body: path.includes('/skus/')
          ? { ...(body as object), active: false }
          : path.includes('/categorias/')
            ? { ...(body as object), estado: 'INACTIVO' }
            : body,
      }),
    );
  });
  it('treats only the contractual 404 as an unavailable reference', async () => {
    await fixture(
      async (client) => {
        const result = await client.verify(
          { products: [], skus: [], categories: ['C'] },
          new AbortController().signal,
        );
        expect(result.categories.size).toBe(0);
      },
      () => ({
        status: 404,
        body: { status: 404, code: 'CATEGORIA_NO_ENCONTRADA' },
      }),
    );
  });
  it.each([401, 403, 503, 404])(
    'rejects technical/wrong-code response %i rather than validating absence',
    async (status) => {
      await fixture(
        async (client) => {
          await expect(
            client.verify(refs, new AbortController().signal),
          ).rejects.toBeInstanceOf(CommercialDependencyError);
        },
        () => ({ status, body: { status, code: 'WRONG_CODE' } }),
      );
    },
  );
  it('rejects mismatched category identity and corrupt DTO', async () => {
    for (const body of [
      { categoriaId: 'OTHER', nombre: 'C', estado: 'ACTIVO', version: 1 },
      { categoriaId: 'C', estado: 'ACTIVO' },
    ])
      await fixture(
        async (client) => {
          await expect(
            client.verify(
              { products: [], skus: [], categories: ['C'] },
              new AbortController().signal,
            ),
          ).rejects.toBeInstanceOf(CommercialDependencyError);
        },
        () => ({ body }),
      );
  });
  it('honors cancellation before any HTTP effects', async () => {
    await fixture(async (client, calls) => {
      const controller = new AbortController();
      controller.abort();
      await expect(
        client.verify(refs, controller.signal),
      ).rejects.toBeInstanceOf(CommercialDependencyError);
      expect(calls).toEqual([]);
    });
  });
  it('overlaps slow Catalog and Taxonomy admin reads inside the 4s deadline', async () => {
    await fixture(
      async (client, calls) => {
        const started = performance.now();
        const result = await client.verify(refs, new AbortController().signal);
        const elapsed = performance.now() - started;
        expect([...result.products]).toEqual(['P']);
        expect([...result.skus]).toEqual(['0001']);
        expect([...result.categories]).toEqual(['C']);
        expect(elapsed).toBeLessThan(3200);
        expect(calls).toHaveLength(3);
      },
      (path, body) => ({
        body,
        delayMs: path.includes('/categorias/')
          ? 1800
          : path.includes('/skus/')
            ? 1500
            : 2000,
      }),
    );
  });
  it('aborts sibling admin reads immediately when one upstream fails', async () => {
    await fixture(
      async (client) => {
        const started = performance.now();
        await expect(
          client.verify(refs, new AbortController().signal),
        ).rejects.toBeInstanceOf(CommercialDependencyError);
        expect(performance.now() - started).toBeLessThan(1000);
      },
      (path, body) =>
        path.includes('/categorias/')
          ? { status: 503, body: { code: 'SERVICIO_NO_DISPONIBLE' } }
          : { body, delayMs: 3500 },
    );
  });
  it('scales admin reference deadline with batch size and caps at 30s', () => {
    expect(
      adminReferenceDeadlineMs({ products: ['P1'], skus: [], categories: [] }),
    ).toBe(ADMIN_REFERENCE_BASE_TIMEOUT_MS);
    const sixty = Array.from({ length: 60 }, (_, i) => `P-${i + 1}`);
    expect(
      adminReferenceDeadlineMs({
        products: [...sixty, 'P-1'],
        skus: [],
        categories: [],
      }),
    ).toBe(8_500);
    expect(
      adminReferenceDeadlineMs({
        products: Array.from({ length: 300 }, (_, i) => `P-${i + 1}`),
        skus: [],
        categories: [],
      }),
    ).toBe(ADMIN_REFERENCE_MAX_TIMEOUT_MS);
  });
  it('verifies 60 products concurrently within the scaled deadline', async () => {
    const productIds = Array.from({ length: 60 }, (_, i) => `PROD-${i + 1}`);
    await fixture(
      async (client, calls) => {
        const started = performance.now();
        const result = await client.verify(
          { products: productIds, skus: [], categories: [] },
          new AbortController().signal,
        );
        const elapsed = performance.now() - started;
        expect(result.products.size).toBe(60);
        expect(calls).toHaveLength(60);
        // Sequential 60 * 50 ms = 3000 ms; concurrency 12 completes well under 1.5s.
        expect(elapsed).toBeLessThan(1_500);
      },
      (_path, body) => ({ body, delayMs: 50 }),
    );
  });
  it('allows PromotionsWriteService to complete a 60-product creation beyond the old 2.5s cap', async () => {
    vi.useFakeTimers();
    try {
      const productIds = Array.from({ length: 60 }, (_, i) => `PROD-${i + 1}`);
      const promoId = randomUUID();
      const now = '2026-12-12T15:00:00.000Z';
      const createdRow = {
        id: promoId,
        name: '10 % en todo el catálogo',
        discountType: 'PORCENTAJE',
        discountValue: '10',
        modality: 'CUPON',
        state: 'ACTIVO',
        validFrom: now,
        validUntil: '2027-01-01T05:00:00.000Z',
        priority: 1,
        enabledChannels: ['MARKETPLACE', 'CHATBOT', 'RETAIL', 'VENTAS'],
        firstActivatedAt: now,
        createdAt: now,
        updatedAt: now,
        scopes: productIds.map((productId) => ({ productId, sku: null })),
        policy: {
          pricingOffer: true,
          automaticPromotion: true,
          coupon: true,
        },
        hasCoupons: false,
        hasCouponUses: false,
      };
      const persistence = {
        read: vi.fn(),
        transaction: vi.fn(async (work) =>
          work({
            promotions: {
              create: vi.fn(async () => ({ id: promoId })),
            },
            queries: {
              promotion: vi.fn(async () => createdRow),
            },
          }),
        ),
      } as unknown as PromotionsPersistence;
      const references: AdminReferences = {
        verify: (req, signal) =>
          new Promise((resolve, reject) => {
            const onAbort = () => reject(new Error('ABORTED'));
            signal.addEventListener('abort', onAbort, { once: true });
            // 3500 ms exceeds the old hardcoded 2500 ms cap but fits the scaled deadline.
            setTimeout(() => {
              signal.removeEventListener('abort', onAbort);
              resolve({
                products: new Set(req.products),
                skus: new Set(req.skus),
                categories: new Set(req.categories),
              });
            }, 3_500);
          }),
      };
      const service = new PromotionsWriteService(persistence, references);
      const req = {
        params: {},
        header: () => randomUUID(),
        body: {
          nombre: '10 % en todo el catálogo',
          tipoDescuento: 'PORCENTAJE',
          valor: 10,
          modalidad: 'CUPON',
          estado: 'ACTIVO',
          validFrom: now,
          validUntil: '2027-01-01T05:00:00.000Z',
          prioridad: 1,
          canalesHabilitados: ['MARKETPLACE', 'CHATBOT', 'RETAIL', 'VENTAS'],
          alcance: { productIds, skus: [] },
          politicaCombinacion: {
            ofertaPricing: true,
            promocionAutomatica: true,
            cupon: true,
          },
        },
      } as unknown as Request;

      const pending = service.execute('crearPromocion', req);
      await vi.advanceTimersByTimeAsync(3_600);
      const result = (await pending) as {
        promotionId: string;
        alcance: { productIds: string[] };
      };
      expect(result.promotionId).toBe(promoId);
      expect(result.alcance.productIds).toHaveLength(60);
    } finally {
      vi.useRealTimers();
    }
  });
});
