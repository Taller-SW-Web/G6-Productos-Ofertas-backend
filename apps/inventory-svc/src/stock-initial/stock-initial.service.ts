import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IDatabaseClient } from '../database/database.interface.js';
import { DatabaseService } from '../database/database.service.js';
import { ProblemDetailsException } from '../errors/inventory.errors.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { KardexService } from '../kardex/kardex.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import type { IOperationsRepository } from '../repositories/interfaces/operations.repository.interface.js';
import {
  OPERATIONS_REPOSITORY,
  STOCK_BALANCE_REPOSITORY,
} from '../repositories/interfaces/repository.tokens.js';
import type { IStockBalanceRepository } from '../repositories/interfaces/stock-balance.repository.interface.js';
import { StockInitialCatalogService } from './stock-initial-catalog.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION_CODE = 'ALM-LURIN';
const INTENTION = 'stock-inicial-manual';
const OPERATION_TYPE = 'ENTRADA_INICIAL_MANUAL';

interface StockInitialInput {
  operation_id: string;
  product_id: string;
  sku: string;
  quantity: number;
  source_ref: string;
}

export interface StockInitialResult {
  operation_id: string;
  movement_id: string;
  source_ref: string;
  sku: string;
  location_id: string;
  on_hand: number;
  reserved: number;
  blocked: number;
  available: number;
  stock_version: number;
}

function parseInput(
  body: unknown,
  key: string | undefined,
  correlationId?: string,
): StockInitialInput {
  const invalid = () =>
    ProblemDetailsException.validation(
      'Indica el SKU, producto, cantidad entera positiva y referencia. Idempotency-Key debe coincidir con operation_id.',
      correlationId,
    );
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const { operation_id, product_id, sku, quantity, source_ref, ...extra } =
    body as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof operation_id !== 'string' ||
    !UUID.test(operation_id) ||
    operation_id !== key ||
    typeof product_id !== 'string' ||
    !UUID.test(product_id) ||
    typeof sku !== 'string' ||
    !sku.trim() ||
    sku !== sku.trim() ||
    sku.length > 128 ||
    sku.includes('\0') ||
    typeof quantity !== 'number' ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > 2_147_483_647 ||
    typeof source_ref !== 'string' ||
    !source_ref.trim() ||
    source_ref.length > 200 ||
    source_ref.includes('\0') ||
    (correlationId !== undefined && !UUID.test(correlationId))
  )
    throw invalid();
  return {
    operation_id: operation_id.toLowerCase(),
    product_id: product_id.toLowerCase(),
    sku,
    quantity,
    source_ref: source_ref.trim(),
  };
}

@Injectable()
export class StockInitialService {
  constructor(
    private readonly database: DatabaseService,
    private readonly catalog: StockInitialCatalogService,
    private readonly idempotency: IdempotencyService,
    private readonly kardex: KardexService,
    private readonly outbox: OutboxService,
    @Inject(OPERATIONS_REPOSITORY)
    private readonly operations: IOperationsRepository,
    @Inject(STOCK_BALANCE_REPOSITORY)
    private readonly stock: IStockBalanceRepository,
  ) {}

