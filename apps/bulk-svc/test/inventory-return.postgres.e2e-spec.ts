import {
  BULK_TEMPLATE_HEADERS,
  createBulkTemplateXlsx,
} from '../src/domain/bulk-template-v2.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { IsolatedAuditPostgres } from '../../price-audit-svc/test/isolated-postgres.js';
import { BulkPersistenceRepository } from '../src/persistence/bulk.repository.js';
import { bulkSchema } from '../src/persistence/bulk.schema.js';
import { BulkImportService } from '../src/bulk-import.service.js';
import { CatalogBulkResultConsumer } from '../src/messaging/catalog-bulk-result-consumer.js';
import { BulkContractResultDispatcherService } from '../src/messaging/bulk-contract-result-dispatcher.js';

describe.skipIf(process.env.PRICE_AUDIT_TEST_POSTGRES !== '1')(
  'IMP-00 retorno Inventory → Bulk con PostgreSQL 17 aislado',
  () => {
    const db = new IsolatedAuditPostgres();
    let importer: BulkImportService, consumer: CatalogBulkResultConsumer;
    beforeAll(async () => {
      await db.start();
      await db.admin!.query(
        'CREATE ROLE po_bulk_owner NOLOGIN; CREATE SCHEMA bulk AUTHORIZATION po_bulk_owner; SET ROLE po_bulk_owner',
      );
      const files = [
        'apps/bulk-svc/test/fixtures/0001_create_bulk_persistence.sql',
        ...[
          '0002_export_source_snapshot',
          '0003_export_claim_lease',
          '0004_catalog_claim_check_content',
          '0005_actor_ownership',
          '0006_owner_correlation_identity',
          '0007_bulk_retry_v1',
          '0008_h5_outbox_delivery',
          '0009_h5_outbox_delivery_all_destinations',
          '0010_import_admission_invariant',
          '0011_export_admission_correlation',
          '0012_bulk_search_path_and_fk_index',
          '0013_export_scope_filters',
        ].map((name) => `apps/bulk-svc/migrations/${name}.sql`),
      ];
      for (const file of files)
        await db.admin!.query(await readFile(file, 'utf8'));
      await db.admin!.query('RESET ROLE');
      const repository = new BulkPersistenceRepository(
        drizzle(db.admin!, { schema: bulkSchema }),
      );
      importer = new BulkImportService(repository);
      consumer = new CatalogBulkResultConsumer(
        repository,
        null,
        new BulkContractResultDispatcherService(importer),
      );
    }, 90000);
    afterAll(async () => {
      await consumer?.onModuleDestroy();
      await db.stop();
    });
    it.each([
      ['CSV', 'completed'],
      ['XLSX', 'completed'],
      ['CSV', 'rejected'],
    ] as const)(
      '%s: retorno %s se persiste una vez en inbox, paso, fila y lote',
      async (format, result) => {
        const batchId = randomUUID(),
          correlationId = randomUUID(),
          ownerSub = randomUUID();
        const locationId = randomUUID();
        const sku = `QA-RETURN-${randomUUID()}`;
        const row = [
          'ALTA',
          '',
          '',
          sku,
          '',
          'Producto QA aislado',
          'Prueba de importación sin producción',
          randomUUID(),
          randomUUID(),
          randomUUID(),
          'false',
          '49.90',
          '[]',
          '',
          '',
          '1',
        ];
        const bytes =
          format === 'CSV'
            ? Buffer.from(
                BULK_TEMPLATE_HEADERS.join(',') +
                  '\r\n' +
                  row.join(',') +
                  '\r\n',
              )
            : createBulkTemplateXlsx([row]);
        vi.stubEnv('BULK_DEFAULT_LOCATION_ID', locationId);
        const admission = await importer.receiveImport({
          bytes,
          format,
          templateVersion: 2,
          ownerSub,
          correlationId,
          contentRef: `bulk/test/${batchId}.${format.toLowerCase()}`,
          batchId,
        });
        vi.unstubAllEnvs();
        const rowId = admission.parsed.rows[0]!.rowId;
        expect(admission.parsed.rows).toHaveLength(1);
        expect(admission.parsed.rows[0]!.product.precioBaseInicial).toBe(49.9);
        await importer.applyDomainResult({
          batchId,
          rowId,
          domain: 'CATALOGO',
          messageId: randomUUID(),
          correlationId,
          operationId: randomUUID(),
          eventName: 'catalog.bulk.upsert.completed',
          action: 'UPSERT',
          status: 'COMPLETED',
        });
        const pricing = await db.admin!.query(
          "select payload from bulk.outbox where event_name='pricing.bulk.price.apply.requested' and payload->'data'->>'batch_id'=$1",
          [batchId],
        );
        const command = pricing.rows[0].payload;
        await importer.applyDomainResult({
          batchId,
          rowId,
          domain: 'PRICING',
          messageId: randomUUID(),
          correlationId,
          operationId: command.operation_id,
          causationId: command.message_id,
          eventName: 'pricing.bulk.price.apply.completed',
          action: 'PRICE_BULK_APPLY',
          skuId: sku,
          status: 'COMPLETED',
        });
        const initMessageId = randomUUID();
        await consumer.consumeServiceBusMessage({
          messageId: initMessageId,
          correlationId,
          subject: 'inventory.sku.initialization.completed',
          contentType: 'application/json',
          body: Buffer.from(
            JSON.stringify({
              message_id: initMessageId,
              correlation_id: correlationId,
              operation_id: randomUUID(),
              causation_id: randomUUID(),
              schema_version: 2,
              occurred_at: new Date().toISOString(),
              producer: 'inventory-svc',
              kind: 'result',
              name: 'inventory.sku.initialization.completed',
              data: {
                sku,
                product_id: randomUUID(),
                variant_id: null,
                status: 'INITIALIZED',
                code: null,
                completed_at: new Date().toISOString(),
              },
            }),
          ),
        });
        const messageId = randomUUID();
        const envelope = {
          message_id: messageId,
          correlation_id: correlationId,
          operation_id: randomUUID(),
          causation_id: randomUUID(),
          schema_version: 1,
          occurred_at: new Date().toISOString(),
          producer: 'inventory-svc',
          kind: 'result',
          name: `inventory.bulk.stock.adjust.${result}`,
          data: {
            batch_id: batchId,
            row_operation_id: rowId,
            sku,
            operation_id: randomUUID(),
            ...(result === 'rejected'
              ? {
                  code: 'VERSION_CONFLICT',
                  detail: 'La versión de stock cambió.',
                }
              : {}),
          },
        };
        const delivery = {
          messageId,
          correlationId,
          subject: envelope.name,
          contentType: 'application/json',
          body: Buffer.from(JSON.stringify(envelope)),
        };
        await consumer.consumeServiceBusMessage(delivery);
        await consumer.consumeServiceBusMessage(delivery);
        const snapshot = await importer.getSnapshot(batchId, ownerSub);
        expect(snapshot.rows[0]!.steps).toContainEqual(
          expect.objectContaining({
            domain: 'INVENTARIO',
            status: result === 'completed' ? 'COMPLETED' : 'FAILED',
          }),
        );
        const inbox = await db.admin!.query(
          "select count(*)::int n from bulk.inbox where message_id=$1 and handler='bulk.domain-result'",
          [messageId],
        );
        expect(inbox.rows[0].n).toBe(1);
        const batch = await db.admin!.query(
          'select status,completed_rows,failed_rows from bulk.batch_jobs where batch_id=$1',
          [batchId],
        );
        expect(batch.rows[0]).toMatchObject({
          status: 'COMPLETED',
          completed_rows: result === 'completed' ? 1 : 0,
          failed_rows: result === 'rejected' ? 1 : 0,
        });
      },
    );
  },
);
