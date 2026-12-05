import { randomUUID } from 'node:crypto';
import { BulkExportService } from './bulk-export.service.js';
import { BulkPersistenceError } from './persistence/bulk.persistence.errors.js';
import { BulkPersistenceRepository } from './persistence/bulk.repository.js';
import type {
  BulkExportSource,
  ExportPage,
} from './export/bulk-export-source.js';

describe('BulkExportService (isolated)', () => {
  const ownerSub = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  it('rejects an unavailable export source before admitting a job', async () => {
    const repository = { createExportJob: vi.fn() };
    const service = new BulkExportService(repository as never);
    await expect(service.create('CSV', ownerSub)).rejects.toMatchObject({
      code: 'EXPORT_NOT_ADMITTED',
    });
    expect(repository.createExportJob).not.toHaveBeenCalled();
  });

  it('rejects unsupported formats before persistence', async () => {
    const repository = { createExportJob: vi.fn() };
    const service = new BulkExportService(repository as never);
    await expect(
      service.create('PDF' as never, ownerSub),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    expect(repository.createExportJob).not.toHaveBeenCalled();
  });

  it('backs off when PostgreSQL is not configured and cancels retries on shutdown', async () => {
    vi.useFakeTimers();
    const repository = new BulkPersistenceRepository(null);
    const sweep = vi.spyOn(repository, 'requeueStaleProcessingExports');
    const service = new BulkExportService(repository);
    try {
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(0);
      expect(sweep).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(sweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sweep).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(499);
      expect(sweep).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(sweep).toHaveBeenCalledTimes(3);

      let attempts = 3;
      for (const delay of [
        1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
      ]) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(sweep).toHaveBeenCalledTimes(attempts);
        await vi.advanceTimersByTimeAsync(1);
        attempts += 1;
        expect(sweep).toHaveBeenCalledTimes(attempts);
      }

      service.onModuleDestroy();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sweep).toHaveBeenCalledTimes(attempts);
    } finally {
      service.onModuleDestroy();
      vi.useRealTimers();
    }
  });

  it('resumes the global recovery sweep when PostgreSQL becomes available', async () => {
    vi.useFakeTimers();
    let available = false;
    const repository = {
      requeueStaleProcessingExports: vi.fn(async () => {
        if (!available) throw new BulkPersistenceError('NOT_CONFIGURED');
        return [];
      }),
      listQueuedExportJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new BulkExportService(repository as never);
    try {
      service.onModuleInit();
      await vi.advanceTimersByTimeAsync(0);
      expect(repository.requeueStaleProcessingExports).toHaveBeenCalledTimes(1);
      expect(repository.listQueuedExportJobs).not.toHaveBeenCalled();

      available = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(repository.requeueStaleProcessingExports).toHaveBeenCalledTimes(2);
      expect(repository.listQueuedExportJobs).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      service.onModuleDestroy();
      vi.useRealTimers();
    }
  });

  it.each(['CSV', 'XLSX'] as const)(
    'generates, stores and serves a real paginated %s file',
    async (format) => {
      const previousBucket = process.env.BULK_STORAGE_BUCKET;
      process.env.BULK_STORAGE_BUCKET = 'exports';
      const exportId = randomUUID();
      const observedAt = '2026-11-05T00:00:00.000Z';
      const products = Array.from({ length: 251 }, (_value, index) => ({
        productId: `product-${index}`,
        skuBase: `SKU-${index}`,
        variantSku: null,
        name: index === 0 ? '=1+1' : `Product ${index}`,
        description: null,
        categoryId: 'category',
        brandId: 'brand',
        productTypeId: 'type',
      }));
      const paged = <T>(items: T[], cursor: string | null): ExportPage<T> => {
        const start = cursor === null ? 0 : Number(cursor);
        const end = Math.min(start + 250, items.length);
        return {
          items: items.slice(start, end),
          nextCursor: end < items.length ? String(end) : null,
          observedAt:
            format === 'CSV' && start > 0
              ? '2026-11-05T00:00:01.000Z'
              : observedAt,
          version: format === 'CSV' ? null : 'v1',
        };
      };
      const source: BulkExportSource = {
        catalog: vi.fn(async (cursor) => paged(products, cursor)),
        pricing: vi.fn(async (cursor) =>
          paged(
            products.map((product) => ({
              productId: product.productId,
              sku: null,
              regular: 10,
              offer: null,
              offerStartsAt: null,
              offerEndsAt: null,
            })),
            cursor,
          ),
        ),
        inventory: vi.fn(async (cursor) =>
          paged(
            products.map((product) => ({
              sku: product.skuBase,
              locationId: 'location-1',
              onHand: 4,
              reserved: 1,
              blocked: 0,
            })),
            cursor,
          ),
        ),
      };
      const job = {
        exportId,
        status: 'QUEUED',
        format,
        outputFileId: null as string | null,
        createdAt: new Date('2026-11-05T00:00:00.000Z'),
        completedAt: null as Date | null,
      };
      let manifest: {
        id: string;
        role: string;
        format: string;
        contentRef: string;
        metadata: Record<string, unknown>;
      } | null = null;
      let bytes = Buffer.alloc(0);
      const stored = new Map<string, Buffer>();
      const repository = {
        createExportJob: vi.fn(async (input) => {
          job.exportId = input.exportId;
          job.ownerSub = input.ownerSub;
          return job;
        }),
        claimQueuedExportJob: vi.fn(async () => {
          job.status = 'PROCESSING';
          return { job, fence: '123' };
        }),
        isExportClaimCurrent: vi.fn(async () => true),
        findExportJobByExportId: vi.fn(async () => job),
        findOwnedExportJobByExportId: vi.fn(async (exportId, actorSub) =>
          job.exportId === exportId && job.ownerSub === actorSub ? job : null,
        ),
        completeExportJob: vi.fn(async (_id, input, _fence, snapshot) => {
          manifest = {
            id: 'manifest-1',
            role: 'RESULTADO_EXPORTACION',
            format: input.format,
            contentRef: input.contentRef,
            metadata: {
              export_id: job.exportId,
              requested_at: snapshot.requestedAt,
              catalog_observed_at: snapshot.catalogObservedAt,
              pricing_observed_at: snapshot.pricingObservedAt,
              inventory_observed_at: snapshot.inventoryObservedAt,
              catalog_version: snapshot.catalogVersion,
              pricing_version: snapshot.pricingVersion,
              inventory_version: snapshot.inventoryVersion,
            },
          };
          job.status = 'COMPLETED';
          job.outputFileId = manifest.id;
          job.completedAt = new Date();
          return job;
        }),
        failProcessingExportJob: vi.fn(async () => {
          job.status = 'FAILED_GENERAL';
          return job;
        }),
        listQueuedExportJobs: vi.fn(async () => []),
        findFileManifest: vi.fn(async () => manifest),
      };
      const storage = {
        put: vi.fn(async (content: Buffer, _type: string, path: string) => {
          bytes = Buffer.from(content);
          stored.set(path, bytes);
          return `supabase://exports/${path}`;
        }),
        get: vi.fn(async (ref: string) => {
          const path = ref.replace('supabase://exports/', '');
          return stored.get(path) ?? Buffer.alloc(0);
        }),
      };
      const service = new BulkExportService(
        repository as never,
        storage as never,
        source,
      );
      try {
        await service.create(format, ownerSub);
        await vi.waitFor(() => expect(job.status).toBe('COMPLETED'));
        expect(source.catalog).toHaveBeenCalledTimes(2);
        expect(source.pricing).toHaveBeenCalledTimes(2);
        expect(source.inventory).toHaveBeenCalledTimes(2);
        expect(repository.completeExportJob).toHaveBeenCalledTimes(1);
        expect(source.pricing).toHaveBeenCalledWith(
          null,
          250,
          expect.any(AbortSignal),
          job.createdAt.toISOString(),
          products.map((product) => ({
            sku: product.skuBase,
            productId: product.productId,
            isVariant: false,
          })),
        );
        expect(manifest?.role).toBe('RESULTADO_EXPORTACION');
        expect(manifest).toMatchObject({
          format,
          contentRef: expect.stringMatching(
            new RegExp(
              `^supabase://exports/exports/${job.exportId}/123/.+\\.${format.toLowerCase()}$`,
            ),
          ),
          metadata: {
            export_id: job.exportId,
            requested_at: job.createdAt.toISOString(),
          },
        });
        const downloaded = await service.download(job.exportId, ownerSub);
        const delivered = await storage.get(downloaded.manifest.contentRef);
        expect(delivered).toEqual(bytes);
        if (format === 'CSV') {
          expect(delivered.toString('utf8').split('\r\n')).toHaveLength(253);
          expect(delivered.toString('utf8')).toContain("'=1+1");
        } else {
          expect(delivered.subarray(0, 4).toString('hex')).toBe('504b0304');
          expect(delivered.toString('utf8')).toContain(
            'xl/worksheets/sheet1.xml',
          );
          expect(delivered.toString('utf8')).toContain('&apos;=1+1');
        }
      } finally {
        service.onModuleDestroy();
        if (previousBucket === undefined)
          delete process.env.BULK_STORAGE_BUCKET;
        else process.env.BULK_STORAGE_BUCKET = previousBucket;
      }
    },
  );

  it('does not reactivate recovery timers when a sweep finishes after shutdown', async () => {
    vi.useFakeTimers();
    let finishSweep: ((jobs: never[]) => void) | undefined;
    const repository = {
      requeueStaleProcessingExports: vi.fn(
        () =>
          new Promise<never[]>((resolve) => {
            finishSweep = resolve;
          }),
      ),
      listQueuedExportJobs: vi.fn().mockResolvedValue([]),
    };
    const service = new BulkExportService(repository as never);
    try {
      service.onModuleInit();
      expect(finishSweep).toBeDefined();
      service.onModuleDestroy();
      finishSweep!([]);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      expect(repository.listQueuedExportJobs).toHaveBeenCalledTimes(1);
    } finally {
      service.onModuleDestroy();
      vi.useRealTimers();
    }
  });

  it('admite alcance RESULTADOS_FILTRADOS con filtros, propaga scope al source y detecta IDEMPOTENCY_CONFLICT (G6-05)', async () => {
    let createdInput: Record<string, unknown> | undefined;
    const now = new Date('2026-10-01T00:00:00Z');
    const persistedJob = {
      id: randomUUID(),
      exportId: randomUUID(),
      ownerSub,
      status: 'QUEUED' as const,
      format: 'CSV' as const,
      correlationId: 'corr-filtered-1',
      outputFileId: null,
      scope: 'RESULTADOS_FILTRADOS' as const,
      filters: { q: 'Polera', estado: 'BORRADOR' as const },
      createdAt: now,
      completedAt: null,
      updatedAt: now,
      claimToken: null,
      leaseUntil: null,
    };
    const repository = {
      findOwnedExportJobByCorrelation: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(persistedJob),
      createExportJob: vi.fn(async (input: Record<string, unknown>) => {
        createdInput = input;
        return persistedJob;
      }),
      findExportJobByExportId: vi.fn().mockResolvedValue(persistedJob),
    };
    const source: BulkExportSource = {
      catalog: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
      pricing: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
      inventory: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
    };
    const storage = { put: vi.fn(), get: vi.fn(), probeAccess: vi.fn() };
    const service = new BulkExportService(
      repository as never,
      source,
      storage as never,
    );
    try {
      const dto = await service.create('CSV', ownerSub, 'corr-filtered-1', {
        alcance: 'RESULTADOS_FILTRADOS',
        filtros: { q: '  Polera  ', estado: 'BORRADOR' },
      });
      expect(createdInput).toMatchObject({
        scope: 'RESULTADOS_FILTRADOS',
        filters: { q: 'Polera', estado: 'BORRADOR' },
      });
      expect(dto).toMatchObject({
        alcance: 'RESULTADOS_FILTRADOS',
        filtros: { q: 'Polera', estado: 'BORRADOR' },
      });

      // Misma correlación con distinto alcance -> IDEMPOTENCY_CONFLICT
      await expect(
        service.create('CSV', ownerSub, 'corr-filtered-1', {
          alcance: 'CATALOGO_COMPLETO_AUTORIZADO',
        }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    } finally {
      service.onModuleDestroy();
    }
  });

  it('propaga tieneVariantes en exportación filtrada hacia source.catalog y HttpBulkExportSource (P1)', async () => {
    const now = new Date('2026-10-01T00:00:00Z');
    const ownerSub = 'gestor-variantes-1';
    const job = {
      id: 92,
      exportId: 'exp-filtered-variants-1',
      format: 'CSV' as const,
      status: 'QUEUED' as const,
      ownerSub,
      correlationId: 'corr-variants-1',
      scope: 'RESULTADOS_FILTRADOS' as const,
      filters: {
        q: 'Polera',
        estado: 'BORRADOR' as const,
        tieneVariantes: false,
      },
      outputFileId: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      completedAt: null,
      updatedAt: now,
      claimToken: null,
      leaseUntil: null,
    };
    let manifest: Record<string, unknown> | null = null;
    const repository = {
      findOwnedExportJobByCorrelation: vi.fn().mockResolvedValue(null),
      createExportJob: vi.fn(async () => job),
      claimQueuedExportJob: vi.fn(async () => {
        job.status = 'PROCESSING' as never;
        return { job, fence: '123' };
      }),
      isExportClaimCurrent: vi.fn(async () => true),
      findExportJobByExportId: vi.fn(async () => job),
      findOwnedExportJobByExportId: vi.fn(async () => job),
      completeExportJob: vi.fn(
        async (_id: number, input: Record<string, unknown>) => {
          job.status = 'COMPLETED' as never;
          manifest = input;
          return job;
        },
      ),
      failProcessingExportJob: vi.fn(async () => job),
      listQueuedExportJobs: vi.fn(async () => []),
      findFileManifest: vi.fn(async () => manifest),
    };
    const storage = {
      put: vi.fn(
        async (_content: Buffer, _type: string, path: string) =>
          `supabase://exports/${path}`,
      ),
      get: vi.fn(async () => Buffer.alloc(0)),
      probeAccess: vi.fn(async () => undefined),
    };
    const source: BulkExportSource = {
      catalog: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
      pricing: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
      inventory: vi.fn(async () => ({
        items: [],
        nextCursor: null,
        observedAt: now.toISOString(),
        version: null,
      })),
    };
    const service = new BulkExportService(
      repository as never,
      storage as never,
      source,
    );
    try {
      const dto = await service.create('CSV', ownerSub, 'corr-variants-1', {
        alcance: 'RESULTADOS_FILTRADOS',
        filtros: { q: 'Polera', estado: 'BORRADOR', tieneVariantes: false },
      });
      expect(dto.filtros).toEqual({
        q: 'Polera',
        estado: 'BORRADOR',
        tieneVariantes: false,
      });
      await vi.waitFor(() => expect(job.status).toBe('COMPLETED'));
      expect(source.catalog).toHaveBeenCalledWith(
        null,
        expect.any(Number),
        expect.any(AbortSignal),
        {
          scope: 'RESULTADOS_FILTRADOS',
          filters: { q: 'Polera', estado: 'BORRADOR', tieneVariantes: false },
        },
      );

      // Verificación HTTP real de query params emitidos por HttpBulkExportSource
      const { HttpBulkExportSource } =
        await import('./export/http-bulk-export-source.js');
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [],
              total: 0,
              pagina: 1,
              tamanio: 100,
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          ),
      );
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      try {
        const httpSource = new HttpBulkExportSource({
          catalog: 'https://catalog.local.test',
          pricing: 'https://pricing.local.test',
          inventory: 'https://inventory.local.test',
          getToken: () => 'test-token',
        });
        await httpSource.catalog(null, 100, new AbortController().signal, {
          scope: 'RESULTADOS_FILTRADOS',
          filters: { q: 'Polera', estado: 'BORRADOR', tieneVariantes: false },
        });
        const requestedUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
        expect(requestedUrl.searchParams.get('tieneVariantes')).toBe('false');
        expect(requestedUrl.searchParams.get('estado')).toBe('BORRADOR');
        expect(requestedUrl.searchParams.get('q')).toBe('Polera');
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      service.onModuleDestroy();
    }
  });
});
