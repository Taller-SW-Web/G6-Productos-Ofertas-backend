import { randomUUID } from 'node:crypto';
import { BulkDomainError } from '../domain/bulk.errors.js';
import type { BulkImportService } from '../bulk-import.service.js';
import type { BulkPersistenceRepository } from '../persistence/bulk.repository.js';
import { BulkContractResultDispatcherService } from './bulk-contract-result-dispatcher.js';
import { CatalogBulkResultConsumer } from './catalog-bulk-result-consumer.js';

describe('BulkContractResultDispatcherService (SKU initialization)', () => {
  function makeEnvelope(
    name:
      | 'inventory.sku.initialization.completed'
      | 'inventory.sku.initialization.rejected',
    overrides?: {
      correlationId?: string;
      sku?: string;
      code?: string | null;
    },
  ) {
    const messageId = randomUUID();
    const correlationId = overrides?.correlationId ?? randomUUID();
    const operationId = randomUUID();
    return {
      eventName: name,
      messageId,
      correlationId,
      payload: {
        message_id: messageId,
        schema_version: 2,
        occurred_at: new Date().toISOString(),
        correlation_id: correlationId,
        causation_id: randomUUID(),
        operation_id: operationId,
        producer: 'inventory-svc',
        kind: 'result',
        name,
        data: {
          sku: overrides?.sku ?? 'H6-TRAIN-1212-B',
          product_id: randomUUID(),
          variant_id: null,
          status: name.endsWith('.completed') ? 'INITIALIZED' : 'REJECTED',
          code: overrides?.code ?? null,
          completed_at: new Date().toISOString(),
        },
      },
    };
  }

  it('correlates inventory.sku.initialization.completed to the unique Bulk ALTA row', async () => {
    const batchId = randomUUID();
    const rowId = randomUUID();
    const resolveInventoryInitializationTarget = vi
      .fn()
      .mockResolvedValue({ status: 'MATCHED', batchId, rowId });
    const applyDomainResult = vi
      .fn()
      .mockResolvedValue({ processed: true, result: 'COMPLETED' });
    const dispatcher = new BulkContractResultDispatcherService({
      resolveInventoryInitializationTarget,
      applyDomainResult,
    } as unknown as BulkImportService);

    const input = makeEnvelope('inventory.sku.initialization.completed');
    await dispatcher.dispatch(input);

    expect(resolveInventoryInitializationTarget).toHaveBeenCalledWith(
      input.correlationId,
      'H6-TRAIN-1212-B',
    );
    expect(applyDomainResult).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId,
        rowId,
        domain: 'INVENTARIO',
        action: 'SKU_INITIALIZATION',
        skuId: 'H6-TRAIN-1212-B',
        status: 'COMPLETED',
        eventName: 'inventory.sku.initialization.completed',
        messageId: input.messageId,
        correlationId: input.correlationId,
      }),
    );
  });

  it('records FAILED when inventory.sku.initialization.rejected arrives for a matched row', async () => {
    const batchId = randomUUID();
    const rowId = randomUUID();
    const applyDomainResult = vi
      .fn()
      .mockResolvedValue({ processed: true, result: 'FAILED' });
    const dispatcher = new BulkContractResultDispatcherService({
      resolveInventoryInitializationTarget: vi
        .fn()
        .mockResolvedValue({ status: 'MATCHED', batchId, rowId }),
      applyDomainResult,
    } as unknown as BulkImportService);

    const input = makeEnvelope('inventory.sku.initialization.rejected', {
      code: 'UBICACION_NO_ENCONTRADA',
    });
    await dispatcher.dispatch(input);

    expect(applyDomainResult).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId,
        rowId,
        domain: 'INVENTARIO',
        action: 'SKU_INITIALIZATION',
        status: 'FAILED',
        errorCode: 'UBICACION_NO_ENCONTRADA',
      }),
    );
  });

  it.each(['NOT_BULK', 'NOT_APPLICABLE', 'TERMINAL_BATCH', 'TERMINAL_ROW'] as const)(
    'ignores %s without error or DLQ',
    async (status) => {
      const applyDomainResult = vi.fn();
      const dispatcher = new BulkContractResultDispatcherService({
        resolveInventoryInitializationTarget: vi
          .fn()
          .mockResolvedValue({ status }),
        applyDomainResult,
      } as unknown as BulkImportService);

      await expect(
        dispatcher.dispatch(
          makeEnvelope('inventory.sku.initialization.completed'),
        ),
      ).resolves.toBeUndefined();
      expect(applyDomainResult).not.toHaveBeenCalled();
    },
  );

  it('fails closed when correlation_id + sku target is AMBIGUOUS', async () => {
    const dispatcher = new BulkContractResultDispatcherService({
      resolveInventoryInitializationTarget: vi
        .fn()
        .mockResolvedValue({ status: 'AMBIGUOUS' }),
      applyDomainResult: vi.fn(),
    } as unknown as BulkImportService);

    await expect(
      dispatcher.dispatch(
        makeEnvelope('inventory.sku.initialization.completed'),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('persists out-of-order DEPENDENCY_PENDING initialization events for replay instead of dead-lettering', async () => {
    const persistPendingContractResult = vi
      .fn()
      .mockResolvedValue({ processed: true, result: 'PENDING_REPLAY' });
    const persistInvalid = vi.fn();
    const consumer = new CatalogBulkResultConsumer(
      {
        persistPendingContractResult,
        recordInvalidCatalogResult: persistInvalid,
      } as unknown as BulkPersistenceRepository,
      null,
      {
        dispatch: vi
          .fn()
          .mockRejectedValue(
            new BulkDomainError(
              'DEPENDENCY_PENDING',
              'Dependent domain result arrived before Catalog confirmation',
            ),
          ),
      },
    );

    const input = makeEnvelope('inventory.sku.initialization.completed');
    await consumer.consumeServiceBusMessage({
      messageId: input.messageId,
      correlationId: input.correlationId,
      subject: input.eventName,
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify(input.payload), 'utf8'),
    });

    expect(persistPendingContractResult).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: input.messageId,
        eventName: 'inventory.sku.initialization.completed',
        correlationId: input.correlationId,
      }),
    );
    expect(persistInvalid).not.toHaveBeenCalled();
  });
});
