import {
  InternalHttpDependencyError,
  InternalHttpReader,
  type InternalHttpOptions,
  type InternalOperation,
} from './internal-http.js';
import {
  CommercialDependencyError,
  CommercialInputError,
  CommercialTimeoutError,
  type BasketRequest,
  type CommercialContext,
  type CommercialReadContext,
  type ResolvedLine,
} from '../../domain/commercial-context.js';
import { Decimal } from '../../domain/decimal.js';
import { validInstant } from '../../domain/date-time.js';
import { effectiveAt } from '../../domain/promotion-rules.js';
import type { RecommendationCandidate } from '../../domain/promotion-rules.js';
import { withDeadline } from '../resilience/deadline.js';
import { PromotionsDependencyTimeout } from '../resilience/deadline.js';

export type CommercialHttpOptions = InternalHttpOptions;

/** Real outbound client; configuration selects explicit upstreams and access mode. */
export class HttpCommercialContext implements CommercialContext {
  private readonly reader: InternalHttpReader;
  constructor(options: CommercialHttpOptions) {
    this.reader = new InternalHttpReader(options);
  }
  private read(
    operation: InternalOperation,
    path: string,
    signal: AbortSignal,
    missing = false,
    correlationId?: string,
    trace?: CommercialReadContext,
  ) {
    return this.reader.read(
      operation,
      path,
      signal,
      missing,
      correlationId,
      trace,
    );
  }
  private async bounded<T>(
    operation: string,
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    context?: CommercialReadContext,
  ): Promise<T> {
    const milliseconds = context?.deadlineMs ?? 2500;
    const remaining =
      context?.deadlineAt === undefined
        ? milliseconds
        : Math.floor(
            Math.min(milliseconds, context.deadlineAt - performance.now()),
          );
    try {
      signal?.throwIfAborted();
      if (remaining <= 0) {
        throw new PromotionsDependencyTimeout();
      }
      return await withDeadline(
        (timeout) =>
          work(signal ? AbortSignal.any([signal, timeout]) : timeout),
        remaining,
      );
    } catch (error) {
      if (
        error instanceof CommercialInputError ||
        (error instanceof PromotionsDependencyTimeout && context?.observe)
      )
        throw error;
      throw new CommercialDependencyError(
        operation,
        'Catálogo/Pricing/Inventario + integración G6/G7',
        'identidad propia autorizada y respuesta contractual completa y coherente; sin fallback ni reintento',
      );
    }
  }

  private async product(
    id: string,
    channel: string,
    signal: AbortSignal,
    correlationId?: string,
    trace?: CommercialReadContext,
  ) {
    const raw = await this.read(
      'obtenerProducto',
      '/productos/' +
        encodeURIComponent(id) +
        '?canal=' +
        encodeURIComponent(channel),
      signal,
      true,
      correlationId,
      trace,
    );
    if (raw === null) return null; // Not commercially visible, never an authoritative admin absence.
    const row = object(raw);
    if (text(row.product_id) !== id || typeof row.tiene_variantes !== 'boolean')
      throw new Error('PRODUCT_IDENTITY_MISMATCH');
    text(row.name);
    text(row.slug);
    text(row.tipo_producto_id);
    text(row.marca_id);
    const categoryId = text(row.categoria_id);
    const brand = object(row.marca);
    if (text(brand.marca_id) !== row.marca_id)
      throw new Error('BRAND_IDENTITY_MISMATCH');
    text(brand.name);
    const variants = array(row.variants).map((value) => {
      const variant = object(value);
      return { id: text(variant.variant_id), sku: text(variant.sku) };
    });
    if (
      new Set(variants.map((v) => v.sku)).size !== variants.length ||
      new Set(variants.map((v) => v.id)).size !== variants.length
    )
      throw new Error('AMBIGUOUS_SKU');
    const skus = row.tiene_variantes
      ? variants.map((v) => v.sku)
      : [text(row.sku_base)];
    if (!row.tiene_variantes && variants.length)
      throw new Error('AMBIGUOUS_SIMPLE_PRODUCT');
    return { categoryId, skus, hasVariants: row.tiene_variantes };
  }

