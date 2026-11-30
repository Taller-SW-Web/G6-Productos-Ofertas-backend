import { once } from 'node:events';
import { createServer } from 'node:http';
import { HttpBulkExportSource } from './http-bulk-export-source.js';
import {
  consolidateExportRows,
  createExportCsv,
  createExportXlsx,
} from './bulk-export-format.js';
import type { ExportPage } from './bulk-export-source.js';

const at = '2026-11-25T12:00:00.000Z';
const signal = new AbortController().signal;

async function collect<T>(
  read: (cursor: string | null) => Promise<ExportPage<T>>,
) {
  const rows: T[] = [];
  let cursor: string | null = null;
  do {
    const page = await read(cursor);
    expect(page.version).toBeNull();
    expect(Number.isFinite(Date.parse(page.observedAt))).toBe(true);
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return rows;
}

async function fixture(count: number) {
  const products = Array.from({ length: count }, (_, index) => ({
    product_id: 'product-' + index,
    sku_base: 'SKU-' + index,
    name: 'Producto ' + index,
    description: 'Descripción',
    categoria_id: 'category',
    marca_id: 'brand',
    tipo_producto_id: 'type',
    tiene_variantes: index === 0,
  }));
  const variants = ['SKU-V1', 'SKU-V2'];
  const skus = count
    ? [...variants, ...products.slice(1).map((row) => row.sku_base)]
    : [];
  const balances = skus.flatMap((sku) =>
    ['north', 'south'].map((locationId) => ({
      sku,
      ubicacion: { locationId },
      onHand: 9,
      reserved: 2,
      blocked: 1,
    })),
  );
  const requests: URL[] = [];
  const modes: {
    fail?: 'catalog' | 'pricing' | 'inventory';
    invalid?: boolean;
    drift?: boolean;
  } = {};
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    requests.push(url);
    const page = Number(url.searchParams.get('pagina'));
    const size = Number(url.searchParams.get('tamanio'));
    const pageRows = <T>(rows: T[]) =>
      rows.slice((page - 1) * size, page * size);
    const meta = (total: number) => ({ pagina: page, tamanio: size, total });
    const send = (status: number, body: unknown) =>
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(body));
    if (request.headers.authorization !== 'Bearer loopback-fixture')
      return send(403, {});
    if (url.pathname === '/api/v1/productos') {
      if (modes.fail === 'catalog') return send(503, {});
      return send(200, {
        ...meta(products.length + (modes.drift && page > 1 ? 1 : 0)),
        items: modes.invalid
          ? [{ productId: 'legacy-camel-case' }]
          : pageRows(products),
      });
    }
    if (url.pathname.endsWith('/variantes')) {
      if (url.searchParams.get('estado') !== 'ACTIVA') return send(400, {});
      return send(200, {
        items: variants.map((sku) => ({ sku, status: 'ACTIVA' })),
        meta: meta(2),
      });
    }
    if (url.pathname === '/api/v1/precios') {
      if (modes.fail === 'pricing') return send(503, {});
      if (url.searchParams.get('at') !== at) return send(400, {});
      const prices = (url.searchParams.get('skus') ?? '')
        .split(',')
        .filter((sku) => skus.includes(sku));
      return send(200, {
        items: prices.map((sku) => ({
          sku,
          precio_regular: 19.25,
          precio_oferta: 13.5,
          channel_id: null,
          valid_from: '2026-11-23T00:00:00.000Z',
          valid_until: null,
          price_version: 47,
          currency: 'PEN',
        })),
      });
    }
    if (url.pathname === '/api/v1/inventario/administracion/saldos') {
      if (modes.fail === 'inventory') return send(503, {});
      return send(200, {
        items: pageRows(balances),
        meta: meta(balances.length),
      });
    }
    return send(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Fixture address missing');
  const origin = 'http://127.0.0.1:' + address.port;
  return {
    source: new HttpBulkExportSource({
      catalog: origin,
      pricing: origin,
      inventory: origin,
      getToken: async () => 'loopback-fixture',
    }),
    modes,
    requests,
    skus,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

describe('Bulk export HTTP adapter over isolated contract providers', () => {
  it.each([0, 1, 101, 500])(
    'exports all sellable SKUs and physical locations for %i products',
    async (count) => {
      const { source, requests, skus, close } = await fixture(count);
      try {
        const catalog = await collect((cursor) =>
          source.catalog(cursor, 250, signal),
        );
        const selected = catalog.map((row) => row.variantSku ?? row.skuBase);
        expect(selected).toEqual(skus);
        const [prices, stock] = await Promise.all([
          collect((cursor) =>
            source.pricing(cursor, 250, signal, at, selected),
          ),
          collect((cursor) =>
            source.inventory(cursor, 250, signal, new Set(selected)),
          ),
        ]);
        expect(prices).toHaveLength(skus.length);
        expect(stock).toHaveLength(skus.length * 2);
        const rows = consolidateExportRows({
          catalog,
          prices,
          stock,
          snapshot: {
            requestedAt: at,
            catalogObservedAt: at,
            pricingObservedAt: at,
            inventoryObservedAt: at,
            catalogVersion: null,
            pricingVersion: null,
            inventoryVersion: null,
          },
        });
        expect(rows).toHaveLength(skus.length * 2);
        const csv = createExportCsv(rows).toString('utf8');
        const xlsx = createExportXlsx(rows).toString('utf8');
        expect(csv.split('\r\n')).toHaveLength(rows.length + 2);
        expect(xlsx.match(/<row\b/g)).toHaveLength(rows.length + 1);
        if (count) {
          expect(rows[0]).toMatchObject({
            variantSku: 'SKU-V1',
            price: { regular: 19.25, offer: 13.5 },
            stock: { locationId: 'north', onHand: 9, reserved: 2, blocked: 1 },
          });
          expect(rows[1]?.stock?.locationId).toBe('south');
          expect(csv.split('\r\n')[1]).toContain('"19.25","13.5"');
          expect(xlsx).toContain('<v>19.25</v>');
        }
        expect(
          requests
            .filter((url) => url.pathname === '/api/v1/precios')
            .every((url) => url.searchParams.get('at') === at),
        ).toBe(true);
      } finally {
        await close();
      }
    },
  );

  it('keeps concurrent SKU selections separate and rejects provider failures or drift', async () => {
    const { source, modes, close } = await fixture(101);
    try {
      const [first, second] = await Promise.all([
        source.pricing(null, 100, signal, at, ['SKU-V1']),
        source.pricing(null, 100, signal, at, ['SKU-100']),
      ]);
      expect(first.items.map((row) => row.sku)).toEqual(['SKU-V1']);
      expect(second.items.map((row) => row.sku)).toEqual(['SKU-100']);

      const page = await source.catalog(null, 100, signal);
      modes.drift = true;
      await expect(
        source.catalog(page.nextCursor, 100, signal),
      ).rejects.toThrow('pagination');
      modes.invalid = true;
      await expect(source.catalog(null, 100, signal)).rejects.toThrow();
      modes.fail = 'catalog';
      await expect(source.catalog(null, 100, signal)).rejects.toThrow(
        'CATALOG_FAILED_503',
      );
      modes.fail = 'pricing';
      await expect(
        source.pricing(null, 100, signal, at, ['SKU-V1']),
      ).rejects.toThrow('PRICING_FAILED_503');
      modes.fail = 'inventory';
      await expect(
        source.inventory(null, 100, signal, new Set(['SKU-V1'])),
      ).rejects.toThrow('INVENTORY_FAILED_503');
    } finally {
      await close();
    }
  });
});
