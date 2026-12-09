import {
  bulkExportPath,
  bulkExportSigner,
  type BulkExportDomain,
  type BulkExportPriceTarget,
} from '#g6-internal-http';
import type {
  BulkExportCatalogOptions,
  BulkExportSource,
  ExportCatalogRecord,
  ExportPage,
  ExportPriceRecord,
  ExportStockRecord,
} from './bulk-export-source.js';

type HttpBulkExportConfig = Record<BulkExportDomain, string> & {
  getToken(domain: BulkExportDomain): string;
};

const domains = ['catalog', 'pricing', 'inventory'] as const;
const maxResponseBytes = 8 * 1024 * 1024;

function internalOrigin(raw: string, localTest: boolean): string {
  const url = new URL(raw);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (
    url.username ||
    url.password ||
    raw !== url.origin ||
    (url.protocol !== 'https:' &&
      !(localTest && loopback && url.protocol === 'http:'))
  )
    throw new Error('Invalid G6 internal export origin');
  return url.origin;
}

export function configureBulkExportSource(
  env: NodeJS.ProcessEnv = process.env,
): HttpBulkExportSource | null {
  const allowlist = env.G6_INTERNAL_BULK_EXPORT_ALLOWED_ORIGINS;
  const kid = env.G6_INTERNAL_BULK_EXPORT_KID;
  const key = env.G6_INTERNAL_BULK_EXPORT_PRIVATE_KEY;
  const origins = domains.map(
    (domain) =>
      env['G6_INTERNAL_BULK_EXPORT_' + domain.toUpperCase() + '_ORIGIN'],
  );
  if (!allowlist && !kid && !key && origins.every((origin) => !origin))
    return null;
  if (!allowlist || !kid || !key || origins.some((origin) => !origin))
    throw new Error('Incomplete G6 internal Bulk export configuration');
  const localTest = env.NODE_ENV === 'test';
  const allowed = new Set(
    allowlist
      .split(',')
      .map((origin) => internalOrigin(origin.trim(), localTest)),
  );
  const endpoints = origins.map((origin) => internalOrigin(origin!, localTest));
  if (
    new Set(endpoints).size !== domains.length ||
    endpoints.some((origin) => !allowed.has(origin))
  )
    throw new Error(
      'G6 internal Bulk export origins must be distinct and allowlisted',
    );
  return new HttpBulkExportSource({
    catalog: endpoints[0]!,
    pricing: endpoints[1]!,
    inventory: endpoints[2]!,
    getToken: bulkExportSigner(kid, key),
  });
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (
    !reader ||
    response.headers.get('content-type')?.split(';')[0] !== 'application/json'
  )
    throw new Error('Export source returned a non-JSON response');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes)
        throw new Error('Export source exceeded response size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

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
  private readonly stockSelections = new WeakMap<
    ReadonlySet<string>,
    string[]
  >();

  constructor(private readonly config: HttpBulkExportConfig) {}

  private async read(
    domain: BulkExportDomain,
    path: string,
    signal: AbortSignal,
    params?: URLSearchParams,
    payload?: object,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    const url = new URL(bulkExportPath + path, this.config[domain]);
    if (params) url.search = params.toString();
    const response = await fetch(url, {
      signal,
      redirect: 'error',
      ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
      headers: {
        authorization: 'Bearer ' + this.config.getToken(domain),
        accept: 'application/json',
        ...(payload ? { 'content-type': 'application/json' } : {}),
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        'BULK_EXPORT_' + domain.toUpperCase() + '_FAILED_' + response.status,
      );
    }
    return object(await readJson(response));
  }

  async catalog(
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
    options?: BulkExportCatalogOptions,
  ): Promise<ExportPage<ExportCatalogRecord>> {
    const [page, previousTotal] = pagination(cursor);
    const size = Math.min(limit, 100);
    const params = new URLSearchParams({
      pagina: String(page),
      tamanio: String(size),
    });
    const isFiltered = options?.scope === 'RESULTADOS_FILTRADOS';
    const isAdminScope =
      isFiltered || options?.scope === 'CATALOGO_COMPLETO_AUTORIZADO';
    if (isAdminScope) {
      params.set('modo', 'admin');
    }
    if (isFiltered) {
      const filters = options?.filters;
      if (filters?.q) params.set('q', filters.q);
      if (filters?.estado) params.set('estado', filters.estado);
      if (filters?.tieneVariantes !== undefined)
        params.set('tieneVariantes', String(filters.tieneVariantes));
      if (filters?.categoriaId) params.set('categoriaId', filters.categoriaId);
      if (filters?.marcaId) params.set('marcaId', filters.marcaId);
      if (filters?.tipoProductoIdsIncluidos?.length) {
        for (const id of filters.tipoProductoIdsIncluidos)
          params.append('tipoProductoIdsIncluidos', id);
      }
      if (filters?.tipoProductoIdsExcluidos?.length) {
        for (const id of filters.tipoProductoIdsExcluidos)
          params.append('tipoProductoIdsExcluidos', id);
      }
    }
    const body = await this.read('catalog', '/productos', signal, params);
    const { result, total } = readPage(body, body, page, size, previousTotal);
    const records: ExportCatalogRecord[] = [];
    const productIds = new Set<string>();
    const products = result.map((dto) => {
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
      return { ...record, hasVariants: dto.tiene_variantes };
    });
    const variantIds = products
      .filter((row) => row.hasVariants)
      .map((row) => row.productId);
    const variants = await this.variants(variantIds, signal, isAdminScope);
    for (const { hasVariants, ...record } of products) {
      if (!hasVariants) {
        records.push({ ...record, variantSku: null });
        continue;
      }
      const skus = variants.get(record.productId);
      if (!skus?.length) {
        if (isAdminScope) {
          records.push({ ...record, variantSku: null, sellable: false });
          continue;
        }
        throw new Error(
          'El catálogo tiene un producto activo sin variantes vendibles o cambió durante la lectura.',
        );
      }
      for (const variantSku of skus) records.push({ ...record, variantSku });
    }
    return observedPage(
      records,
      page * size < total ? String(page + 1) + ':' + total : null,
    );
  }

  private async variants(
    productIds: string[],
    signal: AbortSignal,
    includeAllStates = false,
  ): Promise<Map<string, string[]>> {
    const variants = new Map(productIds.map((id) => [id, [] as string[]]));
    if (!productIds.length) return variants;
    const size = 200;
    let total: number | undefined;
    for (let page = 1; page <= 1000; page++) {
      const body = await this.read(
        'catalog',
        '/variantes',
        signal,
        new URLSearchParams({ pagina: String(page), tamanio: String(size) }),
        includeAllStates
          ? { productIds, includeAllStates: true }
          : { productIds },
      );
      const result = readPage(body, object(body.meta), page, size, total);
      total = result.total;
      for (const item of result.result) {
        const group = variants.get(text(item.product_id));
        if (!group)
          throw new Error(
            'Catalog source returned a variant outside the requested selection',
          );
        group.push(text(item.sku));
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
    targets: readonly BulkExportPriceTarget[],
  ): Promise<ExportPage<ExportPriceRecord>> {
    const start = cursor === null ? 0 : Number(cursor);
    const selected = targets.slice(start, start + Math.min(limit, 100));
    if (!selected.length) return observedPage([], null);
    const requested = new Set(selected.map((target) => target.sku));
    const body = await this.read('pricing', '/precios', signal, undefined, {
      targets: selected,
      at,
    });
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
    if (
      !Array.isArray(body.missing) ||
      body.missing.some(
        (sku) => typeof sku !== 'string' || !requested.delete(sku),
      ) ||
      requested.size
    )
      throw new Error('Pricing source did not account for every requested SKU');
    const next = start + selected.length;
    return observedPage(result, next < targets.length ? String(next) : null);
  }

  async inventory(
    cursor: string | null,
    limit: number,
    signal: AbortSignal,
    skus: ReadonlySet<string>,
  ): Promise<ExportPage<ExportStockRecord>> {
    if (!skus.size) return observedPage([], null);
    let selection = this.stockSelections.get(skus);
    if (!selection) {
      selection = [...skus];
      this.stockSelections.set(skus, selection);
    }
    const [offset, page, previousTotal] =
      cursor === null
        ? ([0, 1, undefined] as const)
        : (cursor.split(':').map(Number) as [number, number, number?]);
    const selected = selection.slice(offset, offset + 100);
    const requested = new Set(selected);
    const size = Math.min(limit, 100);
    const body = await this.read(
      'inventory',
      '/saldos',
      signal,
      new URLSearchParams({ pagina: String(page), tamanio: String(size) }),
      { skus: selected },
    );
    const { result, total } = readPage(
      body,
      object(body.meta),
      page,
      size,
      previousTotal,
    );
    const records = result.map((dto) => ({
      sku: text(dto.sku),
      locationId: text(object(dto.ubicacion).locationId),
      onHand: quantity(dto.onHand),
      reserved: quantity(dto.reserved),
      blocked: quantity(dto.blocked),
    }));
    if (records.some((row) => !requested.has(row.sku))) {
      throw new Error(
        'Inventory source returned a SKU outside the requested selection',
      );
    }
    const nextOffset = offset + selected.length;
    return observedPage(
      records,
      page * size < total
        ? `${offset}:${page + 1}:${total}`
        : nextOffset < selection.length
          ? `${nextOffset}:1`
          : null,
    );
  }
}