  private parsePrice(
    raw: unknown,
    expectedSku: string,
    channel: string,
    at: string,
  ): {
    regular: string;
    offer: string | null;
    currency: string;
  } {
    const row = object(raw);
    const regular = finitePositive(row.precio_regular);
    const offer =
      row.precio_oferta == null ? null : finitePositive(row.precio_oferta);
    const currency = text(row.currency);
    const from = text(row.valid_from);
    const until =
      row.valid_until === undefined || row.valid_until === null
        ? null
        : text(row.valid_until);
    if (
      text(row.sku) !== expectedSku ||
      (row.channel_id !== null && row.channel_id !== channel) ||
      !validInstant(from) ||
      (until !== null && !validInstant(until)) ||
      !effectiveAt(from, until, at) ||
      !Number.isSafeInteger(row.price_version) ||
      Number(row.price_version) < 0 ||
      !['PRODUCTO', 'SKU_OVERRIDE'].includes(String(row.origen)) ||
      (offer !== null && Decimal.from(offer).compare(Decimal.from(regular)) > 0)
    )
      throw new Error('INVALID_PRICE_CONTEXT');
    text(row.vigencia_id);
    return { regular, offer, currency };
  }

  private async price(
    sku: string,
    channel: string,
    at: string,
    signal: AbortSignal,
    correlationId?: string,
    trace?: CommercialReadContext,
  ) {
    const raw = await this.read(
      'obtenerPrecioSku',
      '/precios/skus/' +
        encodeURIComponent(sku) +
        '?canal=' +
        encodeURIComponent(channel) +
        '&at=' +
        encodeURIComponent(at),
      signal,
      true,
      correlationId,
      trace,
    );
    if (raw === null) return null;
    return this.parsePrice(raw, sku, channel, at);
  }

  private async pricesBatch(
    skus: readonly string[],
    channel: string,
    at: string,
    signal: AbortSignal,
    correlationId?: string,
    trace?: CommercialReadContext,
    onBatchStarted?: () => void,
  ): Promise<
    Map<
      string,
      {
        regular: string;
        offer: string | null;
        currency: string;
      } | null
    >
  > {
    const uniqueSkus = [...new Set(skus)];
    if (uniqueSkus.some((sku) => !sku || sku.includes(',')))
      throw new Error('UNREPRESENTABLE_SKU_LIST');
    const result = new Map<
      string,
      {
        regular: string;
        offer: string | null;
        currency: string;
      } | null
    >();
    if (uniqueSkus.length === 0) return result;
    for (let offset = 0; offset < uniqueSkus.length; offset += 100) {
      signal.throwIfAborted();
      if (
        trace?.deadlineAt !== undefined &&
        trace.deadlineAt - performance.now() <= 0
      ) {
        throw new PromotionsDependencyTimeout();
      }
      onBatchStarted?.();
      const batch = uniqueSkus.slice(offset, offset + 100);
      const batchSet = new Set(batch);
      const batchSeen = new Set<string>();
      const query = new URLSearchParams({
        skus: batch.join(','),
        canal: channel,
        at,
      });
      const row = object(
        await this.read(
          'consultarPrecios',
          '/precios?' + query.toString(),
          signal,
          false,
          correlationId,
          trace,
        ),
      );
      for (const value of array(row.items)) {
        const item = object(value);
        const sku = text(item.sku);
        if (!batchSet.has(sku) || batchSeen.has(sku))
          throw new Error('INVALID_PRICE_CONTEXT');
        batchSeen.add(sku);
        result.set(sku, this.parsePrice(item, sku, channel, at));
      }
      for (const sku of batch) {
        if (!batchSeen.has(sku)) result.set(sku, null);
      }
    }
    return result;
  }

  async verifyCouponCatalogLines(
    lines: readonly Pick<ResolvedLine, 'sku' | 'productId'>[],
    channelId: string,
    correlationId: string,
    signal: AbortSignal,
  ): Promise<void> {
    commercialChannel(channelId);
    const products = new Map<
      string,
      ReturnType<HttpCommercialContext['product']>
    >();
    await limitedReads(lines, signal, async ({ sku, productId }, bounded) => {
      const lineController = new AbortController();
      const lineSignal = AbortSignal.any([bounded, lineController.signal]);
      let product = products.get(productId);
      if (!product) {
        product = this.product(productId, channelId, bounded, correlationId);
        products.set(productId, product);
      }
      const contextRead = this.read(
        'obtenerContextoSku',
        '/productos/skus/' + encodeURIComponent(sku) + '/contexto',
        lineSignal,
        false,
        correlationId,
      );
      contextRead.catch(() => undefined);
      let visible: Awaited<ReturnType<HttpCommercialContext['product']>>;
      try {
        visible = await product;
      } catch (error) {
        lineController.abort();
        throw error;
      }
      if (!visible?.skus.includes(sku)) {
        lineController.abort();
        throw new CommercialInputError();
      }
      const context = object(await contextRead);
      if (
        context.sku !== sku ||
        context.productId !== productId ||
        context.isVariant !== visible.hasVariants ||
        context.active !== true ||
        context.eligible !== true
      )
        throw new CommercialInputError();
    });
  }

