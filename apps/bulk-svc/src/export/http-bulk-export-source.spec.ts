import { once } from 'node:events';
import { createServer } from 'node:http';
import { bulkExportPath } from '#g6-internal-http';
import {
  configureBulkExportSource,
  HttpBulkExportSource,
} from './http-bulk-export-source.js';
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
  const knownSkus = new Set(skus);
  const balances = skus.flatMap((sku) =>
    ['north', 'south'].map((locationId) => ({
      sku,
      ubicacion: { locationId },
      onHand: 9,
      reserved: 2,
      blocked: 1,
    })),
  );
  const requestedCuts: string[] = [];
  const calls: Record<string, number> = {};
  const modes: {
    fail?: 'catalog' | 'pricing' | 'inventory';
    invalid?: boolean;
    drift?: boolean;
    redirect?: boolean;
    partialPrices?: boolean;
    emptyVariants?: boolean;
  } = {};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    calls[url.pathname] = (calls[url.pathname] ?? 0) + 1;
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
    if (modes.redirect && url.pathname === bulkExportPath + '/productos') {
      response.writeHead(302, { location: '/redirect-target' }).end();
      return;
    }
    if (url.pathname === '/redirect-target')
      throw new Error('Fixture must never receive a redirect');
    if (url.pathname === bulkExportPath + '/productos') {
      if (modes.fail === 'catalog') return send(503, {});
      return send(200, {
        ...meta(products.length + (modes.drift && page > 1 ? 1 : 0)),
        items: modes.invalid
          ? [{ productId: 'legacy-camel-case' }]
          : pageRows(products),
      });
    }
    if (url.pathname.endsWith('/variantes')) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.method !== 'POST') return send(400, {});
      const { productIds } = JSON.parse(Buffer.concat(chunks).toString()) as {
        productIds: string[];
      };
      if (productIds.length !== 1 || productIds[0] !== 'product-0')
        return send(400, {});
      const selected = modes.emptyVariants
        ? []
        : variants.map((sku) => ({ sku, product_id: 'product-0' }));
      return send(200, {
        items: pageRows(selected),
        meta: meta(selected.length),
      });
    }
    if (url.pathname === bulkExportPath + '/precios') {
      if (modes.fail === 'pricing') return send(503, {});
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        at: string;
        targets: Array<{ sku: string; productId: string; isVariant: boolean }>;
      };
      if (request.method !== 'POST' || body.at !== at) return send(400, {});
      requestedCuts.push(body.at);
      const prices = modes.partialPrices
        ? []
        : body.targets
            .map(({ sku }) => sku)
            .filter((sku) => knownSkus.has(sku));
      return send(200, {
        missing: [],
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
    if (url.pathname === bulkExportPath + '/saldos') {
      if (modes.fail === 'inventory') return send(503, {});
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (request.method !== 'POST') return send(400, {});
      const { skus: requested } = JSON.parse(
        Buffer.concat(chunks).toString(),
      ) as { skus: string[] };
      if (!requested.length || requested.length > 100) return send(400, {});
      const selection = new Set(requested);
      const selected = balances.filter((row) => selection.has(row.sku));
      return send(200, {
        items: pageRows(selected),
        meta: meta(selected.length),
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
      getToken: () => 'loopback-fixture',
    }),
    modes,
    requestedCuts,
    calls,
    skus,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

describe('Bulk export HTTP adapter over isolated contract providers', () => {
  it('BULK-02 rechaza de forma controlada una página mixta sin SKU activo para un padre', async () => {
    const { source, modes, close } = await fixture(2);
    try {
      modes.emptyVariants = true;
      await expect(source.catalog(null, 100, signal)).rejects.toThrow(
        'sin variantes vendibles',
      );
    } finally {
      await close();
    }
  });

  it('G6-05 CATALOGO_COMPLETO_AUTORIZADO consulta modo=admin con paginación incluyendo BORRADOR, ACTIVO e INACTIVO sin omisiones ni duplicados', async () => {
    const requestedModes: Array<string | null> = [];
    const variantBodies: Array<{
      productIds: string[];
      includeAllStates?: boolean;
    }> = [];
    const allProducts = [
      {
        product_id: 'prod-draft-1',
        sku_base: 'SKU-DRAFT-1',
        name: 'Borrador Simple',
        description: 'Desc',
        categoria_id: 'cat-1',
        marca_id: 'brand-1',
        tipo_producto_id: 'type-1',
        tiene_variantes: false,
        estado: 'BORRADOR',
      },
      {
        product_id: 'prod-active-2',
        sku_base: 'SKU-ACTIVE-2',
        name: 'Activo Variantes',
        description: 'Desc',
        categoria_id: 'cat-1',
        marca_id: 'brand-1',
        tipo_producto_id: 'type-1',
        tiene_variantes: true,
        estado: 'ACTIVO',
      },
      {
        product_id: 'prod-inactive-3',
        sku_base: 'SKU-INACTIVE-3',
        name: 'Inactivo Variantes',
        description: 'Desc',
        categoria_id: 'cat-1',
        marca_id: 'brand-1',
        tipo_producto_id: 'type-1',
        tiene_variantes: true,
        estado: 'INACTIVO',
      },
      {
        product_id: 'prod-draft-empty-4',
        sku_base: 'SKU-DRAFT-4',
        name: 'Borrador Sin Variantes Aun',
        description: null,
        categoria_id: 'cat-1',
        marca_id: 'brand-1',
        tipo_producto_id: 'type-1',
        tiene_variantes: true,
        estado: 'BORRADOR',
      },
    ];
    const server = createServer(async (request, response) => {
      const url = new URL(request.url!, 'http://127.0.0.1');
      const send = (status: number, body: unknown) =>
        response
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify(body));
      if (url.pathname === bulkExportPath + '/productos') {
        requestedModes.push(url.searchParams.get('modo'));
        const page = Number(url.searchParams.get('pagina'));
        const size = Number(url.searchParams.get('tamanio'));
        return send(200, {
          pagina: page,
          tamanio: size,
          total: allProducts.length,
          items: allProducts.slice((page - 1) * size, page * size),
        });
      }
      if (url.pathname.endsWith('/variantes')) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          productIds: string[];
          includeAllStates?: boolean;
        };
        variantBodies.push(body);
        const allVariants = [
          { sku: 'SKU-VAR-ACT-2A', product_id: 'prod-active-2' },
          { sku: 'SKU-VAR-INACT-3A', product_id: 'prod-inactive-3' },
        ].filter((v) => body.productIds.includes(v.product_id));
        return send(200, {
          items: allVariants,
          meta: { pagina: 1, tamanio: 200, total: allVariants.length },
        });
      }
      return send(404, {});
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    const source = new HttpBulkExportSource({
      catalog: origin,
      pricing: origin,
      inventory: origin,
      getToken: () => 'loopback-fixture',
    });
    try {
      const collected = await collect((cursor) =>
        source.catalog(cursor, 2, signal, {
          scope: 'CATALOGO_COMPLETO_AUTORIZADO',
        }),
      );
      expect(requestedModes).toEqual(['admin', 'admin']);
      expect(variantBodies.every((b) => b.includeAllStates === true)).toBe(
        true,
      );
      const idsAndSkus = collected.map(
        (r) => `${r.productId}:${r.variantSku ?? r.skuBase}`,
      );
      expect(idsAndSkus).toEqual([
        'prod-draft-1:SKU-DRAFT-1',
        'prod-active-2:SKU-VAR-ACT-2A',
        'prod-inactive-3:SKU-VAR-INACT-3A',
        'prod-draft-empty-4:SKU-DRAFT-4',
      ]);
      expect(new Set(idsAndSkus).size).toBe(4);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it.each([500, 5_000, 10_000])(
    'BULK-03 acota solicitudes y mide latencia para %i productos',
    async (count) => {
      const { source, calls, close } = await fixture(count);
      const elapsed: number[] = [];
      async function timed<T>(request: Promise<T>): Promise<T> {
        const start = performance.now();
        const result = await request;
        elapsed.push(performance.now() - start);
        return result;
      }
      try {
        const before = process.memoryUsage().rss;
        const catalog = await collect((cursor) =>
          timed(source.catalog(cursor, 250, signal)),
        );
        const skus = new Set(
          catalog.map((row) => row.variantSku ?? row.skuBase),
        );
        const balances = await collect((cursor) =>
          timed(source.inventory(cursor, 250, signal, skus)),
        );
        expect(balances).toHaveLength(skus.size * 2);
        expect(calls[bulkExportPath + '/productos']).toBe(
          Math.ceil(count / 100),
        );
        expect(calls[bulkExportPath + '/variantes']).toBe(1);
        expect(calls[bulkExportPath + '/saldos']).toBe(
          Math.ceil(balances.length / 100),
        );
        const sorted = elapsed.toSorted((a, b) => a - b);
        console.info(
          JSON.stringify({
            products: count,
            providerCalls: calls,
            pageP95Ms:
              Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1]! * 100) /
              100,
            rssDeltaBytes: process.memoryUsage().rss - before,
          }),
        );
      } finally {
        await close();
      }
    },
    30_000,
  );

  it.each([0, 1, 101, 500])(
    'exports all sellable SKUs and physical locations for %i products',
    async (count) => {
      const { source, requestedCuts, skus, close } = await fixture(count);
      try {
        const catalog = await collect((cursor) =>
          source.catalog(cursor, 250, signal),
        );
        const targets = catalog.map((row) => ({
          sku: row.variantSku ?? row.skuBase,
          productId: row.productId,
          isVariant: row.variantSku !== null,
        }));
        const selected = targets.map(({ sku }) => sku);
        expect(selected).toEqual(skus);
        const [prices, stock] = await Promise.all([
          collect((cursor) => source.pricing(cursor, 250, signal, at, targets)),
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
        expect(requestedCuts.every((cut) => cut === at)).toBe(true);
      } finally {
        await close();
      }
    },
  );

  it('rejects unlocked production origins and never follows redirects', async () => {
    expect(configureBulkExportSource({ NODE_ENV: 'production' })).toBeNull();
    const config = {
      NODE_ENV: 'production',
      G6_INTERNAL_BULK_EXPORT_ALLOWED_ORIGINS:
        'https://catalog.test,https://pricing.test,https://inventory.test',
      G6_INTERNAL_BULK_EXPORT_CATALOG_ORIGIN: 'https://outside.test',
      G6_INTERNAL_BULK_EXPORT_PRICING_ORIGIN: 'https://pricing.test',
      G6_INTERNAL_BULK_EXPORT_INVENTORY_ORIGIN: 'https://inventory.test',
      G6_INTERNAL_BULK_EXPORT_KID: 'test',
      G6_INTERNAL_BULK_EXPORT_PRIVATE_KEY:
        'test-placeholder-unused-on-invalid-origin',
    };
    expect(() => configureBulkExportSource(config)).toThrow('allowlisted');
    expect(() =>
      configureBulkExportSource({
        ...config,
        G6_INTERNAL_BULK_EXPORT_CATALOG_ORIGIN: 'http://127.0.0.1:4321',
      }),
    ).toThrow('origin');
    expect(() =>
      configureBulkExportSource({
        ...config,
        G6_INTERNAL_BULK_EXPORT_CATALOG_ORIGIN: 'https://catalog.test/redirect',
      }),
    ).toThrow('origin');
    const { source, modes, close } = await fixture(1);
    try {
      modes.redirect = true;
      await expect(source.catalog(null, 100, signal)).rejects.toThrow();
    } finally {
      await close();
    }
  });

  it('keeps concurrent SKU selections separate and rejects provider failures or drift', async () => {
    const { source, modes, close } = await fixture(101);
    try {
      const [first, second] = await Promise.all([
        source.pricing(null, 100, signal, at, [
          { sku: 'SKU-V1', productId: 'product-0', isVariant: true },
        ]),
        source.pricing(null, 100, signal, at, [
          { sku: 'SKU-100', productId: 'product-100', isVariant: false },
        ]),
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
        source.pricing(null, 100, signal, at, [
          { sku: 'SKU-V1', productId: 'product-0', isVariant: true },
        ]),
      ).rejects.toThrow('PRICING_FAILED_503');
      delete modes.fail;
      modes.partialPrices = true;
      await expect(
        source.pricing(null, 100, signal, at, [
          { sku: 'SKU-V1', productId: 'product-0', isVariant: true },
        ]),
      ).rejects.toThrow('did not account for every requested SKU');
      modes.fail = 'inventory';
      await expect(
        source.inventory(null, 100, signal, new Set(['SKU-V1'])),
      ).rejects.toThrow('INVENTORY_FAILED_503');
    } finally {
      await close();
    }
  });
});
