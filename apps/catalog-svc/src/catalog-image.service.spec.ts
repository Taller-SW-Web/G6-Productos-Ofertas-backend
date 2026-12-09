import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { CatalogImageStorageService } from './catalog-image-storage.service.js';
import { CatalogImageService } from './catalog-image.service.js';
import type { CatalogTransactionManager } from './catalog-transaction.js';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeTinyPng(
  rgb: readonly [number, number, number] = [255, 0, 0],
): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
    return Buffer.concat([len, typeBuf, body, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, rgb[0], rgb[1], rgb[2]]));
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('CatalogImageService & CatalogImageStorageService (G6-18)', () => {
  const originalEnv = { ...process.env };
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'catalog-img-test-'));
    process.env = {
      ...originalEnv,
      CATALOG_IMAGE_LOCAL_DIR: tempDir,
      CATALOG_IMAGE_PUBLIC_BASE_URL: 'https://assets.local.test/catalog/',
    };
  });

  afterEach(async () => {
    process.env = originalEnv;
    await rm(tempDir, { recursive: true, force: true });
  });

  it('comprueba el objeto asociado fuera de la transacción y rechaza su eliminación física', async () => {
    const storage = new CatalogImageStorageService();
    const objectPath =
      'products/0123456789abcdef/11111111-1111-4111-8111-111111111111.png';
    const { publicUrl } = await storage.putObject({
      objectPath,
      bytes: makeTinyPng(),
      mimeType: 'image/png',
    });
    const rows = [
      { public_url: publicUrl, object_path: objectPath, variant_id: null },
    ];
    let inTransaction = false;
    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({ from: () => ({ where: async () => rows }) })),
    };
    const transactions = {
      run: async (work: (tx: unknown) => Promise<unknown>) => {
        inTransaction = true;
        try {
          return await work(tx);
        } finally {
          inTransaction = false;
        }
      },
    };
    const exists = storage.exists.bind(storage);
    vi.spyOn(storage, 'exists').mockImplementation(async (path) => {
      expect(inTransaction).toBe(false);
      return exists(path);
    });
    const service = new CatalogImageService(transactions as never, storage);
    const available = await service.checkAssociatedAvailability('product-1');
    expect(
      await service.areImagesVerified(
        tx as never,
        { productId: 'product-1' },
        [publicUrl],
        available,
      ),
    ).toBe(true);
    await storage.removeObject(objectPath);
    const missing = await service.checkAssociatedAvailability('product-1');
    expect(
      await service.areImagesVerified(
        tx as never,
        { productId: 'product-1' },
        [publicUrl],
        missing,
      ),
    ).toBe(false);
    expect(
      await service.areImagesVerified(
        tx as never,
        { productId: 'product-1' },
        [publicUrl],
        new Map(),
      ),
    ).toBe(false);
  });

  it('evita reutilizar evidencia de disponibilidad si cambia el objeto asociado entre pre-check y validación', async () => {
    const storage = new CatalogImageStorageService();
    const pathA =
      'products/0123456789abcdef/11111111-1111-4111-8111-111111111111.png';
    const pathB =
      'products/0123456789abcdef/22222222-2222-4222-8222-222222222222.png';
    const { publicUrl: urlA } = await storage.putObject({
      objectPath: pathA,
      bytes: makeTinyPng(),
      mimeType: 'image/png',
    });
    let activeRows = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        public_url: urlA,
        object_path: pathA,
        variant_id: null,
      },
    ];
    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: () => ({ where: async () => activeRows }),
      })),
    };
    const service = new CatalogImageService(
      {
        run: async (work: (t: unknown) => Promise<unknown>) => work(tx),
      } as never,
      storage,
    );
    const snapshot = await service.checkAssociatedAvailability('product-1');
    // Simula que la referencia cambia a otro objeto/id entre la comprobación y la validación SQL.
    activeRows = [
      {
        id: '22222222-2222-4222-8222-222222222222',
        public_url: urlA,
        object_path: pathB,
        variant_id: null,
      },
    ];
    expect(
      await service.areImagesVerified(
        tx as never,
        { productId: 'product-1' },
        [urlA],
        snapshot,
      ),
    ).toBe(false);
  });

  it('falla cerrado (503) cuando no hay configuración de storage', async () => {
    delete process.env.CATALOG_IMAGE_LOCAL_DIR;
    delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const storage = new CatalogImageStorageService();
    await expect(
      storage.putObject({
        objectPath:
          'products/0123456789abcdef/11111111-1111-4111-8111-111111111111.png',
        bytes: makeTinyPng(),
        mimeType: 'image/png',
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('almacena imagen localmente y responde receipt idempotente sin reescribir en replay', async () => {
    const png = makeTinyPng();
    const storage = new CatalogImageStorageService();
    const storedRows: Array<Record<string, unknown>> = [];

    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => storedRows.slice(0, 1)),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn((vals: Record<string, unknown>) => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => {
              storedRows.push(vals);
              return [vals];
            }),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (!storedRows.length || storedRows[0].status !== 'SUBIENDO') {
                return [];
              }
              Object.assign(storedRows[0], patch);
              return [storedRows[0]];
            }),
          })),
        })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const first = await service.upload({
      file: { buffer: png, mimetype: 'image/png' },
      actorSub: 'gestor-1',
      idempotencyKey: 'img-idem-1',
    });
    expect(first).toMatchObject({
      status: 'PENDIENTE',
      verified: true,
      mimeType: 'image/png',
      sizeBytes: png.length,
    });
    expect(first.url).toBe(
      `https://assets.local.test/catalog/${first.objectPath}`,
    );
    const diskBytes = await readFile(join(tempDir, first.objectPath));
    expect(diskBytes.equals(png)).toBe(true);

    // Replay mismo archivo y key -> mismo imageId
    const replay = await service.upload({
      file: { buffer: png, mimetype: 'image/png' },
      actorSub: 'gestor-1',
      idempotencyKey: 'img-idem-1',
    });
    expect(replay.imageId).toBe(first.imageId);

    // Conflicto: misma key y actor con contenido diferente -> 409 IDEMPOTENCY_CONFLICT sin objeto extra
    const otherPng = makeTinyPng([0, 255, 0]);
    await expect(
      service.upload({
        file: {
          buffer: otherPng,
          mimetype: 'image/png',
        },
        actorSub: 'gestor-1',
        idempotencyKey: 'img-idem-1',
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' },
    });

    const actorDir = first.objectPath.split('/').slice(0, 2).join('/');
    expect(await readdir(join(tempDir, actorDir))).toHaveLength(1);
  });

  it('resuelve carrera concurrente con misma key/contenido sin duplicar objetos en Storage', async () => {
    const png = makeTinyPng([10, 20, 30]);
    const storage = new CatalogImageStorageService();
    const putSpy = vi.spyOn(storage, 'putObject');
    const storedRows: Array<Record<string, unknown>> = [];
    let initialReads = 0;

    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => {
              // Simula dos solicitudes leyendo antes de cualquier reserva SUBIENDO
              if (initialReads < 2) {
                initialReads += 1;
                return [];
              }
              return storedRows.slice(0, 1);
            }),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn((vals: Record<string, unknown>) => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (storedRows.length === 0) {
                storedRows.push(vals);
                return [vals];
              }
              return [];
            }),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (!storedRows.length || storedRows[0].status !== 'SUBIENDO') {
                return [];
              }
              Object.assign(storedRows[0], patch);
              return [storedRows[0]];
            }),
          })),
        })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const results = await Promise.allSettled([
      service.upload({
        file: { buffer: png, mimetype: 'image/png' },
        actorSub: 'gestor-race-1',
        idempotencyKey: 'img-race-same',
      }),
      service.upload({
        file: { buffer: png, mimetype: 'image/png' },
        actorSub: 'gestor-race-1',
        idempotencyKey: 'img-race-same',
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    const winner = (
      fulfilled[0] as PromiseFulfilledResult<{ objectPath: string }>
    ).value;
    const actorDir = winner.objectPath.split('/').slice(0, 2).join('/');
    expect(await readdir(join(tempDir, actorDir))).toEqual([
      winner.objectPath.split('/').pop(),
    ]);
  });

  it('rechaza con 409 carrera concurrente de misma key y contenido diferente sin duplicar objeto', async () => {
    const redPng = makeTinyPng([255, 0, 0]);
    const bluePng = makeTinyPng([0, 0, 255]);
    const storage = new CatalogImageStorageService();
    const putSpy = vi.spyOn(storage, 'putObject');
    const storedRows: Array<Record<string, unknown>> = [];
    let initialReads = 0;

    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => {
              if (initialReads < 2) {
                initialReads += 1;
                return [];
              }
              return storedRows.slice(0, 1);
            }),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn((vals: Record<string, unknown>) => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (storedRows.length === 0) {
                storedRows.push(vals);
                return [vals];
              }
              return [];
            }),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (!storedRows.length || storedRows[0].status !== 'SUBIENDO') {
                return [];
              }
              Object.assign(storedRows[0], patch);
              return [storedRows[0]];
            }),
          })),
        })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const results = await Promise.allSettled([
      service.upload({
        file: { buffer: redPng, mimetype: 'image/png' },
        actorSub: 'gestor-race-2',
        idempotencyKey: 'img-race-diff',
      }),
      service.upload({
        file: { buffer: bluePng, mimetype: 'image/png' },
        actorSub: 'gestor-race-2',
        idempotencyKey: 'img-race-diff',
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(putSpy).toHaveBeenCalledTimes(1);
    const winner = (
      fulfilled[0] as PromiseFulfilledResult<{ objectPath: string }>
    ).value;
    const actorDir = winner.objectPath.split('/').slice(0, 2).join('/');
    expect(await readdir(join(tempDir, actorDir))).toHaveLength(1);
  });

  it('limpia únicamente huérfanas PENDIENTE expiradas sin tocar ASOCIADA', async () => {
    const expiredId = '11111111-1111-4111-8111-111111111111';
    const expiredPath = `products/0123456789abcdef/${expiredId}.png`;
    const storage = {
      putObject: vi.fn(),
      removeObject: vi.fn().mockResolvedValue(true),
    } as unknown as CatalogImageStorageService;

    const updateWhere = vi.fn(() =>
      Object.assign(Promise.resolve(undefined), {
        returning: vi.fn(async () => [{ id: expiredId }]),
      }),
    );
    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              for: vi.fn(async () => [
                {
                  id: expiredId,
                  object_path: expiredPath,
                  status: 'PENDIENTE',
                },
              ]),
            })),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: updateWhere })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const cleaned = await service.cleanupConfirmedOrphans(1000);
    expect(cleaned).toBe(1);
    expect(storage.removeObject).toHaveBeenCalledExactlyOnceWith(expiredPath);
  });

  it('rechaza reutilizar para variante de producto B un recibo ya asociado al producto A (P1-4)', async () => {
    const storage = {
      putObject: vi.fn(),
      removeObject: vi.fn(),
    } as unknown as CatalogImageStorageService;

    const imageId = '22222222-2222-4222-8222-222222222222';
    const productA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const productB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const variantB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const makeTx = (record: Record<string, unknown>) => ({
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            for: vi.fn(async () => [record]),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: vi.fn() })),
      })),
    });

    const service = new CatalogImageService(
      { run: vi.fn() } as unknown as CatalogTransactionManager,
      storage,
    );

    // Recibo de variante de producto A -> variante de producto B
    await expect(
      service.resolveVariantImage(
        makeTx({
          id: imageId,
          actor_sub: 'gestor-1',
          status: 'ASOCIADA',
          product_id: productA,
          variant_id: variantB,
          public_url: 'https://cdn.example/img.png',
        }) as never,
        'gestor-1',
        productB,
        variantB,
        { imageId },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });

    // Recibo de nivel producto A (variant_id: null) -> variante de producto A
    await expect(
      service.resolveVariantImage(
        makeTx({
          id: imageId,
          actor_sub: 'gestor-1',
          status: 'ASOCIADA',
          product_id: productA,
          variant_id: null,
          public_url: 'https://cdn.example/img.png',
        }) as never,
        'gestor-1',
        productA,
        variantB,
        { imageId },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });
  });

  it('permite resolver URL canónica PENDIENTE por propietario cuando allowCanonicalPendingUrl=true y rechaza otro actor o URL externa (P0-2)', async () => {
    const storage = {
      putObject: vi.fn(),
      removeObject: vi.fn(),
    } as unknown as CatalogImageStorageService;
    const service = new CatalogImageService(
      { run: vi.fn() } as unknown as CatalogTransactionManager,
      storage,
    );

    const recordId = '33333333-3333-4333-8333-333333333333';
    const canonicalUrl =
      'https://storage.example/catalog-products/products/abc/img.png';
    const productId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const variantId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    const updateWhere = vi.fn(() =>
      Object.assign(Promise.resolve(undefined), {
        returning: vi.fn(async () => [{ id: expiredId }]),
      }),
    );
    const txWithPending = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              for: vi.fn(async () => [
                {
                  id: recordId,
                  actor_sub: 'gestor-bulk',
                  status: 'PENDIENTE',
                  product_id: null,
                  variant_id: null,
                  public_url: canonicalUrl,
                  associated_at: null,
                },
              ]),
            })),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn(() => ({ where: updateWhere })),
      })),
    };

    const resolvedUrl = await service.resolveVariantImage(
      txWithPending as never,
      'gestor-bulk',
      productId,
      variantId,
      { imagenUrl: canonicalUrl },
      new Set(),
      { allowCanonicalPendingUrl: true },
    );
    expect(resolvedUrl).toBe(canonicalUrl);
    expect(updateWhere).toHaveBeenCalledTimes(1);

    await expect(
      service.resolveVariantImage(
        txWithPending as never,
        'otro-gestor',
        productId,
        variantId,
        { imagenUrl: canonicalUrl },
        new Set(),
        { allowCanonicalPendingUrl: true },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });

    const txMissing = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              for: vi.fn(async () => []),
            })),
          })),
        })),
      })),
    };
    await expect(
      service.resolveVariantImage(
        txMissing as never,
        'gestor-bulk',
        productId,
        variantId,
        { imagenUrl: 'https://external.example/evil.png' },
        new Set(),
        { allowCanonicalPendingUrl: true },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });
  });

  it('bloquea nuevas URLs externas y activación cuando falta 0006 pero el entorno H6 exige almacenamiento administrado', async () => {
    const prev = process.env.CATALOG_MANAGED_IMAGES_REQUIRED;
    process.env.CATALOG_MANAGED_IMAGES_REQUIRED = 'true';
    try {
      const storage = {
        putObject: vi.fn(),
        removeObject: vi.fn(),
      } as unknown as CatalogImageStorageService;
      const service = new CatalogImageService(
        { run: vi.fn() } as unknown as CatalogTransactionManager,
        storage,
      );
      const txWithout0006 = {
        execute: vi.fn(async () => ({ rows: [{ present: null }] })),
      };

      await expect(
        service.resolveProductImages(
          txWithout0006 as never,
          'gestor-h6',
          '11111111-1111-4111-8111-111111111111',
          [{ url: 'https://external.example/new.png', principal: true }],
        ),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'IMAGEN_INVALIDA' },
      });

      await expect(
        service.areImagesVerified(
          txWithout0006 as never,
          { productId: '11111111-1111-4111-8111-111111111111' },
          ['https://external.example/new.png'],
        ),
      ).resolves.toBe(false);
    } finally {
      if (prev === undefined) {
        delete process.env.CATALOG_MANAGED_IMAGES_REQUIRED;
      } else {
        process.env.CATALOG_MANAGED_IMAGES_REQUIRED = prev;
      }
    }
  });

  it('falla cerrado sin migración 0006 ni configuración de Storage para areImagesVerified y URLs externas nuevas, conservando URLs históricas existentes en edición', async () => {
    delete process.env.CATALOG_MANAGED_IMAGES_REQUIRED;
    delete process.env.CATALOG_IMAGE_LOCAL_DIR;
    delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const txWithout0006 = {
      execute: vi.fn(async () => ({ rows: [{ present: null }] })),
    };
    const service = new CatalogImageService(
      {} as CatalogTransactionManager,
      new CatalogImageStorageService(),
    );

    // Nunca considerar verificada una URL solo por formato HTTP/HTTPS.
    await expect(
      service.areImagesVerified(
        txWithout0006 as never,
        { productId: '11111111-1111-4111-8111-111111111111' },
        ['https://external.example/new.png'],
      ),
    ).resolves.toBe(false);

    // Rechazar nuevas URLs externas incluso sin 0006 ni Storage configurado.
    await expect(
      service.resolveProductImages(
        txWithout0006 as never,
        'gestor-1',
        '11111111-1111-4111-8111-111111111111',
        [{ url: 'https://external.example/new.png', principal: true }],
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });

    await expect(
      service.resolveVariantImage(
        txWithout0006 as never,
        'gestor-1',
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        { imagenUrl: 'https://external.example/new-var.png' },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });

    // Conservar compatibilidad de edición legítima de URLs históricas existentes.
    await expect(
      service.resolveProductImages(
        txWithout0006 as never,
        'gestor-1',
        '11111111-1111-4111-8111-111111111111',
        [{ url: 'https://legacy.example/existing.png', principal: true }],
        new Set(['https://legacy.example/existing.png']),
      ),
    ).resolves.toEqual([
      { url: 'https://legacy.example/existing.png', principal: true },
    ]);
  });

  it('rechaza con 409 IDEMPOTENCY_CONFLICT el replay de una imagen huérfana ya expirada y limpiada', async () => {
    const png = makeTinyPng([10, 20, 30]);
    const storage = new CatalogImageStorageService();
    const rows: Array<Record<string, unknown>> = [];

    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() =>
              Object.assign(Promise.resolve(rows.slice(0, 1)), {
                for: vi.fn(async () =>
                  rows.filter((r) => r.status === 'PENDIENTE'),
                ),
              }),
            ),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn((vals: Record<string, unknown>) => ({
          onConflictDoNothing: vi.fn(() => ({
            returning: vi.fn(async () => {
              rows.push(vals);
              return [vals];
            }),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => {
            for (const row of rows) {
              Object.assign(row, patch);
            }
            return Object.assign(Promise.resolve(undefined), {
              returning: vi.fn(async () => rows.map((r) => ({ ...r }))),
            });
          }),
        })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const first = await service.upload({
      file: { buffer: png, mimetype: 'image/png' },
      actorSub: 'gestor-orphan',
      idempotencyKey: 'orphan-replay-key',
    });
    expect(first.status).toBe('PENDIENTE');
    expect(await storage.exists(first.objectPath)).toBe(true);

    const cleaned = await service.cleanupConfirmedOrphans(0);
    expect(cleaned).toBe(1);
    expect(rows[0]?.status).toBe('HUERFANA_ELIMINADA');
    expect(await storage.exists(first.objectPath)).toBe(false);

    await expect(
      service.upload({
        file: { buffer: png, mimetype: 'image/png' },
        actorSub: 'gestor-orphan',
        idempotencyKey: 'orphan-replay-key',
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  });

  it('mantiene ELIMINANDO ante fallo ambiguo o timeout de DELETE en Supabase y confirma con 404 tras expirar el lease', async () => {
    delete process.env.CATALOG_IMAGE_LOCAL_DIR;
    delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
    process.env.SUPABASE_URL = 'https://sb.local.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
    process.env.CATALOG_IMAGE_BUCKET = 'catalog-products';

    const storage = new CatalogImageStorageService();
    const row: Record<string, unknown> = {
      id: '99999999-9999-4999-8999-999999999999',
      object_path:
        'products/0123456789abcdef/99999999-9999-4999-8999-999999999999.png',
      status: 'PENDIENTE',
    };
    const statusUpdates: unknown[] = [];
    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(() => ({
              for: vi.fn(async () =>
                row.status === 'PENDIENTE' || row.status === 'ELIMINANDO'
                  ? [row]
                  : [],
              ),
            })),
          })),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => {
            Object.assign(row, patch);
            statusUpdates.push(patch.status);
            return Object.assign(Promise.resolve(undefined), {
              returning: vi.fn(async () => [{ id: row.id }]),
            });
          }),
        })),
      })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;
    const service = new CatalogImageService(transactions, storage);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    try {
      expect(await service.cleanupConfirmedOrphans(0, 0)).toBe(0);
      expect(row.status).toBe('ELIMINANDO');
      expect(row.cleanup_claimed_at).toBeInstanceOf(Date);
      expect(typeof row.cleanup_lease_id).toBe('string');
      expect(statusUpdates).toEqual(['ELIMINANDO']);

      expect(await service.cleanupConfirmedOrphans(0, 0)).toBe(1);
      expect(row.status).toBe('HUERFANA_ELIMINADA');
      expect(row.cleanup_lease_id).toBeNull();
      expect(statusUpdates).toEqual([
        'ELIMINANDO',
        'ELIMINANDO',
        'HUERFANA_ELIMINADA',
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