  basket(
    request: BasketRequest,
    at: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ) {
    return this.bounded(
      'evaluarPromociones/validarCupon',
      signal,
      async (bounded) => {
        channel(request.channel_id);
        instant(at);
        if (
          !request.lines.length ||
          request.lines.some(
            (l) =>
              !l.sku || !Number.isSafeInteger(l.quantity) || l.quantity <= 0,
          )
        )
          throw new Error('CANONICAL_SKU_PRODUCT_RESOLVER_REQUIRED');
        const contexts = new Map<string, string>();
        const missingSkus = [
          ...new Set(
            request.lines
              .filter((line) => !line.product_id)
              .map((line) => line.sku),
          ),
        ];
        if (missingSkus.length) {
          const skuContexts = await limitedReads(
            missingSkus,
            bounded,
            async (sku, readSignal) => {
              const skuContext = object(
                await this.read(
                  'obtenerContextoSku',
                  '/productos/skus/' + encodeURIComponent(sku) + '/contexto',
                  readSignal,
                  false,
                  context?.correlationId,
                  context,
                ),
              );
              if (
                skuContext.sku !== sku ||
                typeof skuContext.isVariant !== 'boolean' ||
                typeof skuContext.active !== 'boolean' ||
                typeof skuContext.eligible !== 'boolean' ||
                !skuContext.active ||
                !skuContext.eligible
              )
                throw new Error('INVALID_SKU_CONTEXT');
              return text(skuContext.productId);
            },
          );
          for (const [index, sku] of missingSkus.entries())
            contexts.set(sku, skuContexts[index]);
        }
        const resolvedIds = request.lines.map(
          (line) => line.product_id || contexts.get(line.sku)!,
        );
        const uniqueProductIds = [...new Set(resolvedIds)];
        const uniqueSkus = [...new Set(request.lines.map((line) => line.sku))];
        const readController = new AbortController();
        const readSignal = AbortSignal.any([bounded, readController.signal]);
        const productRead = limitedReads(
          uniqueProductIds,
          readSignal,
          (id, itemSignal) =>
            this.product(
              id,
              request.channel_id,
              itemSignal,
              context?.correlationId,
              context,
            ),
        );
        const priceRead = limitedReads(
          uniqueSkus,
          readSignal,
          (sku, itemSignal) =>
            this.price(
              sku,
              request.channel_id,
              at,
              itemSignal,
              context?.correlationId,
              context,
            ),
        );
        priceRead.catch(() => undefined);
        let productRows: Awaited<
          ReturnType<HttpCommercialContext['product']>
        >[];
        try {
          productRows = await productRead;
        } catch (error) {
          readController.abort();
          throw error;
        }
        const products = new Map(
          uniqueProductIds.map((id, index) => [id, productRows[index]]),
        );
        for (const [index, line] of request.lines.entries()) {
          const product = products.get(resolvedIds[index]);
          if (!product) {
            readController.abort();
            throw new Error('SKU_NOT_COMMERCIALLY_VISIBLE');
          }
          if (!product.skus.includes(line.sku)) {
            readController.abort();
            throw new CommercialInputError();
          }
        }
        const priceRows = await priceRead;
        const prices = new Map(
          uniqueSkus.map((sku, index) => [sku, priceRows[index]]),
        );
        const lines: ResolvedLine[] = [];
        for (const [index, line] of request.lines.entries()) {
          const id = resolvedIds[index];
          const price = prices.get(line.sku);
          if (!price) throw new Error('BASKET_PRICE_UNAVAILABLE');
          lines.push({
            sku: line.sku,
            productId: id,
            quantity: line.quantity,
            ...price,
            active: true,
            channelEligible: true,
          });
        }
        if (new Set(lines.map((l) => l.currency)).size !== 1)
          throw new Error('MIXED_CURRENCIES');
        return { lines };
      },
      context,
    );
  }

  recommendationOrigin(
    productId: string,
    channelId: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ) {
    return this.bounded(
      'obtenerRecomendaciones/origen',
      signal,
      async (bounded) => {
        channel(channelId);
        text(productId);
        const p = await this.product(
          productId,
          channelId,
          bounded,
          context?.correlationId,
          context,
        );
        return p
          ? { active: true, channelEligible: true, categoryId: p.categoryId }
          : { active: false, channelEligible: false, categoryId: '' };
      },
      context,
    );
  }

