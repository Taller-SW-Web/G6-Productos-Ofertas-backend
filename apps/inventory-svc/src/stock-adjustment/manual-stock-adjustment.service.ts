import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AbsoluteStockAdjustmentService } from '../bulk/absolute-stock-adjustment.service.js';
import type { IDatabaseClient } from '../database/database.interface.js';
import { DatabaseService } from '../database/database.service.js';
import { ProblemDetailsException } from '../errors/inventory.errors.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import type { IOperationsRepository } from '../repositories/interfaces/operations.repository.interface.js';
import {
  OPERATIONS_REPOSITORY,
  STOCK_BALANCE_REPOSITORY,
} from '../repositories/interfaces/repository.tokens.js';
import type { IStockBalanceRepository } from '../repositories/interfaces/stock-balance.repository.interface.js';
import { ManualStockAdjustmentCatalogService } from './manual-stock-adjustment-catalog.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCATION_CODE = 'ALM-LURIN';
const INTENTION = 'manual.absolute-stock-adjustment';
const OPERATION_TYPE = 'AJUSTE_ABSOLUTO';

interface ManualStockAdjustmentInput {
  operation_id: string;
  product_id: string;
  sku: string;
  expected_stock_version: number;
  target_on_hand: number;
  source_ref: string;
}

export interface ManualStockAdjustmentResult {
  operation_id: string;
  movement_id: string;
  sku: string;
  location_id: string;
  source_ref: string;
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
): ManualStockAdjustmentInput {
  const invalid = () =>
    ProblemDetailsException.validation(
      'Indica producto, SKU, expected_stock_version, target_on_hand (0..2147483647) y source_ref. Idempotency-Key debe ser un UUID idéntico a operation_id.',
      correlationId,
    );
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const {
    operation_id,
    product_id,
    sku,
    expected_stock_version,
    target_on_hand,
    source_ref,
    ...extra
  } = body as Record<string, unknown>;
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
    typeof expected_stock_version !== 'number' ||
    !Number.isSafeInteger(expected_stock_version) ||
    expected_stock_version < 0 ||
    typeof target_on_hand !== 'number' ||
    !Number.isInteger(target_on_hand) ||
    target_on_hand < 0 ||
    target_on_hand > 2_147_483_647 ||
    typeof source_ref !== 'string' ||
    !source_ref.trim() ||
    source_ref.length > 200 ||
    source_ref.includes('\0') ||
    (correlationId !== undefined && !UUID.test(correlationId))
  ) {
    throw invalid();
  }
  return {
    operation_id: operation_id.toLowerCase(),
    product_id: product_id.toLowerCase(),
    sku,
    expected_stock_version,
    target_on_hand,
    source_ref: source_ref.trim(),
  };
}

@Injectable()
export class ManualStockAdjustmentService {
  constructor(
    private readonly database: DatabaseService,
    private readonly catalog: ManualStockAdjustmentCatalogService,
    private readonly adjustment: AbsoluteStockAdjustmentService,
    private readonly idempotency: IdempotencyService,
    private readonly outbox: OutboxService,
    @Inject(OPERATIONS_REPOSITORY)
    private readonly operations: IOperationsRepository,
    @Inject(STOCK_BALANCE_REPOSITORY)
    private readonly stock: IStockBalanceRepository,
  ) {}