  async register(
    body: unknown,
    key: string | undefined,
    actor: string,
    authorization: string,
    correlationId?: string,
  ): Promise<StockInitialResult> {
    const input = parseInput(body, key, correlationId);
    const operationId = input.operation_id;
    const correlation = correlationId ?? operationId;
    const fingerprint = this.idempotency.computeFingerprint(input);

    const readReplay = async (client?: IDatabaseClient) => {
      const previous = await this.operations.findByOperationIdOrIdempotencyKey(
        operationId,
        operationId,
        client,
      );
      if (previous) {
        if (
          previous.intention !== INTENTION ||
          previous.operation_id !== operationId ||
          previous.idempotency_key !== operationId ||
          previous.client_id !== actor ||
          previous.status !== 'APLICADO' ||
          !this.idempotency.isMatchingFingerprint(
            previous.request_fingerprint,
            fingerprint,
          )
        ) {
          throw ProblemDetailsException.idempotencyConflict(
            undefined,
            correlation,
          );
        }
        const result = previous.result_payload as StockInitialResult | null;
        if (
          !result ||
          result.operation_id !== operationId ||
          result.sku !== input.sku ||
          result.source_ref !== input.source_ref ||
          !UUID.test(result.movement_id)
        ) {
          throw new Error('Resultado durable de stock inicial inconsistente');
        }
        return result;
      }
      return null;
    };

    const replay = await readReplay();
    if (replay) return replay;

    const eligibility = await this.catalog
      .assertPreparedDraft(
        input.product_id,
        input.sku,
        authorization,
        correlation,
      )
      .then(
        () => ({ valid: true as const }),
        (error: unknown) => ({ valid: false as const, error }),
      );

    return this.database.transaction(async (client) => {
      await this.operations.lockIdempotencyKey(client, operationId);
      // Another request may have committed while Catalog was responding.
      const committed = await readReplay(client);
      if (committed) return committed;
      if (!eligibility.valid) throw eligibility.error;

      const {
        rows: [location],
      } = await client.query<{ id: string }>(
        'SELECT id FROM inventory.locations WHERE code = $1 AND active = true',
        [LOCATION_CODE],
      );
      if (!location) {
        throw ProblemDetailsException.ubicacionNoEncontrada(
          'ALM-LURIN debe estar activa.',
          correlation,
        );
      }

      // The unique key handles concurrent inserts when no balance exists yet.
      await this.stock.initializeZero(client, input.sku, location.id);
      const balance = await this.stock.findBySkuAndLocationForUpdate(
        client,
        input.sku,
        location.id,
      );
      if (!balance) throw new Error('No se encontró el saldo bloqueado');
      const {
        rows: [history],
      } = await client.query<{ has_history: boolean }>(
        'SELECT EXISTS (SELECT 1 FROM inventory.kardex WHERE sku_id = $1 AND location_id = $2) AS has_history',
        [input.sku, location.id],
      );
      if (
        balance.stock_version !== 0 ||
        balance.on_hand !== 0 ||
        balance.reserved !== 0 ||
        balance.blocked !== 0 ||
        history?.has_history !== false
      ) {
        throw new ProblemDetailsException({
          type: '/errores/stock-inicial-ya-registrado',
          title: 'El saldo ya registra existencias o movimientos',
          status: 409,
          code: 'STOCK_INICIAL_YA_REGISTRADO',
          correlationId: correlation,
        });
      }

      const updated = await this.stock.updateStock(
        client,
        input.sku,
        location.id,
        {
          on_hand: input.quantity,
          stock_version: 1,
        },
      );
      if (updated !== 1) throw new Error('No se actualizó el saldo bloqueado');
      const result: StockInitialResult = {
        operation_id: operationId,
        movement_id: randomUUID(),
        source_ref: input.source_ref,
        sku: input.sku,
        location_id: location.id,
        on_hand: input.quantity,
        reserved: 0,
        blocked: 0,
        available: input.quantity,
        stock_version: 1,
      };
      await this.operations.create(client, {
        operation_type: OPERATION_TYPE,
        intention: INTENTION,
        status: 'APLICADO',
        operation_id: operationId,
        idempotency_key: operationId,
        client_id: actor,
        request_fingerprint: fingerprint,
        request_payload: JSON.stringify({ ...input, location_id: location.id }),
        result_payload: JSON.stringify(result),
        correlation_id: correlation,
      });
      await this.kardex.recordMovement(client, {
        id: result.movement_id,
        sku_id: input.sku,
        location_id: location.id,
        operation_type: OPERATION_TYPE,
        operation_id: operationId,
        quantity: input.quantity,
        on_hand_before: 0,
        on_hand_after: input.quantity,
        reserved_before: 0,
        reserved_after: 0,
        blocked_before: 0,
        blocked_after: 0,
        stock_version: 1,
        correlation_id: correlation,
      });
      await this.outbox.stockChanged(client, {
        ...result,
        operationId,
        correlationId: correlation,
      });
      return result;
    });
  }
}