  recommendationProducts(
    ids: readonly string[],
    channelId: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ) {
    return this.bounded(
      'obtenerRecomendaciones/productos',
      signal,
      async (bounded) => {
        channel(channelId);
        const result = new Map<
          string,
          Pick<
            RecommendationCandidate,
            'active' | 'channelEligible' | 'availability' | 'currentPrice'
          > | null
        >();
        const products = new Map<string, string[]>();
        const at = context?.at ?? new Date().toISOString();
        instant(at);
        const uniqueIds = [...new Set(ids)];
        uniqueIds.forEach(text);
        const details = await limitedReads(uniqueIds, bounded, (id, signal) =>
          this.product(id, channelId, signal, context?.correlationId, context),
        );
        for (const [index, id] of uniqueIds.entries()) {
          const p = details[index];
          if (!p) {
            result.set(id, null);
            continue;
          }
          if (p.skus.some((sku) => !sku || sku.includes(',')))
            throw new Error('UNREPRESENTABLE_SKU_LIST');
          products.set(id, p.skus);
        }
        const uniqueSkus = [...new Set([...products.values()].flat())];
        if (uniqueSkus.length) commercialChannel(channelId);
        const availability = new Map<
          string,
          RecommendationCandidate['availability'] | 'INDETERMINADO'
        >();
        const invStarted = performance.now();
        let invBatchCount = 0;
        let invOutcome:
          | 'success'
          | 'timeout'
          | 'cancelled'
          | 'http_error'
          | 'internal_error' = 'success';
        let invErrorCode: string | undefined;
        try {
          for (let offset = 0; offset < uniqueSkus.length; offset += 100) {
            bounded.throwIfAborted();
            if (
              context?.deadlineAt !== undefined &&
              context.deadlineAt - performance.now() <= 0
            ) {
              throw new PromotionsDependencyTimeout();
            }
            invBatchCount++;
            const batch = uniqueSkus.slice(offset, offset + 100);
            const row = object(
              await this.read(
                'consultarDisponibilidadComercial',
                '/inventario/disponibilidad/comercial?skus=' +
                  encodeURIComponent(batch.join(',')) +
                  '&canal=' +
                  encodeURIComponent(channelId),
                bounded,
                false,
                context?.correlationId,
                context,
              ),
            );
            for (const value of array(row.items)) {
              const item = object(value),
                sku = text(item.sku);
              if (
                !batch.includes(sku) ||
                availability.has(sku) ||
                ![
                  'DISPONIBLE',
                  'STOCK_BAJO',
                  'AGOTADO',
                  'INDETERMINADO',
                ].includes(String(item.status))
              )
                throw new Error('UNDETERMINED_OR_INVALID_AVAILABILITY');
              availability.set(
                sku,
                item.status as
                  RecommendationCandidate['availability'] | 'INDETERMINADO',
              );
            }
          }
        } catch (error) {
          ({ outcome: invOutcome, errorCode: invErrorCode } =
            classifyBatchError(
              error,
              bounded.aborted,
              'INVENTORY_BATCH_FAILED',
            ));
          throw error;
        } finally {
          try {
            context?.observe?.({
              operation: 'obtenerRecomendaciones',
              upstream: 'inventory',
              stage: 'recommendations_inventory_batch',
              durationMs: performance.now() - invStarted,
              outcome: invOutcome,
              ...(invErrorCode ? { errorCode: invErrorCode } : {}),
              skuCount: uniqueSkus.length,
              batchCount: invBatchCount,
              deadlineMs: context?.deadlineMs,
              budgetRemainingMs:
                context?.deadlineAt !== undefined
                  ? Math.max(0, context.deadlineAt - performance.now())
                  : undefined,
            });
          } catch {
            // Telemetry must never alter commercial results.
          }
        }
        const positiveSkus = uniqueSkus.filter((sku) =>
          ['DISPONIBLE', 'STOCK_BAJO'].includes(availability.get(sku) ?? ''),
        );
        const priceStarted = performance.now();
        let priceBatchCount = 0;
        let priceOutcome:
          | 'success'
          | 'timeout'
          | 'cancelled'
          | 'http_error'
          | 'internal_error' = 'success';
        let priceErrorCode: string | undefined;
        let prices: Awaited<ReturnType<HttpCommercialContext['pricesBatch']>>;
        try {
          prices = await this.pricesBatch(
            positiveSkus,
            channelId,
            at,
            bounded,
            context?.correlationId,
            context,
            () => {
              priceBatchCount++;
            },
          );
        } catch (error) {
          ({ outcome: priceOutcome, errorCode: priceErrorCode } =
            classifyBatchError(error, bounded.aborted, 'PRICING_BATCH_FAILED'));
          throw error;
        } finally {
          try {
            context?.observe?.({
              operation: 'obtenerRecomendaciones',
              upstream: 'pricing',
              stage: 'recommendations_pricing_batch',
              durationMs: performance.now() - priceStarted,
              outcome: priceOutcome,
              ...(priceErrorCode ? { errorCode: priceErrorCode } : {}),
              skuCount: positiveSkus.length,
              batchCount: priceBatchCount,
              deadlineMs: context?.deadlineMs,
              budgetRemainingMs:
                context?.deadlineAt !== undefined
                  ? Math.max(0, context.deadlineAt - performance.now())
                  : undefined,
            });
          } catch {
            // Telemetry must never alter commercial results.
          }
        }
        let currency: string | undefined;
        for (const [id, skus] of products) {
          const positive = skus.filter((sku) =>
            ['DISPONIBLE', 'STOCK_BAJO'].includes(availability.get(sku) ?? ''),
          );
          let minimum: string | undefined;
          for (const sku of [...positive].sort()) {
            const price = prices.get(sku);
            if (!price) continue;
            if (currency && price.currency !== currency)
              throw new Error('MIXED_CURRENCIES');
            currency = price.currency;
            const effective = price.offer ?? price.regular;
            if (
              minimum === undefined ||
              Decimal.from(effective).compare(Decimal.from(minimum)) < 0
            )
              minimum = effective;
          }
          // Null is an explicit product exclusion, never a fabricated stock state.
          if (minimum === undefined) {
            result.set(id, null);
            continue;
          }
          result.set(id, {
            active: true,
            channelEligible: true,
            availability: positive.some(
              (sku) => availability.get(sku) === 'DISPONIBLE',
            )
              ? 'DISPONIBLE'
              : 'STOCK_BAJO',
            currentPrice: Number(minimum),
          });
        }
        return result;
      },
      context,
    );
  }
}

