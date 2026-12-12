import {
  ADMIN_REFERENCE_CONCURRENCY,
  adminReferenceDeadlineMs,
  type AdminReferences,
  type AdminReferenceRequest,
  type ActiveAdminReferences,
} from '../../domain/admin-references.js';
import { CommercialDependencyError } from '../../domain/commercial-context.js';
import { valid, object } from '../../http/http-validation.js';
import { withDeadline } from '../resilience/deadline.js';
import {
  InternalHttpReader,
  type InternalHttpOptions,
} from './internal-http.js';
import { upstreamSchemas } from './upstream-contract.generated.js';

export class HttpAdminReferences implements AdminReferences {
  private readonly reader: InternalHttpReader;
  constructor(options: InternalHttpOptions) {
    this.reader = new InternalHttpReader(options);
  }
  async verify(
    request: AdminReferenceRequest,
    signal: AbortSignal,
  ): Promise<ActiveAdminReferences> {
    try {
      signal.throwIfAborted();
      const deadlineMs = adminReferenceDeadlineMs(request);
      return await withDeadline(async (timeout) => {
        const readController = new AbortController();
        const bounded = AbortSignal.any([
          signal,
          timeout,
          readController.signal,
        ]);
        const products = new Set<string>(),
          skus = new Set<string>(),
          categories = new Set<string>();
        const uniqueProducts = [...new Set(request.products)];
        const uniqueSkus = [...new Set(request.skus)];
        const uniqueCategories = [...new Set(request.categories)];
        try {
          await Promise.all([
            limitedAdminReads(
              uniqueProducts,
              bounded,
              async (id, readSignal) => {
                const row = await this.reader.read(
                  'obtenerProducto',
                  '/productos/' + encodeURIComponent(id) + '?canal=MARKETPLACE',
                  readSignal,
                  true,
                );
                if (row === null) return; // Not eligible/visible; no claim about administrative existence.
                if (
                  !object(row) ||
                  !valid(row, upstreamSchemas.ProductoDetalleComercial) ||
                  row.product_id !== id
                )
                  throw new Error('INVALID_ADMIN_PRODUCT');
                products.add(id);
              },
            ),
            limitedAdminReads(uniqueSkus, bounded, async (sku, readSignal) => {
              const row = await this.reader.read(
                'obtenerContextoSku',
                '/productos/skus/' + encodeURIComponent(sku) + '/contexto',
                readSignal,
                true,
              );
              if (row === null) return;
              if (
                !object(row) ||
                !valid(row, upstreamSchemas.PricingCatalogContext) ||
                row.sku !== sku ||
                typeof row.productId !== 'string' ||
                !row.productId.trim()
              )
                throw new Error('INVALID_ADMIN_SKU');
              if (row.active && row.eligible) skus.add(sku);
            }),
            limitedAdminReads(
              uniqueCategories,
              bounded,
              async (id, readSignal) => {
                const row = await this.reader.read(
                  'obtenerCategoriaAdmin',
                  '/categorias/' + encodeURIComponent(id),
                  readSignal,
                  true,
                );
                if (row === null) return;
                if (
                  !object(row) ||
                  !valid(row, upstreamSchemas.CategoriaAdmin) ||
                  row.categoriaId !== id
                )
                  throw new Error('INVALID_ADMIN_CATEGORY');
                if (row.estado === 'ACTIVO') categories.add(id);
              },
            ),
          ]);
        } catch (error) {
          readController.abort();
          throw error;
        }
        return { products, skus, categories };
      }, deadlineMs);
    } catch {
      throw new CommercialDependencyError(
        'referencias administrativas',
        'Catálogo/Taxonomía + integración G6',
        'fuentes contractuales disponibles y coherentes; errores técnicos no son referencias ausentes',
      );
    }
  }
}

async function limitedAdminReads<T>(
  items: readonly T[],
  parent: AbortSignal,
  read: (item: T, signal: AbortSignal) => Promise<void>,
  concurrency = ADMIN_REFERENCE_CONCURRENCY,
): Promise<void> {
  if (!items.length) return;
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let next = 0;
  try {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (next < items.length) {
          signal.throwIfAborted();
          const index = next++;
          await read(items[index], signal);
        }
      }),
    );
  } catch (error) {
    controller.abort();
    throw error;
  }
}
