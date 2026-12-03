import { Inject, Injectable } from '@nestjs/common';
import {
  and,
  asc,
  count,
  eq,
  isNull,
  or,
  lte,
  gt,
  inArray,
  sql,
} from 'drizzle-orm';
import type { PriceDefinition } from '../domain/price.js';
import {
  PricingDatabase,
  type PricingTransaction,
} from './pricing.database.js';

export async function lockGlobalProduct(
  tx: PricingTransaction,
  productId: string,
) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pricing-global-product:' + productId}, 0))`,
  );
}
import {
  prices,
  priceValidities,
  scheduledPrices,
  bulkPriceJobs,
  bulkPriceRows,
} from './pricing.schema.js';
import { rethrowPersistenceError } from './persistence.error.js';

export type PriceLookupTarget =
  { productId: string; sku?: never } | { sku: string; productId?: never };

function definitionWhere(target: PriceLookupTarget, channelId: string | null) {
  return and(
    target.productId !== undefined
      ? eq(prices.productId, target.productId)
      : eq(prices.sku, target.sku),
    channelId === null
      ? isNull(prices.channelId)
      : eq(prices.channelId, channelId),
  );
}

// rows es opcional en EstadoImportacionPrecio; nunca devolver detalle truncado.
export const MAX_INLINE_IMPORT_ROWS = 1000;

@Injectable()
export class PricingRepository {
  constructor(
    @Inject(PricingDatabase) private readonly database: PricingDatabase,
  ) {}