// Four in-flight reads per recommendation call; preserve input order and stop
// queued/in-flight work on failure. The caller's total deadline is unchanged.
async function limitedReads<T, R>(
  items: readonly T[],
  parent: AbortSignal,
  read: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const results: R[] = [];
  let next = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(4, items.length) }, async () => {
        while (next < items.length) {
          signal.throwIfAborted();
          const index = next++;
          results[index] = await read(items[index], signal);
        }
      }),
    );
    return results;
  } catch (error) {
    controller.abort();
    throw error;
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('INVALID_COMMERCIAL_DTO');
  return value as Record<string, unknown>;
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('INVALID_COMMERCIAL_DTO');
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('INVALID_COMMERCIAL_DTO');
  return value;
}
function finitePositive(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error('INVALID_PRICE');
  return String(value);
}
function channel(value: string) {
  if (!['MARKETPLACE', 'CHATBOT', 'RETAIL', 'VENTAS'].includes(value))
    throw new Error('UNSUPPORTED_COMMERCIAL_CHANNEL');
}
function commercialChannel(value: string) {
  if (!['MARKETPLACE', 'CHATBOT', 'RETAIL'].includes(value))
    throw new Error('UNSUPPORTED_COMMERCIAL_CHANNEL');
}
function instant(value: string) {
  if (!validInstant(value)) throw new Error('INVALID_COMMERCIAL_INSTANT');
}
function classifyBatchError(
  error: unknown,
  aborted: boolean,
  dependencyErrorCode: string,
): {
  outcome: 'timeout' | 'cancelled' | 'http_error' | 'internal_error';
  errorCode: string;
} {
  if (
    error instanceof PromotionsDependencyTimeout ||
    error instanceof CommercialTimeoutError
  ) {
    return { outcome: 'timeout', errorCode: 'SERVICIO_NO_DISPONIBLE' };
  }
  if (aborted) {
    return { outcome: 'cancelled', errorCode: 'CLIENT_CANCELLED' };
  }
  if (
    error instanceof CommercialDependencyError ||
    error instanceof InternalHttpDependencyError
  ) {
    return { outcome: 'http_error', errorCode: dependencyErrorCode };
  }
  return { outcome: 'internal_error', errorCode: 'INTERNAL_ERROR' };
}
