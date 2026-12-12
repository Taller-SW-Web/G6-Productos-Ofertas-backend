import { randomUUID } from 'node:crypto';
import {
  activeAttempt,
  assertCatalogPublication,
  envelope,
  initialBulkAttemptId,
  InvalidCatalogMessage,
  manualRetryAllowed,
  parseCatalogMessage,
  preparationTimeout,
} from './catalog-messages.js';

describe('Catalog preparation message contract and retry identity', () => {
  it('REACT valida el snapshot efectivo y rechaza versiones o estados ambiguos', () => {
    const data = {
      product_id: randomUUID(),
      sku: 'REACT',
      product_version: 4,
      active: true,
      changed_at: new Date().toISOString(),
    };
    expect(
      envelope(
        'catalog.sku.commercial-state.changed',
        data,
        randomUUID(),
        randomUUID(),
      ).kind,
    ).toBe('event');
    for (const invalid of [
      { ...data, active: 'true' },
      { ...data, product_version: 0 },
      { ...data, product_version: Number.MAX_SAFE_INTEGER + 1 },
      { ...data, sku_version: 4 },
    ]) {
      expect(() =>
        envelope(
          'catalog.sku.commercial-state.changed',
          invalid,
          randomUUID(),
          randomUUID(),
        ),
      ).toThrow(InvalidCatalogMessage);
    }
  });

  it.each([
    {
      name: 'catalog.product.deactivated',
      data: {
        product_id: 'product-opaque',
        product_version: 3,
        changed_at: '2026-11-04T12:00:00.000Z',
      },
    },
    {
      name: 'catalog.sku.deactivated',
      data: {
        sku: '000-opaque',
        product_id: 'product-opaque',
        sku_version: 5,
        changed_at: '2026-11-04T12:00:00.000Z',
      },
    },
  ])(
    'serializes the exact AsyncAPI deactivation payload: $name',
    ({ name, data }) => {
      const message = envelope(name, data, randomUUID(), randomUUID());
      assertCatalogPublication(message);
      const serialized = JSON.parse(JSON.stringify(message)) as typeof message;
      expect(Object.keys(serialized.data).sort()).toEqual(
        Object.keys(data).sort(),
      );
      expect(serialized.data).toEqual(data);
    },
  );
  it.each([
    [
      'missing product version',
      'catalog.product.deactivated',
      { product_id: 'p', changed_at: '2026-11-04T12:00:00.000Z' },
    ],
    [
      'extra product key',
      'catalog.product.deactivated',
      {
        product_id: 'p',
        product_version: 1,
        changed_at: '2026-11-04T12:00:00.000Z',
        motivo: 'extra',
      },
    ],
    [
      'unsafe product version',
      'catalog.product.deactivated',
      {
        product_id: 'p',
        product_version: Number.MAX_SAFE_INTEGER + 1,
        changed_at: '2026-11-04T12:00:00.000Z',
      },
    ],
    [
      'zero sku version',
      'catalog.sku.deactivated',
      {
        sku: 's',
        product_id: 'p',
        sku_version: 0,
        changed_at: '2026-11-04T12:00:00.000Z',
      },
    ],
    [
      'variant id is not contracted',
      'catalog.sku.deactivated',
      {
        sku: 's',
        product_id: 'p',
        sku_version: 1,
        changed_at: '2026-11-04T12:00:00.000Z',
        variant_id: 'v',
      },
    ],
    [
      'invalid timestamp',
      'catalog.sku.deactivated',
      { sku: 's', product_id: 'p', sku_version: 1, changed_at: 'not-a-time' },
    ],
    [
      'offset timestamp is not canonical UTC',
      'catalog.product.deactivated',
      {
        product_id: 'p',
        product_version: 1,
        changed_at: '2026-11-04T12:00:00+01:00',
      },
    ],
  ])('rejects invalid deactivation publication: %s', (_label, name, data) => {
    expect(() =>
      envelope(name, data as Record<string, unknown>, randomUUID()),
    ).toThrow(InvalidCatalogMessage);
  });
  const result = () => ({
    message_id: randomUUID(),
    schema_version: 1,
    occurred_at: new Date().toISOString(),
    correlation_id: randomUUID(),
    operation_id: randomUUID(),
    causation_id: randomUUID(),
    producer: 'inventory-svc',
    kind: 'result',
    name: 'inventory.sku.initialization.completed',
    data: {
      product_id: randomUUID(),
      sku: '0000123',
      variant_id: null,
      status: 'INITIALIZED',
      completed_at: new Date().toISOString(),
    },
  });
  it('validates typed results and preserves SKU identity', () => {
    expect(parseCatalogMessage(result()).data.sku).toBe('0000123');
  });
  it('derives a stable versioned initial attempt identity and validates V2 receipts', () => {
    const operationId = randomUUID();
    const rowOperationId = randomUUID();
    const attemptId = initialBulkAttemptId(operationId, rowOperationId);
    expect(initialBulkAttemptId(operationId, rowOperationId)).toBe(attemptId);
    expect(attemptId).toMatch(/^[0-9a-f-]{36}$/);
    const message = envelope(
      'catalog.bulk.upsert.completed',
      {
        batch_id: randomUUID(),
        batch_operation_id: operationId,
        command_attempt_id: null,
        results: [
          {
            row_number: 2,
            row_operation_id: rowOperationId,
            product_id: randomUUID(),
            sku_base: 'SKU-A',
            attempt_id: attemptId,
            attempt_number: 1,
            status: 'COMPLETED',
            effect_state: 'APPLIED',
            retriable: false,
            code: null,
          },
        ],
      },
      randomUUID(),
      operationId,
      randomUUID(),
      2,
    );
    expect(() => assertCatalogPublication(message)).not.toThrow();
    expect(() =>
      envelope(
        'catalog.bulk.upsert.completed',
        {
          ...message.data,
          results: [
            {
              ...(message.data.results as Record<string, unknown>[])[0],
              status: 'REJECTED',
              effect_state: 'UNKNOWN',
              retriable: true,
              code: 'INTERNAL_ERROR',
            },
          ],
        },
        message.correlation_id,
        operationId,
        randomUUID(),
        2,
      ),
    ).toThrow(InvalidCatalogMessage);
  });
  it('validates the strict V4 envelope and preserves command causation', () => {
    const operationId = randomUUID();
    const previousCommandMessageId = randomUUID();
    const command: CatalogEnvelope = {
      message_id: randomUUID(),
      schema_version: 4,
      occurred_at: new Date().toISOString(),
      correlation_id: randomUUID(),
      causation_id: previousCommandMessageId,
      operation_id: operationId,
      producer: 'bulk-svc',
      kind: 'command',
      name: 'catalog.bulk.upsert.requested',
      data: {
        batch_id: randomUUID(),
        batch_operation_id: operationId,
        template_version: 2,
        mode: 'ALTA',
        content_ref: {
          content_id: randomUUID(),
          sha256: 'c'.repeat(64),
          byte_length: 1200,
          content_type: 'application/json',
        },
        retry: {
          protocol: 'BULK_RETRY_V1',
          command_attempt_id: randomUUID(),
          attempt_number: 2,
          previous_command_message_id: previousCommandMessageId,
          rows: [
            {
              row_operation_id: randomUUID(),
              attempt_id: randomUUID(),
              previous_attempt_id: randomUUID(),
            },
          ],
        },
      },
    };
    expect(parseCatalogMessage(command)).toEqual(command);
    expect(() =>
      parseCatalogMessage({
        ...command,
        causation_id: randomUUID(),
      }),
    ).toThrow(InvalidCatalogMessage);
    expect(() =>
      parseCatalogMessage({
        ...command,
        data: {
          ...command.data,
          retry: {
            ...(command.data.retry as Record<string, unknown>),
            rows: [
              ...(command.data.retry as { rows: unknown[] }).rows,
              ...(command.data.retry as { rows: unknown[] }).rows,
            ],
          },
        },
      }),
    ).toThrow(InvalidCatalogMessage);
  });
  it('requires real Pricing receipt identifiers before accepting COMPLETED', () => {
    const message = {
      ...result(),
      producer: 'pricing-svc',
      name: 'pricing.product.initialization.completed',
      data: {
        product_id: randomUUID(),
        sku_base: '000-price',
        status: 'READY',
        completed_at: new Date().toISOString(),
        price_version: 1,
        vigencia_id: randomUUID(),
        code: null,
      },
    };
    expect(parseCatalogMessage(message)).toEqual(message);
    for (const patch of [
      { price_version: null },
      { price_version: undefined },
      { price_version: 0 },
      { vigencia_id: null },
      { vigencia_id: undefined },
      { vigencia_id: '' },
    ])
      expect(() =>
        parseCatalogMessage({
          ...message,
          data: { ...message.data, ...patch },
        }),
      ).toThrow(InvalidCatalogMessage);
    expect(
      parseCatalogMessage({
        ...message,
        name: 'pricing.product.initialization.rejected',
        data: {
          ...message.data,
          status: 'REJECTED',
          price_version: null,
          vigencia_id: null,
          code: 'VALIDACION',
        },
      }).data.status,
    ).toBe('REJECTED');
  });
  it.each([false, true])(
    'accepts the real Inventory v2 result with the same typed payload; rejected=%s',
    (rejected) => {
      const message = {
        ...result(),
        schema_version: 2,
        name:
          'inventory.sku.initialization.' +
          (rejected ? 'rejected' : 'completed'),
        data: {
          ...result().data,
          status: rejected ? 'REJECTED' : 'INITIALIZED',
          code: rejected ? 'UBICACION_NO_ENCONTRADA' : null,
        },
      };
      expect(parseCatalogMessage(message)).toEqual(message);
      for (const patch of [
        { producer: 'pricing-svc' },
        { causation_id: null },
        { operation_id: null },
        { data: { ...message.data, status: 'READY' } },
      ])
        expect(() => parseCatalogMessage({ ...message, ...patch })).toThrow(
          InvalidCatalogMessage,
        );
    },
  );
  it('validates all typed master identities without assigning an entity ID format', () => {
    for (const entity_type of [
      'CATEGORY',
      'BRAND',
      'PRODUCT_TYPE',
      'CHARACTERISTIC_VALUE',
      'PRODUCT_TYPE_CHARACTERISTIC',
    ]) {
      const message = {
        ...result(),
        producer: 'taxonomy-svc',
        kind: 'command',
        name: 'taxonomy.master.deactivation.check.requested',
        data: {
          entity_type,
          entity_id: 'opaque / 000',
          version: 7,
          ...(entity_type === 'PRODUCT_TYPE_CHARACTERISTIC'
            ? {
                tipo_producto_id: 'type / 000',
                caracteristica_id: 'char / 000',
              }
            : {}),
        },
      };
      expect(parseCatalogMessage(message).data.entity_id).toBe('opaque / 000');
      for (const patch of [
        { version: null },
        { version: -1 },
        { version: 1.5 },
        { entity_id: '' },
        { entity_type: 'CHARACTERISTIC' },
      ])
        expect(() =>
          parseCatalogMessage({
            ...message,
            data: { ...message.data, ...patch },
          }),
        ).toThrow(InvalidCatalogMessage);
      expect(() =>
        parseCatalogMessage({ ...message, operation_id: null }),
      ).toThrow(InvalidCatalogMessage);
      expect(
        parseCatalogMessage({
          ...message,
          kind: 'result',
          name: 'taxonomy.master.deactivation.rejected',
          data: { ...message.data, reason: 'TIMEOUT' },
        }).kind,
      ).toBe('result');
      for (const result of ['CLEAR', 'IN_USE'])
        expect(
          envelope(
            'catalog.master.deactivation.checked',
            { ...message.data, result },
            message.correlation_id,
            message.operation_id,
          ).data,
        ).toEqual({ ...message.data, result });
    }
  });
  it.each([
    { schema_version: 3 },
    { producer: 'pricing-svc' },
    { operation_id: null },
    { causation_id: null },
    { kind: 'event' },
    {
      data: {
        product_id: 'p',
        sku: '000',
        status: 'READY',
        completed_at: 'bad-time',
      },
    },
  ])('rejects invalid result envelope or payload %j', (patch) => {
    expect(() => parseCatalogMessage({ ...result(), ...patch })).toThrow(
      InvalidCatalogMessage,
    );
  });
  it('requires association coordinates and distinguishes captured business version from the resulting version', () => {
    const message = {
      ...result(),
      producer: 'taxonomy-svc',
      kind: 'command',
      name: 'taxonomy.master.deactivation.check.requested',
      data: {
        entity_type: 'PRODUCT_TYPE_CHARACTERISTIC',
        entity_id: 'opaque-association',
        version: 7,
        tipo_producto_id: 'type',
        caracteristica_id: 'characteristic',
      },
    };
    for (const patch of [
      { tipo_producto_id: undefined },
      { caracteristica_id: undefined },
      { tipo_producto_id: '' },
      { caracteristica_id: 123 },
    ])
      expect(() =>
        parseCatalogMessage({
          ...message,
          data: { ...message.data, ...patch },
        }),
      ).toThrow(InvalidCatalogMessage);
    const final = {
      ...message,
      kind: 'event',
      name: 'taxonomy.master.deactivated',
    };
    for (const schema_version_resultante of [undefined, null, 6, 7, 1.5])
      expect(() =>
        parseCatalogMessage({
          ...final,
          data: { ...final.data, schema_version_resultante },
        }),
      ).toThrow(InvalidCatalogMessage);
    expect(
      parseCatalogMessage({
        ...final,
        data: { ...final.data, schema_version_resultante: 9 },
      }).data.version,
    ).toBe(7);
    expect(
      envelope(
        'catalog.master.deactivation.checked',
        { ...message.data, result: 'IN_USE' },
        message.correlation_id,
        message.operation_id,
      ).data.result,
    ).toBe('IN_USE');
    expect(() =>
      envelope(
        'catalog.master.deactivation.checked',
        { ...message.data, result: 'HAS_ACTIVE_PRODUCTS' },
        message.correlation_id,
        message.operation_id,
      ),
    ).toThrow(InvalidCatalogMessage);
  });
  it.each([
    'HAS_ACTIVE_PRODUCTS',
    'in_use',
    '',
    null,
    undefined,
    1,
    ['CLEAR'],
    ['IN_USE'],
    {},
  ])('rejects an uncontracted master check result %j', (result) => {
    expect(() =>
      envelope(
        'catalog.master.deactivation.checked',
        { entity_type: 'CATEGORY', entity_id: 'opaque', version: 7, result },
        randomUUID(),
        randomUUID(),
      ),
    ).toThrow(InvalidCatalogMessage);
  });
  it('accepts business rejection as a typed result, without interpreting it as a technical error', () => {
    const message = result();
    message.name = 'inventory.sku.initialization.rejected';
    message.data.status = 'REJECTED';
    expect(parseCatalogMessage(message).data.status).toBe('REJECTED');
  });
  it('reconstructs the unique active attempt from persisted causal links regardless of row order', () => {
    const first = {
      message_id: randomUUID(),
      causation_id: null,
      published_at: new Date(0),
      occurred_at: new Date(0),
    };
    const second = {
      ...first,
      message_id: randomUUID(),
      causation_id: first.message_id,
      published_at: null,
    };
    expect(activeAttempt([second, first])).toBe(second);
    expect(manualRetryAllowed('PENDING', second, 1, 100)).toBe(false);
    expect(manualRetryAllowed('PENDING', first, 50, 100)).toBe(true);
    expect(manualRetryAllowed('COMPLETED', first, 1, 100)).toBe(false);
    expect(manualRetryAllowed('REJECTED', first, 1, 100)).toBe(false);
  });
  it('fails closed on branched, missing or cyclic attempt history', () => {
    const first = {
      message_id: 'a',
      causation_id: null,
      published_at: null,
      occurred_at: new Date(),
    };
    const child = { ...first, message_id: 'b', causation_id: 'a' };
    expect(() =>
      activeAttempt([first, child, { ...child, message_id: 'c' }]),
    ).toThrow();
    expect(() =>
      activeAttempt([first, { ...child, causation_id: 'missing' }]),
    ).toThrow();
    expect(() =>
      activeAttempt([{ ...first, causation_id: 'b' }, child]),
    ).toThrow();
  });
  it('does not invent an operational timeout or a reactivation event', () => {
    expect(preparationTimeout({})).toBeUndefined();
    expect(() =>
      preparationTimeout({ CATALOG_PREPARATION_TIMEOUT_MS: '-1' }),
    ).toThrow();
    expect(() =>
      envelope('catalog.product.reactivated', {}, randomUUID()),
    ).toThrow();
  });
  it('uses the approved five minute threshold from confirmed publication only', () => {
    const timeout = preparationTimeout({
      CATALOG_PREPARATION_TIMEOUT_MS: '300000',
    });
    expect(timeout).toBe(300000);
    const attempt = {
      message_id: randomUUID(),
      causation_id: null,
      published_at: new Date(1000),
      occurred_at: new Date(0),
    };
    expect(manualRetryAllowed('PENDING', attempt, timeout, 300999)).toBe(false);
    expect(manualRetryAllowed('PENDING', attempt, timeout, 301000)).toBe(true);
    expect(
      manualRetryAllowed(
        'PENDING',
        { ...attempt, published_at: null },
        timeout,
        999999,
      ),
    ).toBe(false);
    expect(manualRetryAllowed('PENDING', attempt, undefined, 999999)).toBe(
      false,
    );
    for (const state of ['REJECTED', 'COMPLETED'])
      expect(manualRetryAllowed(state, attempt, timeout, 999999)).toBe(false);
  });
});