  readCandidates(
    productId: string,
    sku: string,
    channelId: string | null,
    at: Date,
  ) {
    return this.transaction(
      async (tx) => {
        const rows = await tx
          .select()
          .from(prices)
          .where(
            and(
              or(eq(prices.productId, productId), eq(prices.sku, sku)),
              channelId === null
                ? isNull(prices.channelId)
                : or(eq(prices.channelId, channelId), isNull(prices.channelId)),
            ),
          );
        if (!rows.length) return [];
        const snapshots = await tx
          .select()
          .from(priceValidities)
          .where(
            and(
              inArray(
                priceValidities.priceId,
                rows.map((row) => row.id),
              ),
              eq(priceValidities.isCancelled, false),
              lte(priceValidities.validFrom, at),
              or(
                isNull(priceValidities.validUntil),
                gt(priceValidities.validUntil, at),
              ),
            ),
          );
        return rows.map((row) => ({
          target: (row.productId !== null
            ? { productId: row.productId, sku: null }
            : { productId: null, sku: row.sku! }) as PriceDefinition['target'],
          channelId: row.channelId,
          priceVersion: row.priceVersion,
          validities: snapshots.filter(
            (snapshot) => snapshot.priceId === row.id,
          ),
        }));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  /**
   * Lee candidatos del lote en una fotografía PostgreSQL. Catálogo conserva
   * autoridad sobre la relación entre SKU vendible y producto; aquí se agrupan
   * únicamente las lecturas internas después de validar esos contextos.
   */
  readCandidatesBatch(
    contexts: readonly { productId: string; sku: string }[],
    channelId: string | null,
    at: Date,
  ) {
    if (!contexts.length) return Promise.resolve([]);
    const productIds = [
      ...new Set(contexts.map((context) => context.productId)),
    ];
    const skus = [...new Set(contexts.map((context) => context.sku))];
    return this.transaction(
      async (tx) => {
        const rows = await tx
          .select()
          .from(prices)
          .where(
            and(
              or(
                inArray(prices.productId, productIds),
                inArray(prices.sku, skus),
              ),
              channelId === null
                ? isNull(prices.channelId)
                : or(eq(prices.channelId, channelId), isNull(prices.channelId)),
            ),
          );
        if (!rows.length)
          return contexts.map((context) => ({
            sku: context.sku,
            definitions: [],
          }));
        const snapshots = await tx
          .select()
          .from(priceValidities)
          .where(
            and(
              inArray(
                priceValidities.priceId,
                rows.map((row) => row.id),
              ),
              eq(priceValidities.isCancelled, false),
              lte(priceValidities.validFrom, at),
              or(
                isNull(priceValidities.validUntil),
                gt(priceValidities.validUntil, at),
              ),
            ),
          );
        const validitiesByPrice = new Map<string, typeof snapshots>();
        for (const snapshot of snapshots) {
          const validities = validitiesByPrice.get(snapshot.priceId) ?? [];
          validities.push(snapshot);
          validitiesByPrice.set(snapshot.priceId, validities);
        }
        const definitions = rows.map((row) => ({
          target: (row.productId !== null
            ? { productId: row.productId, sku: null }
            : { productId: null, sku: row.sku! }) as PriceDefinition['target'],
          channelId: row.channelId,
          priceVersion: row.priceVersion,
          validities: validitiesByPrice.get(row.id) ?? [],
        }));
        const definitionsByProduct = new Map<
          string,
          (typeof definitions)[number][]
        >();
        const definitionsBySku = new Map<
          string,
          (typeof definitions)[number][]
        >();
        for (const definition of definitions) {
          const productId = definition.target.productId;
          if (productId !== null) {
            const productDefinitions =
              definitionsByProduct.get(productId) ?? [];
            productDefinitions.push(definition);
            definitionsByProduct.set(productId, productDefinitions);
          }
          const sku = definition.target.sku;
          if (sku !== null) {
            const skuDefinitions = definitionsBySku.get(sku) ?? [];
            skuDefinitions.push(definition);
            definitionsBySku.set(sku, skuDefinitions);
          }
        }
        return contexts.map((context) => ({
          sku: context.sku,
          definitions: [
            ...(definitionsBySku.get(context.sku) ?? []),
            ...(definitionsByProduct.get(context.productId) ?? []),
          ],
        }));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  // El caller construye snapshot + Outbox/Inbox en el mismo tx; no publicar aquí.
  async transaction<T>(
    operation: (tx: PricingTransaction) => Promise<T>,
    config?: { isolationLevel: 'repeatable read'; accessMode: 'read only' },
  ): Promise<T> {
    let callbackFailure: { error: unknown } | undefined;
    try {
      return await this.database.db.transaction(async (tx) => {
        try {
          await tx.execute(
            sql`SELECT set_config('idle_in_transaction_session_timeout', ${`${this.database.idleTransactionTimeoutMillis}ms`}, true)`,
          );
          return await operation(tx);
        } catch (error) {
          callbackFailure = { error };
          throw error;
        }
      }, config);
    } catch (error) {
      rethrowPersistenceError(
        error,
        callbackFailure?.error === error && callbackFailure !== undefined,
      );
    }
  }

  async findDefinition(target: PriceLookupTarget, channelId: string | null) {
    const [price] = await this.execute(() =>
      this.database.db
        .select()
        .from(prices)
        .where(definitionWhere(target, channelId)),
    );
    return price;
  }

  findValidities(priceId: string) {
    return this.execute(() =>
      this.database.db
        .select()
        .from(priceValidities)
        .where(eq(priceValidities.priceId, priceId))
        .orderBy(asc(priceValidities.validFrom)),
    );
  }

  // Una fotografía consistente para que el resolver no mezcle dos commits.
  readProduct(productId: string) {
    return this.readDefinition({ productId }, null);
  }

  readDefinition(target: PriceLookupTarget, channelId: string | null) {
    return this.transaction(
      async (tx) => {
        const [definition] = await tx
          .select()
          .from(prices)
          .where(definitionWhere(target, channelId));
        if (!definition) return undefined;
        const validities = await tx
          .select()
          .from(priceValidities)
          .where(eq(priceValidities.priceId, definition.id))
          .orderBy(asc(priceValidities.validFrom));
        return { definition, validities };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  readSkuDefinitions(skus: string[]) {
    return this.transaction(
      async (tx) => {
        const definitions = new Map<
          string,
          {
            definition: typeof prices.$inferSelect;
            validities: (typeof priceValidities.$inferSelect)[];
          }
        >();
        if (!skus.length) return definitions;
        const rows = await tx
          .select({ definition: prices, validity: priceValidities })
          .from(prices)
          .leftJoin(priceValidities, eq(prices.id, priceValidities.priceId))
          .where(inArray(prices.sku, skus));
        for (const { definition, validity } of rows) {
          const key = JSON.stringify([definition.sku, definition.channelId]);
          const current = definitions.get(key) ?? {
            definition,
            validities: [],
          };
          if (validity) current.validities.push(validity);
          definitions.set(key, current);
        }
        return definitions;
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  readSchedules(
    target: { productId: string } | { sku: string },
    pagina: number,
    tamanio: number,
  ) {
    return this.transaction(
      async (tx) => {
        const scope =
          'productId' in target
            ? and(
                eq(prices.productId, target.productId),
                isNull(prices.channelId),
              )
            : eq(prices.sku, target.sku);
        const [definition] = await tx
          .select({ id: prices.id })
          .from(prices)
          .where(scope)
          .limit(1);
        if (!definition) return undefined;
        const [total] = await tx
          .select({ value: count() })
          .from(scheduledPrices)
          .innerJoin(prices, eq(prices.id, scheduledPrices.priceId))
          .where(scope);
        const items = await tx
          .select({
            schedule: scheduledPrices,
            validity: priceValidities,
            definition: prices,
          })
          .from(scheduledPrices)
          .innerJoin(prices, eq(prices.id, scheduledPrices.priceId))
          .innerJoin(
            priceValidities,
            eq(priceValidities.id, scheduledPrices.validityId),
          )
          .where(scope)
          .orderBy(asc(priceValidities.validFrom), asc(scheduledPrices.id))
          .limit(tamanio)
          .offset((pagina - 1) * tamanio);
        return { total: total.value, items };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  readImport(batchId: string, actor: string) {
    return this.transaction(
      async (tx) => {
        const [job] = await tx
          .select({
            id: bulkPriceJobs.id,
            status: bulkPriceJobs.status,
            allowPartial: bulkPriceJobs.allowPartial,
            totalRows: bulkPriceJobs.totalRows,
            completedRows: bulkPriceJobs.completedRows,
            failedRows: bulkPriceJobs.failedRows,
          })
          .from(bulkPriceJobs)
          .where(
            and(
              eq(bulkPriceJobs.id, batchId),
              eq(bulkPriceJobs.usuarioId, actor),
            ),
          );
        if (!job) return undefined;
        const rows = await tx
          .select({
            rowId: bulkPriceRows.rowId,
            sku: bulkPriceRows.sku,
            status: bulkPriceRows.status,
            code: bulkPriceRows.code,
          })
          .from(bulkPriceRows)
          .where(eq(bulkPriceRows.batchId, batchId))
          // Old batches may also carry opaque row identifiers.
          .orderBy(
            sql`CASE WHEN ${bulkPriceRows.rowId} ~ '^[0-9]+$' THEN ${bulkPriceRows.rowId}::numeric END NULLS LAST`,
            asc(bulkPriceRows.rowId),
          )
          .limit(MAX_INLINE_IMPORT_ROWS + 1);
        return {
          job,
          rows: rows.length > MAX_INLINE_IMPORT_ROWS ? undefined : rows,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  readImportReport(batchId: string, actor: string) {
    return this.transaction(
      async (tx) => {
        const [job] = await tx
          .select({ id: bulkPriceJobs.id })
          .from(bulkPriceJobs)
          .where(
            and(
              eq(bulkPriceJobs.id, batchId),
              eq(bulkPriceJobs.usuarioId, actor),
            ),
          );
        if (!job) return undefined;
        return (
          tx
            .select({
              rowId: bulkPriceRows.rowId,
              sku: bulkPriceRows.sku,
              status: bulkPriceRows.status,
              code: bulkPriceRows.code,
            })
            .from(bulkPriceRows)
            .where(eq(bulkPriceRows.batchId, batchId))
            // Old batches may also carry opaque row identifiers.
            .orderBy(
              sql`CASE WHEN ${bulkPriceRows.rowId} ~ '^[0-9]+$' THEN ${bulkPriceRows.rowId}::numeric END NULLS LAST`,
              asc(bulkPriceRows.rowId),
            )
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }

  private async execute<T>(operation: () => PromiseLike<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      rethrowPersistenceError(error);
    }
  }
}
