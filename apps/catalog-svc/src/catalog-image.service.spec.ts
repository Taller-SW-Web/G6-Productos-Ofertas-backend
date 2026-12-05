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

  it('resuelve carrera concurrente con misma key/contenido eliminando objeto duplicado', async () => {
    const png = makeTinyPng([10, 20, 30]);
    const storage = new CatalogImageStorageService();
    const removeSpy = vi.spyOn(storage, 'removeObject');
    const storedRows: Array<Record<string, unknown>> = [];
    let initialReads = 0;

    const tx = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => {
              // Simula dos solicitudes leyendo antes de cualquier commit inicial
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
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    } as unknown as CatalogTransactionManager;

    const service = new CatalogImageService(transactions, storage);
    const [a, b] = await Promise.all([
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

    expect(a.imageId).toBe(b.imageId);
    expect(a.objectPath).toBe(b.objectPath);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    const actorDir = a.objectPath.split('/').slice(0, 2).join('/');
    expect(await readdir(join(tempDir, actorDir))).toEqual([
      a.objectPath.split('/').pop(),
    ]);
  });

  it('rechaza con 409 carrera concurrente de misma key y contenido diferente limpiando objeto sobrante', async () => {
    const redPng = makeTinyPng([255, 0, 0]);
    const bluePng = makeTinyPng([0, 0, 255]);
    const storage = new CatalogImageStorageService();
    const removeSpy = vi.spyOn(storage, 'removeObject');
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
    expect(removeSpy).toHaveBeenCalledTimes(1);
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
      removeObject: vi.fn().mockResolvedValue(undefined),
    } as unknown as CatalogImageStorageService;

    const updateWhere = vi.fn().mockResolvedValue(undefined);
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
});