  async adjust(
    body: unknown,
    idempotencyKey: string | undefined,
    actor: string,
    authorization: string,
    correlationId?: string,
  ): Promise<ManualStockAdjustmentResult> {
    const input = parseInput(body, idempotencyKey, correlationId);
    const operationId = input.operation_id;
    const correlation = correlationId?.toLowerCase() ?? operationId;
    const fingerprint = this.idempotency.computeFingerprint({
      intention: INTENTION,
      product_id: input.product_id,
      sku: input.sku,
      expected_stock_version: input.expected_stock_version,
      target_on_hand: input.target_on_hand,
      source_ref: input.source_ref,
    });

    const readReplay = async (
      client?: IDatabaseClient,
    ): Promise<ManualStockAdjustmentResult | null> => {
      const previous = await this.operations.findByOperationIdOrIdempotencyKey(
        operationId,
        operationId,
        client,
      );
      if (!previous) return null;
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
      const raw =
        typeof previous.result_payload === 'string'
          ? (JSON.parse(previous.result_payload) as unknown)
          : previous.result_payload;
      const result = raw as ManualStockAdjustmentResult | null;
      if (
        !result ||
        typeof result !== 'object' ||
        result.operation_id !== operationId ||
        result.sku !== input.sku ||
        result.source_ref !== input.source_ref ||
        !UUID.test(result.movement_id) ||
        !UUID.test(result.location_id)
      ) {
        throw new Error('Resultado durable de ajuste manual inconsistente');
      }
      return result;
    };

    const replay = await readReplay();
    if (replay) return replay;

    const eligibilityOutcome = await this.catalog
      .assertEligible(input.product_id, input.sku, authorization, correlation)
      .then(
        (eligibility) => ({ valid: true as const, eligibility }),
        (error: unknown) => ({ valid: false as const, error }),
      );

    return this.database.transaction(async (client) => {
      await this.operations.lockIdempotencyKey(client, operationId);
      const committed = await readReplay(client);
      if (committed) return committed;
      if (!eligibilityOutcome.valid) throw eligibilityOutcome.error;

      const {
        rows: [location],
      } = await client.query<{ id: string }>(
        'SELECT id FROM inventory.locations WHERE code = $1 AND active = true FOR SHARE',
        [LOCATION_CODE],
      );
      if (!location) {
        throw ProblemDetailsException.ubicacionNoEncontrada(
          'ALM-LURIN debe existir y estar activa.',
          correlation,
        );
      }

      const balance = await this.stock.findBySkuAndLocationForUpdate(
        client,
        input.sku,
        location.id,
      );
      if (!balance) {
        throw ProblemDetailsException.skuNoEncontrado404(
          'No existe saldo previo para el SKU en ALM-LURIN.',
          correlation,
        );
      }

      if (balance.stock_version !== input.expected_stock_version) {
        throw new ProblemDetailsException({
          type: '/errores/version-stale',
          title: 'El saldo cambió desde la última lectura',
          status: 409,
          code: 'VERSION_STALE',
          detail:
            'Recarga el saldo actual y vuelve a confirmar el ajuste con una nueva clave.',
          correlationId: correlation,
        });
      }

      if (
        eligibilityOutcome.eligibility.kind === 'SIMPLE' &&
        eligibilityOutcome.eligibility.productEstado === 'BORRADOR' &&
        balance.stock_version === 0 &&
        balance.on_hand === 0
      ) {
        const {
          rows: [history],
        } = await client.query<{ has_history: boolean }>(
          'SELECT EXISTS (SELECT 1 FROM inventory.kardex WHERE sku_id = $1 AND location_id = $2) AS has_history',
          [input.sku, location.id],
        );
        if (history?.has_history !== true) {
          throw new ProblemDetailsException({
            type: '/errores/sku-no-elegible-ajuste',
            title:
              'El producto simple en borrador requiere registro de stock inicial',
            status: 422,
            code: 'SKU_NO_ELEGIBLE_AJUSTE',
            detail:
              'Usa el flujo de stock inicial antes de realizar ajustes manuales.',
            correlationId: correlation,
          });
        }
      }

      const committedUnits = balance.reserved + balance.blocked;
      if (input.target_on_hand < committedUnits) {
        throw new ProblemDetailsException({
          type: '/errores/target-below-committed-units',
          title: 'Stock físico inferior a unidades comprometidas',
          status: 422,
          code: 'TARGET_BELOW_COMMITTED_UNITS',
          detail: `El nuevo stock físico (${input.target_on_hand}) no puede ser menor que reservado + bloqueado (${committedUnits}).`,
          correlationId: correlation,
        });
      }

      if (input.target_on_hand === balance.on_hand) {
        throw new ProblemDetailsException({
          type: '/errores/ajuste-sin-cambios',
          title: 'El nuevo stock físico es igual al actual',
          status: 422,
          code: 'AJUSTE_SIN_CAMBIOS',
          detail: 'Indica una cantidad diferente al saldo físico vigente.',
          correlationId: correlation,
        });
      }

      const nextVersion = balance.stock_version + 1;
      const movementId = randomUUID();
      await this.adjustment.commitStockDeltaInTransaction(client, {
        sku: input.sku,
        location_id: location.id,
        balance,
        target_on_hand: input.target_on_hand,
        next_version: nextVersion,
        operation_id: operationId,
        movement_id: movementId,
        correlation_id: correlation,
      });

      const result: ManualStockAdjustmentResult = {
        operation_id: operationId,
        movement_id: movementId,
        sku: input.sku,
        location_id: location.id,
        source_ref: input.source_ref,
        on_hand: input.target_on_hand,
        reserved: balance.reserved,
        blocked: balance.blocked,
        available: input.target_on_hand - committedUnits,
        stock_version: nextVersion,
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

      await this.outbox.stockChanged(client, {
        sku: input.sku,
        location_id: location.id,
        on_hand: result.on_hand,
        reserved: result.reserved,
        blocked: result.blocked,
        stock_version: result.stock_version,
        operationId,
        correlationId: correlation,
      });

      return result;
    });
  }
}
