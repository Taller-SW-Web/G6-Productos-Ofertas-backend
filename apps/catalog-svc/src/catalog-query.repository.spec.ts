import { CatalogQueryRepository } from './catalog-query.repository.js';
import type {
  Database,
  CatalogDatabase,
  CatalogTransaction,
} from './database.js';

// Query-result fixtures cover invalid legacy data not representable by current SQL constraints.
function row(sku = '000AbC,/ñ') {
  return {
    sku,
    identityId: 'identity',
    variantId: null as string | null,
    productId: 'product',
    productHasVariants: false,
    productStatus: 'BORRADOR',
    variantStatus: null as string | null,
    weight: '1.5',
    length: '10',
    width: '20',
    height: '30',
    profileUpdatedAt: new Date('2026-11-02T12:00:00.000Z'),
  };
}
function repositoryWith(rows: unknown[]) {
  const query = {
    from: () => query,
    leftJoin: () => query,
    where: async () => rows,
  };
  const tx = { select: () => query } as unknown as CatalogTransaction;
  const db = {
    transaction: async (work: (tx: CatalogTransaction) => unknown) => work(tx),
  } as unknown as CatalogDatabase;
  const database = {
    read: async (work: (db: CatalogDatabase) => unknown) => work(db),
  } as unknown as Database;
  return new CatalogQueryRepository(database);
}
describe('OPEN-09 physical repository (query-result fixtures)', () => {
  it.each(['ACTIVO', 'INACTIVO', 'BORRADOR'])(
    'preserves simple SKU in state %s',
    async (state) => {
      const sample = { ...row(), productStatus: state };
      await expect(
        repositoryWith([sample]).physicalData([sample.sku, 'missing']),
      ).resolves.toEqual({
        productos: [
          {
            sku: sample.sku,
            estado: state,
            pesoKg: 1.5,
            dimensionesCm: { largo: 10, ancho: 20, alto: 30 },
            actualizadoEn: sample.profileUpdatedAt.toISOString(),
          },
        ],
        noEncontrados: ['missing'],
      });
    },
  );
  it.each([
    ['ACTIVA', 'ACTIVO'],
    ['INACTIVA', 'INACTIVO'],
    ['BORRADOR', 'BORRADOR'],
  ])(
    'maps variant state %s to %s under an active parent',
    async (variantStatus, estado) => {
      const sample = {
        ...row(),
        variantId: 'variant',
        productHasVariants: true,
        productStatus: 'ACTIVO',
        variantStatus,
      };
      await expect(
        repositoryWith([sample]).physicalData([sample.sku]),
      ).resolves.toMatchObject({ productos: [{ estado }], noEncontrados: [] });
    },
  );
  it.each(['ACTIVO', 'INACTIVO', 'BORRADOR'])(
    'D-G2-01 projects effective state under parent %s without mutating either entity',
    async (productStatus) => {
      for (const [variantStatus, expected] of [
        ['ACTIVA', productStatus],
        ['INACTIVA', 'INACTIVO'],
        ['BORRADOR', 'BORRADOR'],
      ]) {
        const sample = {
          ...row(),
          variantId: 'variant',
          productHasVariants: true,
          productStatus,
          variantStatus,
        };
        const before = { ...sample };
        const result = await repositoryWith([sample]).physicalData([
          sample.sku,
        ]);
        expect(result.productos[0].estado).toBe(expected);
        expect(result.noEncontrados).toEqual([]);
        expect(sample).toEqual(before);
      }
    },
  );
  it.each([
    { skus: ['base'], affected: ['base'] },
    { skus: ['valid', 'base', 'missing'], affected: ['base'] },
    { skus: ['bad', 'base'], affected: ['base'] },
    { skus: ['base', 'bad'], affected: ['base'] },
    { skus: ['000AbC,/ñ', 'base'], affected: ['000AbC,/ñ', 'base'] },
    {
      skus: ['bad', 'base', 'missing', '000AbC,/ñ', 'valid'],
      affected: ['base', '000AbC,/ñ'],
    },
    { skus: ['base', 'base', '000AbC,/ñ'], affected: ['base', '000AbC,/ñ'] },
  ])(
    'D-G2-02 reports all and only nonphysical bases: $skus',
    async ({ skus, affected }) => {
      const rows = [
        { ...row('base'), productHasVariants: true },
        { ...row('000AbC,/ñ'), productHasVariants: true },
        row('valid'),
        { ...row('bad'), weight: null },
      ];
      await expect(
        repositoryWith(rows).physicalData(skus),
      ).rejects.toMatchObject({
        status: 422,
        response: {
          code: 'SKU_INVALIDO',
          details: { skusAfectados: affected },
        },
      });
    },
  );
  it.each([
    { weight: null },
    { weight: '0' },
    { weight: '-1' },
    { weight: 'NaN' },
    { weight: 'Infinity' },
    { length: null },
    { width: '0' },
    { height: '-2' },
    { profileUpdatedAt: null },
    { profileUpdatedAt: new Date('invalid') },
  ])('rejects incomplete/invalid profiles atomically: %j', async (invalid) => {
    const valid = row('valid'),
      bad = { ...row('000Bad'), ...invalid };
    await expect(
      repositoryWith([valid, bad, { ...bad, sku: 'other' }]).physicalData([
        'valid',
        '000Bad',
        'missing',
        'other',
      ]),
    ).rejects.toMatchObject({
      status: 422,
      response: {
        code: 'DATOS_FISICOS_INCOMPLETOS',
        details: { skusAfectados: ['000Bad', 'other'] },
      },
    });
  });
  it.each(['ACTIVO', 'INACTIVO', 'BORRADOR', 'ACTIVA', 'INACTIVA'])(
    'reports incomplete existing state %s as 422',
    async (state) => {
      const sample = {
        ...row(),
        productStatus:
          state === 'ACTIVA' || state === 'INACTIVA' ? 'ACTIVO' : state,
        variantStatus: state,
        variantId:
          state.endsWith('A') && state !== 'BORRADOR' ? 'variant' : null,
        weight: null,
      };
      await expect(
        repositoryWith([sample]).physicalData([sample.sku]),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'DATOS_FISICOS_INCOMPLETOS' },
      });
    },
  );
  it('classifies 100 opaque requested SKU exactly once with no extras', async () => {
    const skus = Array.from({ length: 100 }, (_, i) => '000,' + i);
    const result = await repositoryWith(
      skus.slice(0, 50).map((sku) => row(sku)),
    ).physicalData(skus);
    const classified = [
      ...result.productos.map((p) => p.sku),
      ...result.noEncontrados,
    ];
    expect(classified).toHaveLength(100);
    expect(new Set(classified)).toEqual(new Set(skus));
  });
  it('sanitizes query/transaction failures as 503', async () => {
    const database = {
      read: async () => {
        throw new Error('private SQL password');
      },
    } as unknown as Database;
    await expect(
      new CatalogQueryRepository(database).physicalData(['000']),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('Catalog authoritative administrative SKU batch lookup', () => {
  const row = (
    sku: string,
    patch: Partial<{
      productId: string | null;
      productName: string | null;
      productStatus: string | null;
      productHasVariants: boolean | null;
      productTypeId: string | null;
      variantId: string | null;
      variantSku: string | null;
      variantStatus: string | null;
    }> = {},
  ) => ({
    sku,
    productId: 'product-' + sku,
    productName: 'Nombre ' + sku,
    productStatus: 'ACTIVO',
    productHasVariants: false,
    productTypeId: 'opaque-type-id',
    variantId: null,
    variantSku: null,
    variantStatus: null,
    ...patch,
  });

  it('deduplicates the Catalog read but preserves every input SKU and its status in output order', async () => {
    const records = [
      row('000-base'),
      row('special/ñ +%2F', {
        productId: 'parent-2',
        productName: 'Parent variant',
        productHasVariants: true,
        variantId: 'variant-2',
        variantSku: 'special/ñ +%2F',
        variantStatus: 'ACTIVA',
      }),
      row('inactive', { productStatus: 'INACTIVO' }),
      row('base-with-variants', { productHasVariants: true }),
    ];
    const repository = repositoryWith(records);
    const result = await repository.resolveAdminSkus([
      '000-base',
      'special/ñ +%2F',
      'inactive',
      'base-with-variants',
      'missing',
      '000-base',
    ]);
    expect(result.items.map((item) => item.sku)).toEqual([
      '000-base',
      'special/ñ +%2F',
      'inactive',
      'base-with-variants',
      'missing',
      '000-base',
    ]);
    expect(result.items.map((item) => item.resultado)).toEqual([
      'ELEGIBLE',
      'ELEGIBLE',
      'INACTIVO',
      'NO_ELEGIBLE',
      'NO_ENCONTRADO',
      'ELEGIBLE',
    ]);
    expect(result.items[0]).toMatchObject({
      productId: 'product-000-base',
      nombre: 'Nombre 000-base',
      productoPadre: {
        productId: 'product-000-base',
        nombre: 'Nombre 000-base',
        estado: 'ACTIVO',
        tieneVariantes: false,
      },
      variante: null,
      tipoProductoId: 'opaque-type-id',
    });
    expect(result.items[1]).toMatchObject({
      productoPadre: { productId: 'parent-2', tieneVariantes: true },
      variante: { variantId: 'variant-2', sku: 'special/ñ +%2F' },
    });
  });
});

describe('Catalog variant hydration query bounds', () => {
  it.each([
    [0, 'ACTIVA'],
    [1, 'ACTIVA'],
    [24, 'ACTIVA'],
    [100, 'ACTIVA'],
    [200, 'ACTIVA'],
    [1, 'BORRADOR'],
    [1, 'INACTIVA'],
  ] as const)(
    'preserves the complete variant projection with %i variants in %s using a fixed SELECT count',
    async (count, state) => {
      const ids = Array.from(
        { length: count },
        (_, index) => 'variant-' + String(index + 1).padStart(4, '0'),
      );
      const sku = (index: number) =>
        'SKU-' + String(index + 1).padStart(4, '0');
      const updatedAt = new Date('2026-11-03T10:00:00.000Z');
      const variantRows = ids.map((variant_id, index) => ({
        variant_id,
        sku: sku(index),
        status: state,
        catalog_version: 3n,
      }));
      const attributes = ids.flatMap((variant_id, index) => [
        {
          variant_id,
          caracteristica_id: 'color',
          nombre: 'Color',
          valor_id: 'blue',
          valor: 'Blue',
          identifying: true,
        },
        {
          variant_id,
          caracteristica_id: 'material',
          nombre: 'Material',
          valor_id: null,
          valor: 'Cotton ' + index,
          identifying: false,
        },
      ]);
      const images = ids.flatMap((variant_id, index) => [
        { variant_id, url: 'https://images.example.test/' + index + '-a.webp' },
        { variant_id, url: 'https://images.example.test/' + index + '-b.webp' },
      ]);
      const profiles = ids.map((variantId) => ({
        variantId,
        weight: '1.25',
        length: '10',
        width: '20',
        height: '30',
        updatedAt,
      }));
      const results: unknown[] = [
        [{ id: 'product' }],
        [{ total: count }],
        variantRows,
        attributes,
        images,
        profiles,
      ];
      const select = vi.fn(() => {
        const result = results.shift();
        const query = {
          from: () => query,
          where: () => query,
          innerJoin: () => query,
          orderBy: () => query,
          limit: () => query,
          offset: () => query,
        };
        Object.defineProperty(query, ['th' + 'en'], {
          value: (
            resolve: (value: unknown) => unknown,
            reject: (reason: unknown) => unknown,
          ) => Promise.resolve(result).then(resolve, reject),
        });
        return query;
      });
      const tx = { select } as unknown as CatalogTransaction;
      const db = {
        transaction: (work: (transaction: CatalogTransaction) => unknown) =>
          work(tx),
      } as unknown as CatalogDatabase;
      const database = {
        read: (work: (connection: CatalogDatabase) => unknown) => work(db),
      } as unknown as Database;
      const repository = new CatalogQueryRepository(database);
      const page = await repository.listVariants('product', 1, 200);
      const expected = variantRows.map((row, index) => ({
        variant_id: row.variant_id,
        sku: row.sku,
        status: state,
        identifying_attributes: [
          {
            caracteristica_id: 'color',
            nombre: 'Color',
            valor_id: 'blue',
            valor: 'Blue',
          },
        ],
        non_identifying_attributes: [
          {
            caracteristica_id: 'material',
            nombre: 'Material',
            valor_id: null,
            valor: 'Cotton ' + index,
          },
        ],
        images: [
          'https://images.example.test/' + index + '-a.webp',
          'https://images.example.test/' + index + '-b.webp',
        ],
        image_verified: false,
        imageVerified: false,
        physical_profile: {
          sku: row.sku,
          estado:
            state === 'BORRADOR'
              ? 'BORRADOR'
              : state === 'ACTIVA'
                ? 'ACTIVO'
                : 'INACTIVO',
          pesoKg: 1.25,
          dimensionesCm: { largo: 10, ancho: 20, alto: 30 },
          actualizadoEn: updatedAt.toISOString(),
        },
        catalog_version: 3,
      }));
      expect(page).toEqual({
        items: expected,
        meta: {
          pagina: 1,
          tamanio: 200,
          total: count,
          totalPaginas: count === 0 ? 0 : 1,
        },
      });
      expect(select).toHaveBeenCalledTimes(count === 0 ? 3 : 6);
      expect(results).toHaveLength(count === 0 ? 3 : 0);
    },
  );
});

describe('G6-04 physical Storage verification on administrative detail reads', () => {
  function makeQueryMock(
    results: unknown[],
    onTransaction?: (active: boolean) => void,
  ) {
    const select = vi.fn(() => {
      const result = results.shift();
      const query = {
        from: () => query,
        where: () => query,
        innerJoin: () => query,
        orderBy: () => query,
        limit: () => query,
        offset: () => query,
      };
      Object.defineProperty(query, ['th' + 'en'], {
        value: (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve(result).then(resolve, reject),
      });
      return query;
    });
    const tx = {
      select,
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
    } as unknown as CatalogTransaction;
    const db = {
      transaction: async (
        work: (transaction: CatalogTransaction) => unknown,
      ) => {
        onTransaction?.(true);
        try {
          return await work(tx);
        } finally {
          onTransaction?.(false);
        }
      },
    } as unknown as CatalogDatabase;
    const database = {
      read: (work: (connection: CatalogDatabase) => unknown) => work(db),
    } as unknown as Database;
    return database;
  }

  it('findAdminProduct comprueba disponibilidad física fuera de la transacción SQL y marca verified=false si falta el objeto', async () => {
    const now = new Date('2026-12-07T12:00:00.000Z');
    const objectPath =
      'products/0123456789abcdef/11111111-1111-4111-8111-111111111111.png';
    const publicUrl = `https://assets.local.test/catalog/${objectPath}`;
    const imageId = '11111111-1111-4111-8111-111111111111';
    const makeResults = () => [
      [
        {
          id: 'prod-1',
          catalog_version: 2n,
          estado: 'INACTIVO',
          nombre: 'Producto G6-04',
          descripcion: 'Detalle',
          categoria_id: 'cat-1',
          marca_id: 'brand-1',
          tipo_producto_id: 'type-1',
          sku_base: 'SKU-1',
          slug: 'producto-g6-04',
          tiene_variantes: false,
          publicado_alguna_vez: true,
          created_at: now,
          updated_at: now,
        },
      ],
      [{ url: publicUrl, principal: true, posicion: 0 }],
      [
        {
          id: imageId,
          public_url: publicUrl,
          object_path: objectPath,
          status: 'ASOCIADA',
        },
      ],
      [],
      [],
      [],
    ];
    let inTx = false;
    const checkObjectsAvailability = vi.fn(
      async (
        rows: ReadonlyArray<{
          id?: string | null;
          object_path: string;
          public_url: string;
        }>,
      ) => {
        expect(inTx).toBe(false);
        return new Map(
          rows.map((r) => [
            `${r.id ?? ''}\0${r.object_path}\0${r.public_url}`,
            true,
          ]),
        );
      },
    );
    const repoPresent = new CatalogQueryRepository(
      makeQueryMock(makeResults(), (active) => {
        inTx = active;
      }),
      { timeoutMs: undefined },
      { checkObjectsAvailability } as never,
    );
    const detailPresent = await repoPresent.findAdminProduct('prod-1');
    expect(detailPresent?.imagenes).toEqual([
      {
        url: publicUrl,
        principal: true,
        posicion: 0,
        imageId,
        verified: true,
      },
    ]);

    const checkMissing = vi.fn(
      async (
        rows: ReadonlyArray<{
          id?: string | null;
          object_path: string;
          public_url: string;
        }>,
      ) => {
        expect(inTx).toBe(false);
        return new Map(
          rows.map((r) => [
            `${r.id ?? ''}\0${r.object_path}\0${r.public_url}`,
            false,
          ]),
        );
      },
    );
    const repoMissing = new CatalogQueryRepository(
      makeQueryMock(makeResults(), (active) => {
        inTx = active;
      }),
      { timeoutMs: undefined },
      { checkObjectsAvailability: checkMissing } as never,
    );
    const detailMissing = await repoMissing.findAdminProduct('prod-1');
    expect(detailMissing?.imagenes).toEqual([
      {
        url: publicUrl,
        principal: true,
        posicion: 0,
        imageId,
        verified: false,
      },
    ]);
  });

  it('findVariant comprueba disponibilidad física fuera de la transacción y refleja image_verified/imageVerified', async () => {
    const objectPath =
      'products/0123456789abcdef/22222222-2222-4222-8222-222222222222.png';
    const publicUrl = `https://assets.local.test/catalog/${objectPath}`;
    const imageId = '22222222-2222-4222-8222-222222222222';
    const makeResults = () => [
      [
        {
          product_id: 'prod-1',
          variant_id: 'var-1',
          sku: 'SKU-VAR-1',
          status: 'INACTIVA',
          catalog_version: 2n,
        },
      ],
      [],
      [{ variant_id: 'var-1', url: publicUrl }],
      [
        {
          id: imageId,
          variant_id: 'var-1',
          public_url: publicUrl,
          object_path: objectPath,
        },
      ],
      [],
    ];
    let inTx = false;
    const repoPresent = new CatalogQueryRepository(
      makeQueryMock(makeResults(), (active) => {
        inTx = active;
      }),
      { timeoutMs: undefined },
      {
        checkObjectsAvailability: vi.fn(
          async (
            rows: ReadonlyArray<{
              id?: string | null;
              object_path: string;
              public_url: string;
            }>,
          ) => {
            expect(inTx).toBe(false);
            return new Map(
              rows.map((r) => [
                `${r.id ?? ''}\0${r.object_path}\0${r.public_url}`,
                true,
              ]),
            );
          },
        ),
      } as never,
    );
    const present = await repoPresent.findVariant('prod-1', 'var-1');
    expect(present?.image_verified).toBe(true);
    expect(present?.imageVerified).toBe(true);

    const repoMissing = new CatalogQueryRepository(
      makeQueryMock(makeResults(), (active) => {
        inTx = active;
      }),
      { timeoutMs: undefined },
      {
        checkObjectsAvailability: vi.fn(
          async (
            rows: ReadonlyArray<{
              id?: string | null;
              object_path: string;
              public_url: string;
            }>,
          ) => {
            expect(inTx).toBe(false);
            return new Map(
              rows.map((r) => [
                `${r.id ?? ''}\0${r.object_path}\0${r.public_url}`,
                false,
              ]),
            );
          },
        ),
      } as never,
    );
    const missing = await repoMissing.findVariant('prod-1', 'var-1');
    expect(missing?.image_verified).toBe(false);
    expect(missing?.imageVerified).toBe(false);
  });
});
