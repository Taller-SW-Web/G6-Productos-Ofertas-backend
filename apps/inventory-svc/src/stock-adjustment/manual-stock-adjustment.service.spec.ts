import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbsoluteStockAdjustmentService } from '../bulk/absolute-stock-adjustment.service.js';
import { ProblemDetailsException } from '../errors/inventory.errors.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { ManualStockAdjustmentCatalogService } from './manual-stock-adjustment-catalog.service.js';
import { ManualStockAdjustmentController } from './manual-stock-adjustment.controller.js';
import { ManualStockAdjustmentService } from './manual-stock-adjustment.service.js';

const OP_ID = 'a2c80b21-6ff7-4b42-ae65-284bb1294e91';
const PRODUCT_ID = '11111111-1111-4111-8111-111111111111';
const LOCATION_ID = '22222222-2222-4222-8222-222222222222';
const CORRELATION_ID = '33333333-3333-4333-8333-333333333333';
const ACTOR_ID = '44444444-4444-4444-8444-444444444444';
const OTHER_ACTOR_ID = '55555555-5555-4555-8555-555555555555';
const AUTH_HEADER = 'Bearer user-jwt-token';

function makeHarness(options?: {
  locationFound?: boolean;
  balance?: {
    sku_id: string;
    location_id: string;
    on_hand: number;
    reserved: number;
    blocked: number;
    available: number;
    stock_version: number;
  } | null;
  hasKardexHistory?: boolean;
  priorOperation?: Record<string, unknown> | null;
}) {
  const locationFound = options?.locationFound ?? true;
  const hasKardexHistory = options?.hasKardexHistory ?? true;
  const balance =
    options && 'balance' in options
      ? options.balance
      : {
          sku_id: 'ADI-ARS-LOCAL-ROJ-M',
          location_id: LOCATION_ID,
          on_hand: 15,
          reserved: 3,
          blocked: 2,
          available: 10,
          stock_version: 4,
        };

  const client = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('inventory.locations')) {
        return { rows: locationFound ? [{ id: LOCATION_ID }] : [] };
      }
      if (sql.includes('inventory.kardex')) {
        return { rows: [{ has_history: hasKardexHistory }] };
      }
      return { rows: [] };
    }),
  };

  const database = {
    transaction: vi.fn(async (fn: (c: typeof client) => Promise<unknown>) =>
      fn(client),
    ),
  };

  const idempotency = new IdempotencyService();
  const kardex = { recordMovement: vi.fn(async () => undefined) };
  const outbox = { stockChanged: vi.fn(async () => undefined) };
  const operations = {
    lockIdempotencyKey: vi.fn(async () => undefined),
    findByOperationIdOrIdempotencyKey: vi.fn(
      async () => options?.priorOperation ?? null,
    ),
    create: vi.fn(async () => undefined),
  };
  const stock = {
    findBySkuAndLocationForUpdate: vi.fn(async () => balance),
    updateStock: vi.fn(async () => 1),
    initializeZero: vi.fn(async () => true),
  };

  const catalog = new ManualStockAdjustmentCatalogService();
  const absolute = new AbsoluteStockAdjustmentService(
    database as never,
    idempotency,
    kardex as never,
    outbox as never,
    operations as never,
    stock as never,
  );
  const service = new ManualStockAdjustmentService(
    database as never,
    catalog,
    absolute,
    idempotency,
    outbox as never,
    operations as never,
    stock as never,
  );

  return {
    service,
    catalog,
    database,
    client,
    idempotency,
    kardex,
    outbox,
    operations,
    stock,
  };
}

function mockJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('ManualStockAdjustmentService', () => {
  const originalCatalogOrigin = process.env.INVENTORY_CATALOG_ORIGIN;

  beforeEach(() => {
    process.env.INVENTORY_CATALOG_ORIGIN = 'https://catalog.internal.test';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalCatalogOrigin === undefined) {
      delete process.env.INVENTORY_CATALOG_ORIGIN;
    } else {
      process.env.INVENTORY_CATALOG_ORIGIN = originalCatalogOrigin;
    }
  });

  it('increases physical stock on an active simple product, records signed Kardex, durable operation, and stockChanged outbox', async () => {
    const h = makeHarness();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'ADI-ARS-LOCAL-ROJ-M',
        tieneVariantes: false,
        estado: 'ACTIVO',
      }),
    );

    const result = await h.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'ADI-ARS-LOCAL-ROJ-M',
        expected_stock_version: 4,
        target_on_hand: 35,
        source_ref: 'Reposición de mercadería',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
      CORRELATION_ID,
    );

    expect(result).toMatchObject({
      operation_id: OP_ID,
      sku: 'ADI-ARS-LOCAL-ROJ-M',
      location_id: LOCATION_ID,
      source_ref: 'Reposición de mercadería',
      on_hand: 35,
      reserved: 3,
      blocked: 2,
      available: 30,
      stock_version: 5,
    });
    expect(result.movement_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(h.stock.initializeZero).not.toHaveBeenCalled();
    expect(h.stock.updateStock).toHaveBeenCalledWith(
      h.client,
      'ADI-ARS-LOCAL-ROJ-M',
      LOCATION_ID,
      { on_hand: 35, stock_version: 5 },
    );
    expect(h.kardex.recordMovement).toHaveBeenCalledWith(
      h.client,
      expect.objectContaining({
        id: result.movement_id,
        sku_id: 'ADI-ARS-LOCAL-ROJ-M',
        location_id: LOCATION_ID,
        operation_type: 'AJUSTE_ABSOLUTO',
        operation_id: OP_ID,
        quantity: 20,
        on_hand_before: 15,
        on_hand_after: 35,
        reserved_before: 3,
        reserved_after: 3,
        blocked_before: 2,
        blocked_after: 2,
        stock_version: 5,
        correlation_id: CORRELATION_ID,
      }),
    );
    expect(h.operations.create).toHaveBeenCalledWith(
      h.client,
      expect.objectContaining({
        operation_type: 'AJUSTE_ABSOLUTO',
        intention: 'manual.absolute-stock-adjustment',
        status: 'APLICADO',
        operation_id: OP_ID,
        idempotency_key: OP_ID,
        client_id: ACTOR_ID,
        correlation_id: CORRELATION_ID,
      }),
    );
    expect(h.outbox.stockChanged).toHaveBeenCalledTimes(1);
    expect(h.outbox.stockChanged).toHaveBeenCalledWith(
      h.client,
      expect.objectContaining({
        sku: 'ADI-ARS-LOCAL-ROJ-M',
        location_id: LOCATION_ID,
        on_hand: 35,
        reserved: 3,
        blocked: 2,
        stock_version: 5,
        operationId: OP_ID,
        correlationId: CORRELATION_ID,
      }),
    );
  });

  it('allows decreasing stock down to committed units and setting zero when uncommitted', async () => {
    const hDecrease = makeHarness();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'ADI-ARS-LOCAL-ROJ-M',
        tieneVariantes: false,
        estado: 'ACTIVO',
      }),
    );

    const decreased = await hDecrease.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'ADI-ARS-LOCAL-ROJ-M',
        expected_stock_version: 4,
        target_on_hand: 5,
        source_ref: 'Ajuste inventario físico',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
    );
    expect(decreased.on_hand).toBe(5);
    expect(decreased.available).toBe(0);
    expect(hDecrease.kardex.recordMovement).toHaveBeenCalledWith(
      hDecrease.client,
      expect.objectContaining({ quantity: -10 }),
    );

    const hZero = makeHarness({
      balance: {
        sku_id: 'ADI-ARS-LOCAL-ROJ-M',
        location_id: LOCATION_ID,
        on_hand: 8,
        reserved: 0,
        blocked: 0,
        available: 8,
        stock_version: 2,
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'ADI-ARS-LOCAL-ROJ-M',
        tieneVariantes: false,
        estado: 'ACTIVO',
      }),
    );

    const zeroed = await hZero.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'ADI-ARS-LOCAL-ROJ-M',
        expected_stock_version: 2,
        target_on_hand: 0,
        source_ref: 'Retiro total',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
    );
    expect(zeroed.on_hand).toBe(0);
    expect(zeroed.available).toBe(0);
    expect(zeroed.stock_version).toBe(3);
  });

  it('paginates variants from Catalog and allows eligible ACTIVA or BORRADOR variant even when existing balance is zero', async () => {
    const h = makeHarness({
      balance: {
        sku_id: 'VAR-PAGE-2',
        location_id: LOCATION_ID,
        on_hand: 0,
        reserved: 0,
        blocked: 0,
        available: 0,
        stock_version: 0,
      },
      hasKardexHistory: false,
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        mockJsonResponse(200, {
          productId: PRODUCT_ID,
          skuBase: 'PADRE-SKU',
          tieneVariantes: true,
          estado: 'BORRADOR',
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(200, {
          items: [{ sku: 'VAR-PAGE-1', status: 'ACTIVA' }],
          meta: { pagina: 1, tamanio: 100, total: 2, totalPaginas: 2 },
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(200, {
          items: [{ sku: 'VAR-PAGE-2', status: 'BORRADOR' }],
          meta: { pagina: 2, tamanio: 100, total: 2, totalPaginas: 2 },
        }),
      );

    const result = await h.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'VAR-PAGE-2',
        expected_stock_version: 0,
        target_on_hand: 12,
        source_ref: 'Carga inicial variante',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.on_hand).toBe(12);
    expect(result.stock_version).toBe(1);
  });

  it('rejects simple BORRADOR product without initial Kardex entry, but allows simple BORRADOR with prior history at zero', async () => {
    const hNoHistory = makeHarness({
      balance: {
        sku_id: 'SIMPLE-BORRADOR',
        location_id: LOCATION_ID,
        on_hand: 0,
        reserved: 0,
        blocked: 0,
        available: 0,
        stock_version: 0,
      },
      hasKardexHistory: false,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'SIMPLE-BORRADOR',
        tieneVariantes: false,
        estado: 'BORRADOR',
      }),
    );

    await expect(
      hNoHistory.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'SIMPLE-BORRADOR',
          expected_stock_version: 0,
          target_on_hand: 10,
          source_ref: 'Intento sin stock inicial',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'SKU_NO_ELEGIBLE_AJUSTE' },
    });

    const hWithHistory = makeHarness({
      balance: {
        sku_id: 'SIMPLE-BORRADOR',
        location_id: LOCATION_ID,
        on_hand: 0,
        reserved: 0,
        blocked: 0,
        available: 0,
        stock_version: 2,
      },
      hasKardexHistory: true,
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'SIMPLE-BORRADOR',
        tieneVariantes: false,
        estado: 'BORRADOR',
      }),
    );

    const adjusted = await hWithHistory.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'SIMPLE-BORRADOR',
        expected_stock_version: 2,
        target_on_hand: 9,
        source_ref: 'Reposición posterior',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
    );
    expect(adjusted.on_hand).toBe(9);
    expect(adjusted.stock_version).toBe(3);
  });

  it('rejects parent SKU with variants, inactive product, and inactive variant with 422 SKU_NO_ELEGIBLE_AJUSTE', async () => {
    const h = makeHarness();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'PADRE-SKU',
        tieneVariantes: true,
        estado: 'ACTIVO',
      }),
    );
    await expect(
      h.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'PADRE-SKU',
          expected_stock_version: 4,
          target_on_hand: 20,
          source_ref: 'Ajuste padre',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'SKU_NO_ELEGIBLE_AJUSTE' },
    });

    fetchSpy.mockResolvedValueOnce(
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'ADI-ARS-LOCAL-ROJ-M',
        tieneVariantes: false,
        estado: 'INACTIVO',
      }),
    );
    await expect(
      h.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 20,
          source_ref: 'Producto inactivo',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'SKU_NO_ELEGIBLE_AJUSTE' },
    });

    fetchSpy
      .mockResolvedValueOnce(
        mockJsonResponse(200, {
          productId: PRODUCT_ID,
          skuBase: 'PADRE-SKU',
          tieneVariantes: true,
          estado: 'ACTIVO',
        }),
      )
      .mockResolvedValueOnce(
        mockJsonResponse(200, {
          items: [{ sku: 'VAR-INACTIVA', status: 'INACTIVA' }],
          meta: { pagina: 1, tamanio: 100, total: 1, totalPaginas: 1 },
        }),
      );
    await expect(
      h.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'VAR-INACTIVA',
          expected_stock_version: 4,
          target_on_hand: 20,
          source_ref: 'Variante inactiva',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'SKU_NO_ELEGIBLE_AJUSTE' },
    });
  });

  it('rejects stale version (409), committed units violation (422), no-op (422), missing balance (404), and inactive location (422)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const activeProduct = () =>
      mockJsonResponse(200, {
        productId: PRODUCT_ID,
        skuBase: 'ADI-ARS-LOCAL-ROJ-M',
        tieneVariantes: false,
        estado: 'ACTIVO',
      });

    const hStale = makeHarness();
    fetchSpy.mockResolvedValueOnce(activeProduct());
    await expect(
      hStale.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 3,
          target_on_hand: 25,
          source_ref: 'Stale',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'VERSION_STALE' },
    });

    const hCommitted = makeHarness();
    fetchSpy.mockResolvedValueOnce(activeProduct());
    await expect(
      hCommitted.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 4,
          source_ref: 'Menor a compromisos',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'TARGET_BELOW_COMMITTED_UNITS' },
    });

    const hNoOp = makeHarness();
    fetchSpy.mockResolvedValueOnce(activeProduct());
    await expect(
      hNoOp.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 15,
          source_ref: 'Sin cambios',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'AJUSTE_SIN_CAMBIOS' },
    });
    expect(hNoOp.kardex.recordMovement).not.toHaveBeenCalled();
    expect(hNoOp.outbox.stockChanged).not.toHaveBeenCalled();

    const hMissingBalance = makeHarness({ balance: null });
    fetchSpy.mockResolvedValueOnce(activeProduct());
    await expect(
      hMissingBalance.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 0,
          target_on_hand: 10,
          source_ref: 'Sin saldo',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 404, code: 'SKU_NO_ENCONTRADO' },
    });

    const hNoLocation = makeHarness({ locationFound: false });
    fetchSpy.mockResolvedValueOnce(activeProduct());
    await expect(
      hNoLocation.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 20,
          source_ref: 'Sin ubicacion',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 422, code: 'UBICACION_NO_ENCONTRADA' },
    });
  });

  it('replays durable result for same actor and payload without calling Catalog, and rejects conflicts with 409 IDEMPOTENCY_CONFLICT', async () => {
    const idempotency = new IdempotencyService();
    const fingerprint = idempotency.computeFingerprint({
      intention: 'manual.absolute-stock-adjustment',
      product_id: PRODUCT_ID,
      sku: 'ADI-ARS-LOCAL-ROJ-M',
      expected_stock_version: 4,
      target_on_hand: 35,
      source_ref: 'Reposición de mercadería',
    });
    const durableResult = {
      operation_id: OP_ID,
      movement_id: '66666666-6666-4666-8666-666666666666',
      sku: 'ADI-ARS-LOCAL-ROJ-M',
      location_id: LOCATION_ID,
      source_ref: 'Reposición de mercadería',
      on_hand: 35,
      reserved: 3,
      blocked: 2,
      available: 30,
      stock_version: 5,
    };

    const hReplay = makeHarness({
      priorOperation: {
        operation_id: OP_ID,
        idempotency_key: OP_ID,
        intention: 'manual.absolute-stock-adjustment',
        client_id: ACTOR_ID,
        status: 'APLICADO',
        request_fingerprint: fingerprint,
        result_payload: durableResult,
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const replayed = await hReplay.service.adjust(
      {
        operation_id: OP_ID,
        product_id: PRODUCT_ID,
        sku: 'ADI-ARS-LOCAL-ROJ-M',
        expected_stock_version: 4,
        target_on_hand: 35,
        source_ref: 'Reposición de mercadería',
      },
      OP_ID,
      ACTOR_ID,
      AUTH_HEADER,
    );
    expect(replayed).toEqual(durableResult);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(
      hReplay.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 35,
          source_ref: 'Reposición de mercadería',
        },
        OP_ID,
        OTHER_ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'IDEMPOTENCY_CONFLICT' },
    });

    await expect(
      hReplay.service.adjust(
        {
          operation_id: OP_ID,
          product_id: PRODUCT_ID,
          sku: 'ADI-ARS-LOCAL-ROJ-M',
          expected_stock_version: 4,
          target_on_hand: 40,
          source_ref: 'Reposición de mercadería',
        },
        OP_ID,
        ACTOR_ID,
        AUTH_HEADER,
      ),
    ).rejects.toMatchObject({
      problem: { status: 409, code: 'IDEMPOTENCY_CONFLICT' },
    });
  });

  it('rejects malformed payloads, extra fields, overflow, decimals, negatives, and missing identity', async () => {
    const h = makeHarness();
    const base = {
      operation_id: OP_ID,
      product_id: PRODUCT_ID,
      sku: 'ADI-ARS-LOCAL-ROJ-M',
      expected_stock_version: 4,
      target_on_hand: 20,
      source_ref: 'Motivo válido',
    };

    const invalidCases: Array<[Record<string, unknown>, string | undefined]> = [
      [{ ...base, target_on_hand: -1 }, OP_ID],
      [{ ...base, target_on_hand: 10.5 }, OP_ID],
      [{ ...base, target_on_hand: 2_147_483_648 }, OP_ID],
      [{ ...base, expected_stock_version: -1 }, OP_ID],
      [{ ...base, source_ref: '   ' }, OP_ID],
      [{ ...base, sku: ' ADI-ARS-LOCAL-ROJ-M ' }, OP_ID],
      [{ ...base, location_id: LOCATION_ID }, OP_ID],
      [base, '77777777-7777-4777-8777-777777777777'],
      [base, undefined],
    ];

    for (const [payload, key] of invalidCases) {
      await expect(
        h.service.adjust(payload, key, ACTOR_ID, AUTH_HEADER),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
    }

    const controller = new ManualStockAdjustmentController(h.service);
    expect(() =>
      controller.adjust(base, OP_ID, CORRELATION_ID, { headers: {} }),
    ).toThrow(ProblemDetailsException);
  });
});
