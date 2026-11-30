import type {
  BulkExportSource,
  ExportCatalogRecord,
  ExportPage,
  ExportPriceRecord,
  ExportStockRecord,
} from './bulk-export-source.js';

type Domain = 'catalog' | 'pricing' | 'inventory';
type HttpBulkExportConfig = Record<Domain, string> & {
  getToken(domain: Domain, signal: AbortSignal): Promise<string>;
};

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Export source returned an invalid DTO');
  return value as Record<string, unknown>;
}

function items(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value))
    throw new Error('Export source did not return an item list');
  return value.map(object);
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('Export source returned a missing text field');
  return value;
}

function quantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Inventory source returned an invalid quantity');
  return value;
}

function money(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error('Pricing source returned an invalid amount');
  return value;
}

function date(value: unknown): string {
  const parsed = text(value);
  if (!Number.isFinite(Date.parse(parsed)))
    throw new Error('Pricing source returned an invalid validity');
  return parsed;
}

function readPage(
  body: Record<string, unknown>,
  meta: Record<string, unknown>,
  page: number,
  size: number,
  previousTotal?: number,
) {
  const result = items(body.items);
  const total = meta.total;
  if (
    typeof total !== 'number' ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    meta.pagina !== page ||
    meta.tamanio !== size ||
    (previousTotal !== undefined && previousTotal !== total) ||
    result.length !== Math.min(size, Math.max(total - (page - 1) * size, 0))
  ) {
    throw new Error('Export source returned inconsistent pagination');
  }
  return { result, total };
}

function pagination(cursor: string | null): [number, number?] {
  if (cursor === null) return [1];
  const [page, total] = cursor.split(':').map(Number);
  return [page!, total];
}

function observedPage<T>(items: T[], nextCursor: string | null): ExportPage<T> {
  // These provider operations do not publish dataset-level versions.
  return {
    items,
    nextCursor,
    observedAt: new Date().toISOString(),
    version: null,
  };
}

/** Requires an authorized provider identity for each operation before binding. */
export class HttpBulkExportSource implements BulkExportSource {
  constructor(private readonly config: HttpBulkExportConfig) {}

  private async get(
    domain: Domain,
    path: string,
    params: URLSearchParams,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const token = await this.config.getToken(domain, signal);
    if (!token) throw new Error('Export source token is unavailable');
    const url = new URL('/api/v1' + path, this.config[domain]);
    url.search = params.toString();
    const response = await fetch(url, {
      signal,
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
    });
    if (!response.ok)
      throw new Error(
        'BULK_EXPORT_' + domain.toUpperCase() + '_FAILED_' + response.status,
      );
    return object(await response.json());
  }

  async catalog(
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
  ): Promise<ExportPage<ExportCatalogRecord>> {
    const [page, previousTotal] = pagination(cursor);
    // Variant reads are per product. Keep each provider call within the
    // worker's per-page deadline and avoid a burst of concurrent reads.
    const size = Math.min(limit, 20);
    const body = await this.get(
      'catalog',
      '/productos',
      new URLSearchParams({ pagina: String(page), tamanio: String(size) }),
      signal,
    );
    const { result, total } = readPage(body, body, page, size, previousTotal);
    const records: ExportCatalogRecord[] = [];
    const productIds = new Set<string>();
    for (const dto of result) {
      const productId = text(dto.product_id);
      if (productIds.has(productId) || typeof dto.tiene_variantes !== 'boolean')
        throw new Error('Catalog source returned an invalid product identity');
      productIds.add(productId);
      const record = {
        productId,
        skuBase: text(dto.sku_base),
        name: text(dto.name),
        description:
          dto.description === null || dto.description === undefined
            ? null
            : text(dto.description),
        categoryId: text(dto.categoria_id),
        brandId: text(dto.marca_id),
        productTypeId: text(dto.tipo_producto_id),
      };
      if (!dto.tiene_variantes) {
        records.push({ ...record, variantSku: null });
        continue;
      }
      const variants = await this.variants(productId, signal);
      if (!variants.length)
        throw new Error(
          'Catalog source published a product without sellable variants',
        );
      records.push(
        ...variants.map((variantSku) => ({ ...record, variantSku })),
      );
    }
    return observedPage(
      records,
      page * size < total ? String(page + 1) + ':' + total : null,
    );
  }

