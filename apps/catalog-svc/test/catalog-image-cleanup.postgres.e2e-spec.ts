import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { CatalogImageStorageService } from '../src/catalog-image-storage.service.js';
import { CatalogImageService } from '../src/catalog-image.service.js';
import type { CatalogTransactionManager } from '../src/catalog-transaction.js';
import { catalogSchema } from '../src/catalog.schema.js';

const exec = promisify(execFile);

const dockerAvailable =
  spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  }).status === 0;

describe.skipIf(!dockerAvailable)(
  'CatalogImageService 2-phase lease cleanup on PostgreSQL 17',
  () => {
    const containerName = `catalog-img-pg17-${randomUUID()}`;
    const password = randomUUID();
    let adminPool: Pool;
    let runtimePool: Pool;
    let transactions: CatalogTransactionManager;

    beforeAll(async () => {
      await exec(
        'docker',
        [
          'run',
          '--detach',
          '--rm',
          '--name',
          containerName,
          '--publish',
          '127.0.0.1::5432',
          '--env',
          `POSTGRES_PASSWORD=${password}`,
          '--env',
          'POSTGRES_DB=catalog_cleanup_test',
          'postgres:17-alpine',
        ],
        { timeout: 60000 },
      );

      const { stdout } = await exec('docker', [
        'port',
        containerName,
        '5432/tcp',
      ]);
      const port = /^127\.0\.0\.1:(\d+)\s*$/.exec(stdout)?.[1];
      if (!port) throw new Error('Invalid disposable PostgreSQL 17 port');

      const adminUrl = `postgresql://postgres:${password}@127.0.0.1:${port}/catalog_cleanup_test`;
      adminPool = new Pool({
        connectionString: adminUrl,
        ssl: false,
        connectionTimeoutMillis: 2000,
      });

      let ready = false;
      for (let i = 0; i < 60; i++) {
        try {
          await adminPool.query('SELECT 1');
          ready = true;
          break;
        } catch {
          await pause(250);
        }
      }
      if (!ready) throw new Error('PostgreSQL 17 container not ready');

      await adminPool.query(`
        CREATE ROLE po_catalog_owner NOLOGIN;
        CREATE ROLE catalog_app LOGIN PASSWORD '${password}';
        CREATE SCHEMA catalog AUTHORIZATION po_catalog_owner;
        GRANT USAGE ON SCHEMA catalog TO catalog_app;
        BEGIN;
        SET LOCAL ROLE po_catalog_owner;
        CREATE TABLE catalog.products (
          id uuid PRIMARY KEY
        );
        CREATE TABLE catalog.variants (
          id uuid PRIMARY KEY
        );
        GRANT SELECT, INSERT, UPDATE ON catalog.products TO catalog_app;
        GRANT SELECT, INSERT, UPDATE ON catalog.variants TO catalog_app;
        COMMIT;
      `);

      const migration0006 = await readFile(
        new URL(
          '../migrations/0006_catalog_managed_images.sql',
          import.meta.url,
        ),
        'utf8',
      );
      await adminPool.query(`
        BEGIN;
        SET LOCAL ROLE po_catalog_owner;
        ${migration0006}
        COMMIT;
      `);

      const runtimeUrl = `postgresql://catalog_app:${password}@127.0.0.1:${port}/catalog_cleanup_test`;
      runtimePool = new Pool({
        connectionString: runtimeUrl,
        ssl: false,
        max: 6,
      });
      const db = drizzle(runtimePool, { schema: catalogSchema });
      transactions = {
        run: (fn) => db.transaction((tx) => fn(tx)),
      } as CatalogTransactionManager;
    }, 90000);

    afterAll(async () => {
      await runtimePool?.end();
      await adminPool?.end();
      await exec('docker', ['rm', '--force', '--volumes', containerName], {
        timeout: 15000,
      }).catch(() => undefined);
    });

    beforeEach(async () => {
      await adminPool.query('TRUNCATE catalog.catalog_managed_images');
    });

    async function insertManagedRow(params: {
      id?: string;
      status?: 'PENDIENTE' | 'ELIMINANDO' | 'ASOCIADA' | 'HUERFANA_ELIMINADA';
      ageSeconds?: number;
      claimedAgeSeconds?: number | null;
      productId?: string | null;
    }) {
      const id = params.id ?? randomUUID();
      const status = params.status ?? 'PENDIENTE';
      const ageSeconds = params.ageSeconds ?? 3600;
      const objectPath = `products/0123456789abcdef/${id}.png`;
      const publicUrl = `https://assets.local.test/catalog/${objectPath}`;
      if (params.productId) {
        await adminPool.query(
          `INSERT INTO catalog.products (id) VALUES ($1) ON CONFLICT DO NOTHING`,
          [params.productId],
        );
      }
      await adminPool.query(
        `INSERT INTO catalog.catalog_managed_images (
          id, object_path, public_url, mime_type, size_bytes, sha256,
          actor_sub, idempotency_key, status, product_id, created_at, cleanup_claimed_at
        ) VALUES (
          $1, $2, $3, 'image/png', 120, $4,
          'gestor-pg17', $5, $6, $7,
          now() - ($8 || ' seconds')::interval,
          CASE WHEN $9::int IS NULL THEN NULL ELSE now() - ($9 || ' seconds')::interval END
        )`,
        [
          id,
          objectPath,
          publicUrl,
          'a'.repeat(64),
          `key-${id}`,
          status,
          params.productId ?? null,
          String(ageSeconds),
          params.claimedAgeSeconds ?? null,
        ],
      );
      return { id, objectPath, publicUrl };
    }

    it('mantiene Storage DELETE fuera de la transacción SQL y recupera un fallo tras borrar en Storage mediante lease', async () => {
      const row = await insertManagedRow({ ageSeconds: 7200 });
      let txDepthDuringRemove = -1;
      const removeSpy = vi.fn(async () => {
        // Verify row is already committed as ELIMINANDO before Storage DELETE starts (no open SQL lock).
        const { rows } = await adminPool.query<{
          status: string;
          cleanup_claimed_at: Date | null;
        }>(
          'SELECT status, cleanup_claimed_at FROM catalog.catalog_managed_images WHERE id = $1',
          [row.id],
        );
        txDepthDuringRemove = rows[0]?.status === 'ELIMINANDO' ? 0 : 1;
        expect(rows[0]?.cleanup_claimed_at).not.toBeNull();
        return true;
      });
      const storage = {
        putObject: vi.fn(),
        removeObject: removeSpy,
      } as unknown as CatalogImageStorageService;

      // Simulate crash/DB failure on Phase 3 confirmation after Storage DELETE succeeded.
      let callCount = 0;
      const flakyTransactions = {
        run: vi.fn(
          async (fn: Parameters<CatalogTransactionManager['run']>[0]) => {
            callCount += 1;
            if (callCount === 2) {
              throw new Error(
                'simulated phase-3 DB failure after Storage DELETE',
              );
            }
            return transactions.run(fn);
          },
        ),
      } as unknown as CatalogTransactionManager;

      const service1 = new CatalogImageService(flakyTransactions, storage);
      await expect(service1.cleanupConfirmedOrphans(1000, 50)).rejects.toThrow(
        'simulated phase-3 DB failure',
      );
      expect(txDepthDuringRemove).toBe(0);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      const mid = await adminPool.query<{ status: string }>(
        'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
        [row.id],
      );
      expect(mid.rows[0]?.status).toBe('ELIMINANDO');

      // Wait for the 50ms lease to expire, then run recovery cleaner (simulating 404/idempotent DELETE).
      await pause(80);
      const service2 = new CatalogImageService(transactions, storage);
      expect(await service2.cleanupConfirmedOrphans(1000, 50)).toBe(1);
      expect(removeSpy).toHaveBeenCalledTimes(2);

      const final = await adminPool.query<{ status: string }>(
        'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
        [row.id],
      );
      expect(final.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
    });

    it('DELETE ambiguo o con respuesta perdida mantiene ELIMINANDO, bloquea replay/asociación y reintenta tras expirar el lease hasta confirmar con 404', async () => {
      const row = await insertManagedRow({ ageSeconds: 7200 });
      const idempotencyKey = randomUUID();
      const crc32 = (data: Buffer): number => {
        let crc = 0xffffffff;
        for (const byte of data) {
          crc ^= byte;
          for (let i = 0; i < 8; i++) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const pngChunk = (type: string, body: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(body.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
        return Buffer.concat([len, typeBuf, body, crcBuf]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const pngBuffer = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
      const sha256 = createHash('sha256').update(pngBuffer).digest('hex');
      await adminPool.query(
        'UPDATE catalog.catalog_managed_images SET idempotency_key = $1, sha256 = $2 WHERE id = $3',
        [idempotencyKey, sha256, row.id],
      );
      const productId = randomUUID();
      await adminPool.query('INSERT INTO catalog.products (id) VALUES ($1)', [
        productId,
      ]);

      delete process.env.CATALOG_IMAGE_LOCAL_DIR;
      delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
      process.env.SUPABASE_URL = 'https://sb.local.test';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
      process.env.CATALOG_IMAGE_BUCKET = 'catalog-products';

      const storage = new CatalogImageStorageService();
      const service = new CatalogImageService(transactions, storage);
      let deletedOnRemote = false;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementationOnce(async () => {
          // Storage deletes the object, but the HTTP response is lost/timed out.
          deletedOnRemote = true;
          throw new Error('socket hang up');
        })
        .mockImplementationOnce(
          async () =>
            new Response(null, { status: deletedOnRemote ? 404 : 200 }),
        );

      try {
        expect(await service.cleanupConfirmedOrphans(1000, 60)).toBe(0);
        const afterLostResponse = await adminPool.query<{
          status: string;
          cleanup_claimed_at: Date | null;
          cleanup_lease_id: string | null;
        }>(
          'SELECT status, cleanup_claimed_at, cleanup_lease_id FROM catalog.catalog_managed_images WHERE id = $1',
          [row.id],
        );
        expect(afterLostResponse.rows[0]?.status).toBe('ELIMINANDO');
        expect(afterLostResponse.rows[0]?.cleanup_claimed_at).not.toBeNull();
        expect(afterLostResponse.rows[0]?.cleanup_lease_id).not.toBeNull();

        // Neither idempotent replay nor product association may accept the receipt while ELIMINANDO.
        await expect(
          service.upload({
            actorSub: 'gestor-pg17',
            idempotencyKey,
            file: { buffer: pngBuffer, mimetype: 'image/png' },
          }),
        ).rejects.toMatchObject({
          status: 409,
          response: { code: 'IDEMPOTENCY_CONFLICT' },
        });
        await expect(
          transactions.run((tx) =>
            service.resolveProductImages(tx, 'gestor-pg17', productId, [
              { imageId: row.id, principal: true },
            ]),
          ),
        ).rejects.toMatchObject({
          status: 422,
          response: { code: 'IMAGEN_INVALIDA' },
        });

        await pause(90);
        expect(await service.cleanupConfirmedOrphans(1000, 60)).toBe(1);
        const afterRetry = await adminPool.query<{
          status: string;
          cleanup_lease_id: string | null;
        }>(
          'SELECT status, cleanup_lease_id FROM catalog.catalog_managed_images WHERE id = $1',
          [row.id],
        );
        expect(afterRetry.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
        expect(afterRetry.rows[0]?.cleanup_lease_id).toBeNull();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('rechaza asociación si limpieza ya reclamó ELIMINANDO y omite limpieza si ya pasó a ASOCIADA', async () => {
      const rowDeleting = await insertManagedRow({
        status: 'ELIMINANDO',
        ageSeconds: 7200,
        claimedAgeSeconds: 5,
      });
      const rowPending = await insertManagedRow({ ageSeconds: 7200 });
      const productId = randomUUID();
      await adminPool.query('INSERT INTO catalog.products (id) VALUES ($1)', [
        productId,
      ]);

      const removeSpy = vi.fn(async () => true);
      const storage = {
        putObject: vi.fn(),
        removeObject: removeSpy,
      } as unknown as CatalogImageStorageService;
      const service = new CatalogImageService(transactions, storage);

      // Association must reject a row already claimed in ELIMINANDO.
      await expect(
        transactions.run((tx) =>
          service.resolveProductImages(tx, 'gestor-pg17', productId, [
            { imageId: rowDeleting.id, principal: true },
          ]),
        ),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'IMAGEN_INVALIDA' },
      });

      // Association succeeds on PENDIENTE -> ASOCIADA; subsequent cleanup skips it.
      const resolved = await transactions.run((tx) =>
        service.resolveProductImages(tx, 'gestor-pg17', productId, [
          { imageId: rowPending.id, principal: true },
        ]),
      );
      expect(resolved).toEqual([
        { url: rowPending.publicUrl, principal: true },
      ]);
      expect(await service.cleanupConfirmedOrphans(1000, 60_000)).toBe(0);
      expect(removeSpy).not.toHaveBeenCalled();
    });

    it('ejecución concurrente de dos limpiadores con SKIP LOCKED procesa cada huérfana una sola vez', async () => {
      const row = await insertManagedRow({ ageSeconds: 7200 });
      const removeSpy = vi.fn(async () => {
        await pause(40);
        return true;
      });
      const storage = {
        putObject: vi.fn(),
        removeObject: removeSpy,
      } as unknown as CatalogImageStorageService;

      const cleanerA = new CatalogImageService(transactions, storage);
      const cleanerB = new CatalogImageService(transactions, storage);

      const [cleanedA, cleanedB] = await Promise.all([
        cleanerA.cleanupConfirmedOrphans(1000, 60_000),
        cleanerB.cleanupConfirmedOrphans(1000, 60_000),
      ]);

      expect(cleanedA + cleanedB).toBe(1);
      expect(removeSpy).toHaveBeenCalledTimes(1);
      const final = await adminPool.query<{ status: string }>(
        'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
        [row.id],
      );
      expect(final.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
    });

    it('fencing por cleanup_lease_id impide que un worker A obsoleto pise el takeover de B sin importar el orden de término del DELETE', async () => {
      // Case 1: A stalls until lease expires, B claims and finishes completely, then A wakes up returning true.
      const row1 = await insertManagedRow({ ageSeconds: 7200 });
      const aStarted1 = Promise.withResolvers<void>();
      const aRelease1 = Promise.withResolvers<void>();
      const cleanerA1 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => {
          aStarted1.resolve();
          await aRelease1.promise;
          return true;
        }),
      } as unknown as CatalogImageStorageService);
      const cleanerB1 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => true),
      } as unknown as CatalogImageStorageService);

      const promiseA1 = cleanerA1.cleanupConfirmedOrphans(1000, 50);
      try {
        await aStarted1.promise;
        await pause(80);

        expect(await cleanerB1.cleanupConfirmedOrphans(1000, 50)).toBe(1);
        aRelease1.resolve();
        expect(await promiseA1).toBe(0);

        const res1 = await adminPool.query<{
          status: string;
          cleanup_lease_id: string | null;
        }>(
          'SELECT status, cleanup_lease_id FROM catalog.catalog_managed_images WHERE id = $1',
          [row1.id],
        );
        expect(res1.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
        expect(res1.rows[0]?.cleanup_lease_id).toBeNull();
      } finally {
        aRelease1.resolve();
        await Promise.allSettled([promiseA1]);
      }

      // Case 2: Out-of-order DELETE completion — B takes over lease, A finishes first (returning true), THEN B finishes DELETE and confirms.
      const row2 = await insertManagedRow({ ageSeconds: 7200 });
      const aStarted2 = Promise.withResolvers<void>();
      const aRelease2 = Promise.withResolvers<void>();
      const bStarted2 = Promise.withResolvers<void>();
      const bRelease2 = Promise.withResolvers<void>();

      const cleanerA2 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => {
          aStarted2.resolve();
          await aRelease2.promise;
          return true;
        }),
      } as unknown as CatalogImageStorageService);
      const cleanerB2 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => {
          bStarted2.resolve();
          await bRelease2.promise;
          return true;
        }),
      } as unknown as CatalogImageStorageService);

      const promiseA2 = cleanerA2.cleanupConfirmedOrphans(1000, 50);
      let promiseB2: Promise<number> | undefined;
      try {
        await aStarted2.promise;
        await pause(80);

        promiseB2 = cleanerB2.cleanupConfirmedOrphans(1000, 50);
        await bStarted2.promise;

        // A's Phase 3 runs while B holds the lease — fencing must prevent A from marking HUERFANA_ELIMINADA or clearing B's lease.
        aRelease2.resolve();
        expect(await promiseA2).toBe(0);

        const mid2 = await adminPool.query<{
          status: string;
          cleanup_lease_id: string | null;
        }>(
          'SELECT status, cleanup_lease_id FROM catalog.catalog_managed_images WHERE id = $1',
          [row2.id],
        );
        expect(mid2.rows[0]?.status).toBe('ELIMINANDO');
        expect(mid2.rows[0]?.cleanup_lease_id).not.toBeNull();

        bRelease2.resolve();
        expect(await promiseB2).toBe(1);
        const final2 = await adminPool.query<{
          status: string;
          cleanup_lease_id: string | null;
        }>(
          'SELECT status, cleanup_lease_id FROM catalog.catalog_managed_images WHERE id = $1',
          [row2.id],
        );
        expect(final2.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
        expect(final2.rows[0]?.cleanup_lease_id).toBeNull();
      } finally {
        aRelease2.resolve();
        bRelease2.resolve();
        await Promise.allSettled(
          promiseB2 ? [promiseA2, promiseB2] : [promiseA2],
        );
      }
    });

    it('POST exitoso con respuesta perdida deja SUBIENDO durable, bloquea asociación/replay/verified y mantenimiento reconcilia y borra el objeto remoto', async () => {
      const makePng = () => {
        const crc32 = (data: Buffer): number => {
          let crc = 0xffffffff;
          for (const byte of data) {
            crc ^= byte;
            for (let i = 0; i < 8; i++) {
              crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
            }
          }
          return (crc ^ 0xffffffff) >>> 0;
        };
        const pngChunk = (type: string, body: Buffer) => {
          const len = Buffer.alloc(4);
          len.writeUInt32BE(body.length, 0);
          const typeBuf = Buffer.from(type, 'ascii');
          const crcBuf = Buffer.alloc(4);
          crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
          return Buffer.concat([len, typeBuf, body, crcBuf]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(1, 0);
        ihdr.writeUInt32BE(1, 4);
        ihdr[8] = 8;
        ihdr[9] = 2;
        return Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          pngChunk('IHDR', ihdr),
          pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
          pngChunk('IEND', Buffer.alloc(0)),
        ]);
      };

      delete process.env.CATALOG_IMAGE_LOCAL_DIR;
      delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
      process.env.SUPABASE_URL = 'https://sb.local.test';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
      process.env.CATALOG_IMAGE_BUCKET = 'catalog-products';

      const storage = new CatalogImageStorageService();
      const service = new CatalogImageService(transactions, storage);
      const pngBuffer = makePng();
      const idempotencyKey = randomUUID();
      const productId = randomUUID();
      await adminPool.query('INSERT INTO catalog.products (id) VALUES ($1)', [
        productId,
      ]);

      const remoteObjects = new Set<string>();
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (method === 'POST') {
            // Storage completes the upload, but HTTP response is lost due to timeout/disconnect.
            remoteObjects.add(url);
            throw new Error('ETIMEDOUT after remote write');
          }
          if (method === 'DELETE') {
            const existed = remoteObjects.delete(url);
            return new Response(null, { status: existed ? 200 : 404 });
          }
          return new Response(null, { status: 404 });
        });

      try {
        await expect(
          service.upload({
            actorSub: 'gestor-pg17',
            idempotencyKey,
            file: { buffer: pngBuffer, mimetype: 'image/png' },
          }),
        ).rejects.toMatchObject({
          status: 503,
          response: { code: 'SERVICIO_NO_DISPONIBLE' },
        });
        expect(remoteObjects.size).toBe(1);

        const rowRes = await adminPool.query<{
          id: string;
          status: string;
          public_url: string;
          object_path: string;
        }>(
          'SELECT id, status, public_url, object_path FROM catalog.catalog_managed_images WHERE actor_sub = $1 AND idempotency_key = $2',
          ['gestor-pg17', idempotencyKey],
        );
        expect(rowRes.rows).toHaveLength(1);
        const subiendoRow = rowRes.rows[0]!;
        expect(subiendoRow.status).toBe('SUBIENDO');

        // Must never be verified or associable while SUBIENDO.
        const verified = await transactions.run((tx) =>
          service.areImagesVerified(tx, { productId }, [
            subiendoRow.public_url,
          ]),
        );
        expect(verified).toBe(false);

        await expect(
          transactions.run((tx) =>
            service.resolveProductImages(tx, 'gestor-pg17', productId, [
              { imageId: subiendoRow.id, principal: true },
            ]),
          ),
        ).rejects.toMatchObject({
          status: 422,
          response: { code: 'IMAGEN_INVALIDA' },
        });

        // Idempotent retry with the same key must reject with 409 IDEMPOTENCY_CONFLICT (never verified: true).
        await expect(
          service.upload({
            actorSub: 'gestor-pg17',
            idempotencyKey,
            file: { buffer: pngBuffer, mimetype: 'image/png' },
          }),
        ).rejects.toMatchObject({
          status: 409,
          response: { code: 'IDEMPOTENCY_CONFLICT' },
        });

        await pause(60);
        expect(await service.cleanupConfirmedOrphans(30, 60_000)).toBe(1);
        expect(remoteObjects.size).toBe(0);

        const final = await adminPool.query<{ status: string }>(
          'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
          [subiendoRow.id],
        );
        expect(final.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('timeout antes de que Storage cree el objeto deja SUBIENDO y mantenimiento confirma HUERFANA_ELIMINADA con 404', async () => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const crc32 = (data: Buffer): number => {
        let crc = 0xffffffff;
        for (const byte of data) {
          crc ^= byte;
          for (let i = 0; i < 8; i++) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const pngChunk = (type: string, body: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(body.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
        return Buffer.concat([len, typeBuf, body, crcBuf]);
      };
      const pngBuffer = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 255, 0]))),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);

      delete process.env.CATALOG_IMAGE_LOCAL_DIR;
      delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
      process.env.SUPABASE_URL = 'https://sb.local.test';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
      process.env.CATALOG_IMAGE_BUCKET = 'catalog-products';

      const storage = new CatalogImageStorageService();
      const service = new CatalogImageService(transactions, storage);
      const idempotencyKey = randomUUID();
      const methodsCalled: string[] = [];

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (_input, init) => {
          const method = init?.method ?? 'GET';
          methodsCalled.push(method);
          if (method === 'POST') {
            throw new Error('AbortError: timeout before object creation');
          }
          // Storage never created the object -> DELETE returns 404.
          return new Response(null, { status: 404 });
        });

      try {
        await expect(
          service.upload({
            actorSub: 'gestor-pg17',
            idempotencyKey,
            file: { buffer: pngBuffer, mimetype: 'image/png' },
          }),
        ).rejects.toMatchObject({ status: 503 });

        await pause(60);
        expect(await service.cleanupConfirmedOrphans(30, 60_000)).toBe(1);
        expect(methodsCalled).toEqual(['POST', 'DELETE']);

        const final = await adminPool.query<{ status: string }>(
          'SELECT status FROM catalog.catalog_managed_images WHERE actor_sub = $1 AND idempotency_key = $2',
          ['gestor-pg17', idempotencyKey],
        );
        expect(final.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('recuperación tras caída del proceso en SUBIENDO con dos workers concurrentes procesa cada huérfana una vez sin tocar ASOCIADA', async () => {
      const subiendo1 = await insertManagedRow({
        status: 'SUBIENDO',
        ageSeconds: 7200,
      });
      const subiendo2 = await insertManagedRow({
        status: 'SUBIENDO',
        ageSeconds: 7200,
      });
      const associated = await insertManagedRow({
        status: 'ASOCIADA',
        ageSeconds: 7200,
      });

      const deletedPaths: string[] = [];
      const storage = {
        putObject: vi.fn(),
        removeObject: vi.fn(async (objectPath: string) => {
          await pause(30);
          deletedPaths.push(objectPath);
          return true;
        }),
      } as unknown as CatalogImageStorageService;

      const cleanerA = new CatalogImageService(transactions, storage);
      const cleanerB = new CatalogImageService(transactions, storage);

      const [cleanedA, cleanedB] = await Promise.all([
        cleanerA.cleanupConfirmedOrphans(1000, 60_000),
        cleanerB.cleanupConfirmedOrphans(1000, 60_000),
      ]);

      expect(cleanedA + cleanedB).toBe(2);
      expect(deletedPaths.sort()).toEqual(
        [subiendo1.objectPath, subiendo2.objectPath].sort(),
      );

      const statuses = await adminPool.query<{ id: string; status: string }>(
        'SELECT id, status FROM catalog.catalog_managed_images WHERE id = ANY($1::uuid[])',
        [[subiendo1.id, subiendo2.id, associated.id]],
      );
      const byId = new Map(statuses.rows.map((r) => [r.id, r.status]));
      expect(byId.get(subiendo1.id)).toBe('HUERFANA_ELIMINADA');
      expect(byId.get(subiendo2.id)).toBe('HUERFANA_ELIMINADA');
      expect(byId.get(associated.id)).toBe('ASOCIADA');
    });

    it('P2 integrado: primera subida con respuesta perdida, reintento manual con nueva clave, asociación de segunda imagen, limpieza de la primera y disponibilidad de la segunda', async () => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(1, 0);
      ihdr.writeUInt32BE(1, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const crc32 = (data: Buffer): number => {
        let crc = 0xffffffff;
        for (const byte of data) {
          crc ^= byte;
          for (let i = 0; i < 8; i++) {
            crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
          }
        }
        return (crc ^ 0xffffffff) >>> 0;
      };
      const pngChunk = (type: string, body: Buffer) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(body.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crcBuf = Buffer.alloc(4);
        crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
        return Buffer.concat([len, typeBuf, body, crcBuf]);
      };
      const pngBuffer = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', deflateSync(Buffer.from([0, 128, 255, 0]))),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);

      delete process.env.CATALOG_IMAGE_LOCAL_DIR;
      delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
      process.env.SUPABASE_URL = 'https://sb.local.test';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret';
      process.env.CATALOG_IMAGE_BUCKET = 'catalog-products';

      const storage = new CatalogImageStorageService();
      const service = new CatalogImageService(transactions, storage);
      const productId = randomUUID();
      await adminPool.query('INSERT INTO catalog.products (id) VALUES ($1)', [
        productId,
      ]);

      const remoteObjects = new Set<string>();
      let postCount = 0;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (method === 'POST') {
            postCount += 1;
            remoteObjects.add(url);
            if (postCount === 1) {
              // 1. First upload completes in Storage, but HTTP response is lost.
              throw new Error('ETIMEDOUT after remote write');
            }
            return new Response(null, { status: 200 });
          }
          if (method === 'HEAD') {
            const publicKey = url.replace(
              '/storage/v1/object/public/',
              '/storage/v1/object/',
            );
            return new Response(null, {
              status: remoteObjects.has(publicKey) ? 200 : 404,
            });
          }
          if (method === 'DELETE') {
            const existed = remoteObjects.delete(url);
            return new Response(null, { status: existed ? 200 : 404 });
          }
          return new Response(null, { status: 404 });
        });

      try {
        const key1 = randomUUID();
        const key2 = randomUUID();

        // 1. First attempt fails after Storage write -> row stays SUBIENDO.
        await expect(
          service.upload({
            actorSub: 'gestor-pg17',
            idempotencyKey: key1,
            file: { buffer: pngBuffer, mimetype: 'image/png' },
          }),
        ).rejects.toMatchObject({ status: 503 });

        // 2. Manual retry of the SAME file with a NEW idempotency key succeeds.
        const receipt2 = await service.upload({
          actorSub: 'gestor-pg17',
          idempotencyKey: key2,
          file: { buffer: pngBuffer, mimetype: 'image/png' },
        });
        expect(receipt2.status).toBe('PENDIENTE');
        expect(receipt2.verified).toBe(true);
        expect(remoteObjects.size).toBe(2);

        // 3. Associate second image with the product -> ASOCIADA.
        const resolved = await transactions.run((tx) =>
          service.resolveProductImages(tx, 'gestor-pg17', productId, [
            { imageId: receipt2.imageId, principal: true },
          ]),
        );
        expect(resolved).toEqual([{ url: receipt2.url, principal: true }]);

        // Age only the first SUBIENDO row past TTL (keeping second ASOCIADA intact).
        await adminPool.query(
          "UPDATE catalog.catalog_managed_images SET created_at = now() - interval '25 hours' WHERE idempotency_key = $1",
          [key1],
        );

        // 4. Cleanup eliminates ONLY the first uncertain upload.
        expect(await service.cleanupConfirmedOrphans(1000, 60_000)).toBe(1);
        expect(remoteObjects.size).toBe(1);

        // 5. Second image remains ASOCIADA, verified, and available in Storage.
        const rows = await adminPool.query<{
          idempotency_key: string;
          status: string;
          product_id: string | null;
        }>(
          'SELECT idempotency_key, status, product_id FROM catalog.catalog_managed_images WHERE idempotency_key = ANY($1::text[])',
          [[key1, key2]],
        );
        const byKey = new Map(rows.rows.map((r) => [r.idempotency_key, r]));
        expect(byKey.get(key1)?.status).toBe('HUERFANA_ELIMINADA');
        expect(byKey.get(key1)?.product_id).toBeNull();
        expect(byKey.get(key2)?.status).toBe('ASOCIADA');
        expect(byKey.get(key2)?.product_id).toBe(productId);

        const stillVerified = await transactions.run((tx) =>
          service.areImagesVerified(tx, { productId }, [receipt2.url]),
        );
        expect(stillVerified).toBe(true);
        expect(await storage.exists(receipt2.objectPath)).toBe(true);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  },
);
