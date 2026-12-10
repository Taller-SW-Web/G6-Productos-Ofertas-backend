import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PriceAuditSvcModule } from '../src/price-audit-svc.module.js';
import { AuditRepository } from '../src/persistence/audit.repository.js';
import { AuditDatabase } from '../src/persistence/audit.database.js';
import { AuditFileExportWorker } from '../src/exports/audit-file-worker.js';
import { IsolatedAuditPostgres } from './isolated-postgres.js';
import { SignedUser } from './signed-user.js';
import { PrivateStorageFixture } from './private-storage.fixture.js';
import { SupabaseAuditExportStorage } from '../src/exports/audit-export-storage.js';

describe.skipIf(process.env.PRICE_AUDIT_TEST_POSTGRES !== '1')(
  'P2: sondeo de exportaciones reclamables con PostgreSQL 17',
  () => {
    const fixture = new IsolatedAuditPostgres();
    let database: AuditDatabase;
    let repository: AuditRepository;
    beforeAll(async () => {
      await fixture.start();
      database = new AuditDatabase({
        nodeEnv: 'test',
        securityMode: 'G7_AUTHENTICATED',
        port: 3003,
        hotRetentionMonths: 24,
        archiveRetentionYears: 5,
        databaseUrl: fixture.runtimeUrl,
        databaseSsl: false,
      });
      repository = new AuditRepository(database);
    }, 90000);
    afterAll(async () => {
      await database?.onApplicationShutdown();
      await fixture.stop();
    });
    it('distingue cola y lease vencido de leases activos y estados terminales, sin mutar trabajos', async () => {
      expect(await repository.hasPendingExports()).toBe(false);
      const id = randomUUID();
      for (const [jobId, status] of [
        [id, 'PROCESSING'],
        [randomUUID(), 'COMPLETED'],
        [randomUUID(), 'FAILED_GENERAL'],
      ]) {
        await fixture.admin!.query(
          `INSERT INTO price_audit.export_jobs
          (id, formato, filters, usuario_id, record_count, status)
          VALUES ($1, 'CSV', '{}', 'probe', 0, $2)`,
          [jobId, status],
        );
      }
      const before = (
        await fixture.admin!.query(
          'SELECT * FROM price_audit.export_jobs ORDER BY id',
        )
      ).rows;
      expect(await repository.hasPendingExports()).toBe(false);
      expect(
        (
          await fixture.admin!.query(
            'SELECT * FROM price_audit.export_jobs ORDER BY id',
          )
        ).rows,
      ).toEqual(before);
      await fixture.admin!.query(
        "UPDATE price_audit.export_jobs SET status='QUEUED' WHERE id=$1",
        [id],
      );
      expect(await repository.hasPendingExports()).toBe(true);
      await fixture.admin!.query(
        "UPDATE price_audit.export_jobs SET status='COMPLETED' WHERE id=$1",
        [id],
      );
      expect(await repository.hasPendingExports()).toBe(false);
      const staleId = randomUUID();
      await fixture.admin!.query(
        `INSERT INTO price_audit.export_jobs
          (id, formato, filters, usuario_id, record_count, status, updated_at)
          VALUES ($1, 'CSV', '{}', 'probe', 0, 'PROCESSING', now()-interval '16 minutes')`,
        [staleId],
      );
      expect(await repository.hasPendingExports()).toBe(true);
      await fixture.admin!.query(
        'UPDATE price_audit.export_jobs SET updated_at=now() WHERE id=$1',
        [staleId],
      );
      expect(await repository.hasPendingExports()).toBe(false);
    });
  },
);

