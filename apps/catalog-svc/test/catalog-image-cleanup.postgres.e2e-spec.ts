import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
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

    it('reversión transitoria a PENDIENTE cuando falla Storage DELETE permite reintento posterior', async () => {
      const row = await insertManagedRow({ ageSeconds: 7200 });
      const removeSpy = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const storage = {
        putObject: vi.fn(),
        removeObject: removeSpy,
      } as unknown as CatalogImageStorageService;
      const service = new CatalogImageService(transactions, storage);

      expect(await service.cleanupConfirmedOrphans(1000, 60_000)).toBe(0);
      const afterFail = await adminPool.query<{
        status: string;
        cleanup_claimed_at: Date | null;
      }>(
        'SELECT status, cleanup_claimed_at FROM catalog.catalog_managed_images WHERE id = $1',
        [row.id],
      );
      expect(afterFail.rows[0]?.status).toBe('PENDIENTE');
      expect(afterFail.rows[0]?.cleanup_claimed_at).toBeNull();

      expect(await service.cleanupConfirmedOrphans(1000, 60_000)).toBe(1);
      const afterRetry = await adminPool.query<{ status: string }>(
        'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
        [row.id],
      );
      expect(afterRetry.rows[0]?.status).toBe('HUERFANA_ELIMINADA');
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
      // Case 1: A stalls until lease expires, B claims and finishes completely, then A wakes up returning false (would revert to PENDIENTE without fencing).
      const row1 = await insertManagedRow({ ageSeconds: 7200 });
      const aStarted1 = Promise.withResolvers<void>();
      const aRelease1 = Promise.withResolvers<void>();
      const cleanerA1 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => {
          aStarted1.resolve();
          await aRelease1.promise;
          return false;
        }),
      } as unknown as CatalogImageStorageService);
      const cleanerB1 = new CatalogImageService(transactions, {
        putObject: vi.fn(),
        removeObject: vi.fn(async () => true),
      } as unknown as CatalogImageStorageService);

      const promiseA1 = cleanerA1.cleanupConfirmedOrphans(1000, 50);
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

      // Case 2: Out-of-order DELETE completion — B takes over lease, A finishes first (returning false), THEN B finishes DELETE and confirms.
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
          return false;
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
      await aStarted2.promise;
      await pause(80);

      const promiseB2 = cleanerB2.cleanupConfirmedOrphans(1000, 50);
      await bStarted2.promise;

      // A's Phase 3 runs while B holds the lease — fencing must prevent A from reverting row2 to PENDIENTE.
      aRelease2.resolve();
      expect(await promiseA2).toBe(0);

      const mid2 = await adminPool.query<{ status: string }>(
        'SELECT status FROM catalog.catalog_managed_images WHERE id = $1',
        [row2.id],
      );
      expect(mid2.rows[0]?.status).toBe('ELIMINANDO');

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
    });
  },
);