  private async variants(
    productId: string,
    signal: AbortSignal,
  ): Promise<string[]> {
    const variants: string[] = [];
    const size = 100;
    let total: number | undefined;
    for (let page = 1; page <= 1000; page++) {
      const body = await this.get(
        'catalog',
        '/productos/' + encodeURIComponent(productId) + '/variantes',
        new URLSearchParams({
          pagina: String(page),
          tamanio: String(size),
          estado: 'ACTIVA',
        }),
        signal,
      );
      const result = readPage(body, object(body.meta), page, size, total);
      total = result.total;
      for (const item of result.result) {
        if (
          item.status !== 'ACTIVA' ||
          (item.product_id !== undefined && item.product_id !== productId)
        )
          throw new Error('Catalog source returned an ineligible variant');
        variants.push(text(item.sku));
      }
      if (page * size >= total) return variants;
    }
    throw new Error('Catalog source exceeded variant page limit');
  }

  async pricing(
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
    at: string,
    skus: readonly string[],
  ): Promise<ExportPage<ExportPriceRecord>> {
    const start = cursor === null ? 0 : Number(cursor);
    const selected = skus.slice(start, start + Math.min(limit, 100));
    if (!selected.length) return observedPage([], null);
    if (selected.some((sku) => sku.includes(',')))
      throw new Error(
        'A catalog SKU cannot be represented by the Pricing batch query',
      );
    const requested = new Set(selected);
    const body = await this.get(
      'pricing',
      '/precios',
      new URLSearchParams({ skus: selected.join(','), at }),
      signal,
    );
    const result = items(body.items).map((dto) => {
      const sku = text(dto.sku);
      if (!requested.delete(sku) || dto.channel_id !== null)
        throw new Error('Pricing source returned an unexpected SKU or channel');
      const regular = money(dto.precio_regular);
      const offer =
        dto.precio_oferta === null ? null : money(dto.precio_oferta);
      const from = date(dto.valid_from);
      const until = dto.valid_until === null ? null : date(dto.valid_until);
      const cut = Date.parse(at);
      if (
        Date.parse(from) > cut ||
        (until !== null && Date.parse(until) <= cut) ||
        (offer !== null && offer >= regular)
      )
        throw new Error(
          'Pricing source returned a price outside the requested cut or an invalid offer',
        );
      return {
        productId: null,
        sku,
        regular,
        offer,
        offerStartsAt: offer === null ? null : from,
        offerEndsAt: offer === null ? null : until,
      };
    });
    const next = start + selected.length;
    return observedPage(result, next < skus.length ? String(next) : null);
  }

  async inventory(
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
    skus: ReadonlySet<string>,
  ): Promise<ExportPage<ExportStockRecord>> {
    if (!skus.size) return observedPage([], null);
    const [page, previousTotal] = pagination(cursor);
    const size = Math.min(limit, 100);
    const body = await this.get(
      'inventory',
      '/inventario/administracion/saldos',
      new URLSearchParams({ pagina: String(page), tamanio: String(size) }),
      signal,
    );
    const { result, total } = readPage(
      body,
      object(body.meta),
      page,
      size,
      previousTotal,
    );
    const records = result
      .map((dto) => ({
        sku: text(dto.sku),
        locationId: text(object(dto.ubicacion).locationId),
        onHand: quantity(dto.onHand),
        reserved: quantity(dto.reserved),
        blocked: quantity(dto.blocked),
      }))
      .filter((row) => skus.has(row.sku));
    return observedPage(
      records,
      page * size < total ? String(page + 1) + ':' + total : null,
    );
  }
}