describe.skipIf(process.env.PRICE_AUDIT_TEST_POSTGRES !== '1')(
  'QA-06 PostgreSQL 17 + HTTP Storage privado aislado',
  () => {
    const database = new IsolatedAuditPostgres(),
      identity = new SignedUser(),
      storage = new PrivateStorageFixture();
    let app: INestApplication,
      repository: AuditRepository,
      worker: AuditFileExportWorker;
    const base = '/api/v1/auditoria-precios/exportaciones';
    const auth = () => 'Bearer ' + identity.token();
    async function start() {
      const module = await Test.createTestingModule({
        imports: [
          PriceAuditSvcModule.forRoot({
            NODE_ENV: 'test',
            PORT: '3003',
            DATABASE_URL: database.runtimeUrl,
            AUTH_ISSUER: identity.issuer,
            AUTH_JWKS_URL: identity.issuer + '/jwks',
            AUDIT_STORAGE_URL: storage.url,
            AUDIT_STORAGE_KEY: storage.key,
            AUDIT_EXPORT_FONT: resolve(
              'apps/price-audit-svc/assets/font/Abel-Regular.ttf',
            ),
          }),
        ],
      }).compile();
      app = module.createNestApplication({ logger: false });
      await app.init();
      repository = app.get(AuditRepository);
      worker = app.get(AuditFileExportWorker);
    }
    beforeAll(async () => {
      await database.start();
      await identity.start();
      await storage.start();
      await start();
    }, 90000);
    afterAll(async () => {
      await app?.close();
      await storage.stop();
      await identity.stop();
      await database.stop();
    });
    it.each(['CSV', 'PDF'])(
      '202 → fila → objeto → descarga %s tras reemplazar proceso',
      async (formato) => {
        const admission = await request(app.getHttpServer())
          .post(base)
          .set('Authorization', auth())
          .send({ formato })
          .expect(202);
        const id = String(admission.body.export_id);
        await vi.waitFor(
          async () => {
            worker.wake();
            expect((await repository.exportJob(id))?.status).toBe('COMPLETED');
          },
          { timeout: 10000 },
        );
        const job = (await repository.exportJob(id))!;
        expect(job.downloadUrl).toMatch(/^audit-storage:/);
        expect(
          [...storage.objects.keys()].some((key) => key.startsWith(id)),
        ).toBe(true);
        const first = await worker.download(job);
        expect(first.data.length).toBeGreaterThan(0);
        if (formato === 'PDF')
          expect(first.data.subarray(0, 5).toString()).toBe('%PDF-');
        await app.close();
        await start();
        const second = await worker.download((await repository.exportJob(id))!);
        expect(second.data.equals(first.data)).toBe(true);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .set('Authorization', auth())
          .expect(200);
        await request(app.getHttpServer())
          .get(`${base}/${id}`)
          .set(
            'Authorization',
            'Bearer ' + identity.token({ sub: randomUUID() }),
          )
          .expect(404);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .set(
            'Authorization',
            'Bearer ' + identity.token({ sub: randomUUID() }),
          )
          .expect(404);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .expect(401);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .set('Authorization', 'Bearer ' + identity.token({ roles: [] }))
          .expect(403);
        const objectKey = [...storage.objects.keys()].find((key) =>
          key.startsWith(id),
        )!;
        storage.objects.delete(objectKey);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .set('Authorization', auth())
          .expect(503);
      },
    );
    it('rechaza bucket público antes del INSERT con un código seguro para el cliente', async () => {
      const before = await database.admin!.query(
        'select count(*)::int as n from price_audit.export_jobs',
      );
      storage.publicBucket = true;
      try {
        const result = await request(app.getHttpServer())
          .post(base)
          .set('Authorization', auth())
          .send({ formato: 'PDF' })
          .expect(503);
        expect(result.body.code).toBe('EXPORTACION_NO_ADMITIDA');
        const after = await database.admin!.query(
          'select count(*)::int as n from price_audit.export_jobs',
        );
        expect(after.rows).toEqual(before.rows);
      } finally {
        storage.publicBucket = false;
      }
    });
    it('una subida fallida nunca declara COMPLETED', async () => {
      storage.failUpload = true;
      try {
        const admission = await request(app.getHttpServer())
          .post(base)
          .set('Authorization', auth())
          .send({ formato: 'CSV' })
          .expect(202);
        await vi.waitFor(
          async () => {
            worker.wake();
            expect(
              (await repository.exportJob(admission.body.export_id))?.status,
            ).toBe('FAILED_GENERAL');
          },
          { timeout: 10000 },
        );
      } finally {
        storage.failUpload = false;
      }
    });
    it('COMMIT confirmado con respuesta perdida conserva el objeto referenciado durante limpieza', async () => {
      await worker.onApplicationShutdown();
      const job = await repository.createExport({}, 'CSV', randomUUID());
      const remote = new SupabaseAuditExportStorage({
        url: storage.url,
        key: storage.key,
        bucket: 'price-audit-exports',
      });
      const original = repository.transaction.bind(repository);
      let transactions = 0;
      const spy = vi
        .spyOn(repository, 'transaction')
        .mockImplementation(async (operation, readonly) => {
          const result = await original(operation, readonly);
          if (++transactions === 3) throw new Error('Respuesta COMMIT perdida');
          return result;
        });
      try {
        await repository.processExport(async (claimed) => {
          const artifactId = randomUUID(),
            key = remote.key(claimed.id, artifactId, claimed.format);
          await remote.put(key, Buffer.from('cabecera\r\n'), 'text/csv');
          return {
            artifactId,
            reference: `audit-storage:${artifactId}`,
            discard: () => remote.remove(key),
          };
        });
      } finally {
        spy.mockRestore();
      }
      const completed = (await repository.exportJob(job.id))!;
      expect(completed.status).toBe('COMPLETED');
      const key = [...storage.objects.keys()].find((key) =>
        key.startsWith(job.id),
      )!;
      storage.objects.get(key)!.updated_at = '2000-01-01T00:00:00Z';
      const orphan = remote.key(randomUUID(), randomUUID(), 'CSV');
      storage.objects.set(orphan, {
        data: Buffer.from('huérfano'),
        updated_at: '2000-01-01T00:00:00Z',
      });
      await worker.cleanupOrphanedArtifacts();
      expect(storage.objects.has(orphan)).toBe(false);
      expect(storage.objects.has(key)).toBe(true);
      expect((await worker.download(completed)).data.toString()).toBe(
        'cabecera\r\n',
      );
    });
  },
);
