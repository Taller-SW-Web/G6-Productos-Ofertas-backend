import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { PriceAuditSvcModule } from '../src/price-audit-svc.module.js';
import { AuditRepository } from '../src/persistence/audit.repository.js';
import { AuditFileExportWorker } from '../src/exports/audit-file-worker.js';
import { SupabaseAuditExportStorage } from '../src/exports/audit-export-storage.js';
import { IsolatedAuditPostgres } from './isolated-postgres.js';
import { SignedUser } from './signed-user.js';

describe.skipIf(process.env.AUDIT_REAL_STORAGE_TESTS !== '1')(
  'P1-01 Supabase Storage real aislado + PostgreSQL 17',
  () => {
    const database = new IsolatedAuditPostgres(),
      identity = new SignedUser();
    let app: INestApplication,
      repository: AuditRepository,
      worker: AuditFileExportWorker;
    let storage: SupabaseAuditExportStorage;
    const base = '/api/v1/auditoria-precios/exportaciones';
    const storageUrl = process.env.AUDIT_REAL_STORAGE_URL ?? '';
    const key = process.env.AUDIT_REAL_STORAGE_KEY ?? '';
    const objects: string[] = [];
    async function start() {
      const module = await Test.createTestingModule({
        imports: [
          PriceAuditSvcModule.forRoot({
            NODE_ENV: 'test',
            PORT: '3003',
            DATABASE_URL: database.runtimeUrl,
            AUTH_ISSUER: identity.issuer,
            AUTH_JWKS_URL: identity.issuer + '/jwks',
            AUDIT_STORAGE_URL: storageUrl,
            AUDIT_STORAGE_KEY: key,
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
      const url = new URL(storageUrl);
      if (
        url.hostname !== '127.0.0.1' ||
        url.protocol !== 'http:' ||
        url.pathname !== '/' ||
        !key
      )
        throw new Error(
          'Esta prueba solo admite Supabase local descartable en loopback.',
        );
      const headers: Record<string, string> = {
        apikey: key,
        'Content-Type': 'application/json',
      };
      if (!key.startsWith('sb_secret_'))
        headers.Authorization = `Bearer ${key}`;
      const existing = await fetch(
        storageUrl + '/storage/v1/bucket/price-audit-exports',
        { headers },
      );
      await existing.body?.cancel();
      const bucket = existing.ok
        ? existing
        : await fetch(storageUrl + '/storage/v1/bucket', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              id: 'price-audit-exports',
              name: 'price-audit-exports',
              public: false,
              file_size_limit: 33554432,
              allowed_mime_types: ['text/csv', 'application/pdf'],
            }),
          });
      if (!bucket.ok && bucket.status !== 409)
        throw new Error(`Bucket local no creado: HTTP${bucket.status}`);
      await bucket.body?.cancel();
      storage = new SupabaseAuditExportStorage({
        url: storageUrl,
        key,
        bucket: 'price-audit-exports',
      });
      expect(await storage.ready()).toBe(true);
      await database.start();
      await identity.start();
      await start();
      await repository.append(
        { id: randomUUID(), correlationId: null, payload: { fixture: true } },
        [
          {
            sku: 'QA-AUDIT-ÁÑ',
            productId: randomUUID(),
            priceType: 'REGULAR',
            operation: 'CREACION',
            previous: null,
            next: '49.90',
            variation: null,
            channel: 'MARKETPLACE',
            reason: 'Revisión de precio: áéíóú ñ',
            batchId: null,
            userId: null,
            email: null,
            ip: null,
            at: new Date(),
          },
        ],
      );
    }, 120000);
    afterAll(async () => {
      await app?.close();
      for (const object of objects) await storage?.remove(object);
      await identity.stop();
      await database.stop();
    });
    it.each(['CSV', 'PDF'])(
      '%s: 202, SQL, objeto privado, descarga y persistencia tras reinicio',
      async (formato) => {
        const result = await request(app.getHttpServer())
          .post(base)
          .set('Authorization', 'Bearer ' + identity.token())
          .send({ formato })
          .expect(202);
        const id = result.body.export_id;
        await vi.waitFor(
          async () => {
            worker.wake();
            expect((await repository.exportJob(id))?.status).toBe('COMPLETED');
          },
          { timeout: 15000 },
        );
        const job = (await repository.exportJob(id))!;
        const artifact = job.downloadUrl!.replace('audit-storage:', '');
        const object = storage.key(id, artifact, formato);
        objects.push(object);
        const bytes = await storage.get(object);
        expect(bytes.length).toBeGreaterThan(0);
        if (formato === 'PDF')
          expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
        else expect(bytes.toString()).toContain('Revisión de precio: áéíóú ñ');
        await expect(
          storage.put(
            object,
            bytes,
            formato === 'CSV' ? 'text/csv' : 'application/pdf',
          ),
        ).rejects.toThrow('AUDIT_STORAGE_UNAVAILABLE');
        expect((await storage.get(object)).equals(bytes)).toBe(true);
        const anonymous = await fetch(
          `${storageUrl}/storage/v1/object/price-audit-exports/${object}`,
        );
        expect(anonymous.ok).toBe(false);
        await anonymous.body?.cancel();
        await app.close();
        await start();
        expect(
          (
            await worker.download((await repository.exportJob(id))!)
          ).data.equals(bytes),
        ).toBe(true);
        await request(app.getHttpServer())
          .get(`${base}/${id}/archivo`)
          .set('Authorization', 'Bearer ' + identity.token())
          .expect(200);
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
      },
    );
  },
);
