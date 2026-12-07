import { CatalogMutationService } from './catalog-mutation.service.js';

describe('Catalog mutation contract boundaries', () => {
  const transactions = { run: vi.fn() };
  const service = new CatalogMutationService(
    transactions as never,
    {} as never,
    {} as never,
  );
  beforeEach(() => vi.clearAllMocks());
  it('does not persist a product using an invented currency or slug policy', async () => {
    await expect(
      service.createProduct(
        {
          nombre: 'Fixture',
          descripcion: 'Draft',
          categoriaId: 'cat',
          tipoProductoId: 'type',
          marcaId: 'brand',
          skuBase: '0000123',
          tieneVariantes: false,
          precioBaseInicial: 10,
        },
        {
          authorization: 'Bearer fixture',
          correlationId: '00000000-0000-4000-8000-000000000001',
        },
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(transactions.run).not.toHaveBeenCalled();
  });
  it('rejects changes to commercial identity before opening a transaction', async () => {
    await expect(
      service.update(
        'p',
        undefined,
        { skuBase: 'other' },
        {
          authorization: 'Bearer fixture',
          correlationId: '00000000-0000-4000-8000-000000000001',
        },
      ),
    ).rejects.toMatchObject({
      status: 409,
      response: { code: 'CAMBIO_ESTRUCTURAL_NO_PERMITIDO' },
    });
    expect(transactions.run).not.toHaveBeenCalled();
  });
});

describe('CatalogMutationService P0 managed image enforcement (G6-18)', () => {
  const validProductId = '11111111-1111-4111-8111-111111111111';
  const validImageId = '22222222-2222-4222-8222-222222222222';
  const actor = {
    authorization: 'Bearer fixture',
    correlationId: '00000000-0000-4000-8000-000000000001',
    subject: 'gestor-1',
  };

  function makeAggregate(
    overrides: Partial<{
      estado: 'BORRADOR' | 'ACTIVO' | 'INACTIVO';
      tiene_variantes: boolean;
      images: Array<{
        url: string;
        position: number;
        imageId?: string | null;
        verified?: boolean;
      }>;
      children: unknown[];
      checks: Array<{
        dependency: 'PRICING' | 'INVENTORY';
        sku: string;
        state: 'COMPLETED' | 'PENDING';
      }>;
    }> = {},
  ) {
    return {
      id: validProductId,
      nombre: 'Producto Auditado',
      descripcion: 'Descripcion completa',
      categoria_id: 'cat-1',
      tipo_producto_id: 'type-1',
      marca_id: 'brand-1',
      sku_base: 'SKU-P0-01',
      slug: 'producto-auditado',
      estado: overrides.estado ?? 'BORRADOR',
      tiene_variantes: overrides.tiene_variantes ?? false,
      precio_base_inicial: '29.90',
      moneda: 'PEN',
      es_activo: true,
      es_vendible: true,
      es_inventariable: true,
      es_comprable: true,
      catalog_version: 1n,
      profile: {
        pesoKg: 1,
        alto: 10,
        ancho: 10,
        largo: 10,
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      },
      attributes: [],
      images: overrides.images ?? [
        { url: 'https://legacy.external.example/old.png', position: 0 },
      ],
      children: overrides.children ?? [],
      checks: overrides.checks ?? [
        { dependency: 'PRICING', sku: 'SKU-P0-01', state: 'COMPLETED' },
        { dependency: 'INVENTORY', sku: 'SKU-P0-01', state: 'COMPLETED' },
      ],
    };
  }

  function makeService(
    managedImages: Record<string, unknown>,
    initialAggregate = makeAggregate(),
  ) {
    let current = initialAggregate;
    const tx = {
      execute: vi.fn(async () => ({ rows: [] })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn(async () => []),
          })),
        })),
      })),
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          returning: vi.fn(async () => [current]),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(() => ({
            returning: vi.fn(async () => {
              if (typeof patch.estado === 'string') {
                current = {
                  ...current,
                  estado: patch.estado as 'BORRADOR' | 'ACTIVO' | 'INACTIVO',
                };
              }
              return [current];
            }),
          })),
        })),
      })),
    };
    const repository = {
      lockProduct: vi.fn(async () => current),
      insertProduct: vi.fn(
        async (_tx: unknown, row: Record<string, unknown>) => ({
          ...current,
          ...row,
        }),
      ),
      aggregate: vi.fn(async () => current),
      updateProduct: vi.fn(
        async (_tx: unknown, _id: string, patch: Record<string, unknown>) => {
          if (typeof patch.estado === 'string') {
            current = {
              ...current,
              estado: patch.estado as 'BORRADOR' | 'ACTIVO' | 'INACTIVO',
            };
          }
          return current;
        },
      ),
      replaceProductCollections: vi.fn(
        async (
          _tx: unknown,
          _id: string,
          input: { imagenes?: Array<{ url: string; principal?: boolean }> },
        ) => {
          if (input.imagenes) {
            current = {
              ...current,
              images: input.imagenes.map((img, position) => ({
                url: img.url,
                position,
              })),
            };
          }
        },
      ),
      insertActivationCheck: vi.fn(async () => undefined),
      insertOutboxMessage: vi.fn(async () => undefined),
      recordHistory: vi.fn(async () => undefined),
      replaceVariantCollections: vi.fn(async () => undefined),
      replaceProfile: vi.fn(async () => undefined),
    };
    const masters = {
      checkAll: vi.fn(async () => undefined),
      masters: vi.fn(async () => undefined),
      attributes: vi.fn(async () => []),
    };
    const creationPolicy = {
      resolve: vi.fn(async () => ({ slug: 'slug-test', moneda: 'PEN' })),
    };
    const transactions = {
      run: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
    };
    const service = new CatalogMutationService(
      transactions as never,
      repository as never,
      masters as never,
      creationPolicy as never,
      { timeoutMs: 30_000, staleAfterMs: 300_000 } as never,
      managedImages as never,
    );
    return { service, tx, repository };
  }

  it('rechaza crear producto con URL externa nueva sin imageId administrado (422 IMAGEN_INVALIDA)', async () => {
    const managedImages = {
      resolveProductImages: vi.fn(async () => {
        const err = new Error('IMAGEN_INVALIDA') as Error & {
          status: number;
          response: unknown;
        };
        err.status = 422;
        err.response = { code: 'IMAGEN_INVALIDA' };
        throw err;
      }),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(
        async () => new Map<string, boolean>(),
      ),
      areImagesVerified: vi.fn(async () => false),
    };
    const { service } = makeService(managedImages);
    await expect(
      service.createProduct(
        {
          nombre: 'Nuevo',
          descripcion: 'Con URL externa',
          categoriaId: 'cat-1',
          tipoProductoId: 'type-1',
          marcaId: 'brand-1',
          skuBase: 'SKU-NEW-01',
          tieneVariantes: false,
          precioBaseInicial: 19,
          imagenes: [
            { url: 'https://evil.example/external.png', principal: true },
          ],
        },
        actor,
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });
    expect(managedImages.resolveProductImages).toHaveBeenCalledWith(
      expect.anything(),
      'gestor-1',
      expect.any(String),
      [
        {
          url: 'https://evil.example/external.png',
          imageId: undefined,
          principal: true,
        },
      ],
    );
  });

  it('permite editar borrador historico conservando su URL existente sin bloquear compatibilidad', async () => {
    const existingUrl = 'https://legacy.external.example/old.png';
    const managedImages = {
      resolveProductImages: vi.fn(
        async (
          _tx: unknown,
          _actorSub: string | undefined,
          _productId: string,
          images: ReadonlyArray<{
            url?: string;
            imageId?: string;
            principal: boolean;
          }>,
          existingUrls?: ReadonlySet<string>,
        ) => {
          expect(existingUrls?.has(existingUrl)).toBe(true);
          return images.map((item) => ({
            url: item.url ?? '',
            principal: item.principal,
          }));
        },
      ),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(
        async () => new Map<string, boolean>(),
      ),
      areImagesVerified: vi.fn(async () => false),
    };
    const { service, repository } = makeService(
      managedImages,
      makeAggregate({ images: [{ url: existingUrl, position: 0 }] }),
    );
    await expect(
      service.update(
        validProductId,
        undefined,
        {
          catalogVersion: 1,
          nombre: 'Producto Historico Editado',
          imagenes: [{ url: existingUrl, principal: true }],
        },
        actor,
      ),
    ).resolves.toBeDefined();
    expect(repository.replaceProductCollections).toHaveBeenCalledTimes(1);
  });

  it('bloquea activar producto con URL historica sin registro administrado (elimina bypass isUri)', async () => {
    const managedImages = {
      resolveProductImages: vi.fn(),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(
        async () => new Map<string, boolean>(),
      ),
      areImagesVerified: vi.fn(async () => false),
    };
    const { service, tx } = makeService(
      managedImages,
      makeAggregate({
        estado: 'BORRADOR',
        images: [
          { url: 'https://legacy.external.example/old.png', position: 0 },
        ],
      }),
    );
    await expect(
      service.state(
        validProductId,
        undefined,
        'activate',
        { catalogVersion: 1 },
        actor,
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'DATOS_INCOMPLETOS' },
    });
    expect(managedImages.areImagesVerified).toHaveBeenCalledWith(
      expect.anything(),
      { productId: validProductId },
      ['https://legacy.external.example/old.png'],
      new Map(),
    );
    expect(tx.update).not.toHaveBeenCalled();
  });

  it('rechaza activar borrador con URL externa cuando falta migración 0006 y la configuración de Storage está incompleta', async () => {
    const { CatalogImageService } = await import('./catalog-image.service.js');
    const { CatalogImageStorageService } =
      await import('./catalog-image-storage.service.js');
    const savedEnv = { ...process.env };
    delete process.env.CATALOG_MANAGED_IMAGES_REQUIRED;
    delete process.env.CATALOG_IMAGE_LOCAL_DIR;
    delete process.env.CATALOG_IMAGE_PUBLIC_BASE_URL;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    try {
      const realImageService = new CatalogImageService(
        {
          run: async (work: (tx: unknown) => Promise<unknown>) =>
            work({ execute: async () => ({ rows: [{ present: null }] }) }),
        } as never,
        new CatalogImageStorageService(),
      );
      const { service, tx } = makeService(
        realImageService as never,
        makeAggregate({
          estado: 'BORRADOR',
          images: [
            { url: 'https://legacy.external.example/old.png', position: 0 },
          ],
        }),
      );
      tx.execute.mockResolvedValueOnce({ rows: [{ present: null }] });

      await expect(
        service.state(
          validProductId,
          undefined,
          'activate',
          { catalogVersion: 1 },
          actor,
        ),
      ).rejects.toMatchObject({
        status: 422,
        response: { code: 'DATOS_INCOMPLETOS' },
      });
      expect(tx.update).not.toHaveBeenCalled();
    } finally {
      process.env = savedEnv;
    }
  });

  it('permite activar producto cuando areImagesVerified acredita imagen administrada ASOCIADA', async () => {
    const managedUrl = `https://assets.local.test/catalog/products/abc/${validImageId}.png`;
    const managedImages = {
      resolveProductImages: vi.fn(),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(
        async () => new Map<string, boolean>(),
      ),
      areImagesVerified: vi.fn(async () => true),
    };
    const { service, tx } = makeService(
      managedImages,
      makeAggregate({
        estado: 'BORRADOR',
        images: [
          {
            url: managedUrl,
            position: 0,
            imageId: validImageId,
            verified: true,
          },
        ],
      }),
    );
    await expect(
      service.state(
        validProductId,
        undefined,
        'activate',
        { catalogVersion: 1 },
        actor,
      ),
    ).resolves.toMatchObject({
      product_id: validProductId,
      status: 'ACTIVO',
      images_metadata: [
        { url: managedUrl, image_id: validImageId, verified: true },
      ],
    });
    expect(tx.update).toHaveBeenCalledTimes(1);
  });

  it('permite editar producto y variante ACTIVOS históricos con imagen previa sin recibo tras 0006 (P0-1)', async () => {
    const legacyProductUrl = 'https://legacy.external.example/prod.png';
    const legacyVariantUrl = 'https://legacy.external.example/var.png';
    const variantId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const managedImages = {
      resolveProductImages: vi.fn(
        async (
          _tx: unknown,
          _actorSub: string | undefined,
          _productId: string,
          images: ReadonlyArray<{ url?: string; principal: boolean }>,
          existingUrls?: ReadonlySet<string>,
        ) => {
          expect(existingUrls?.has(legacyProductUrl)).toBe(true);
          return images.map((item) => ({
            url: item.url ?? '',
            principal: item.principal,
          }));
        },
      ),
      resolveVariantImage: vi.fn(
        async (
          _tx: unknown,
          _actorSub: string | undefined,
          _productId: string,
          _variantId: string,
          input: { imagenUrl?: string },
          existingUrls?: ReadonlySet<string>,
        ) => {
          expect(existingUrls?.has(legacyVariantUrl)).toBe(true);
          return input.imagenUrl;
        },
      ),
      checkAssociatedAvailability: vi.fn(
        async () => new Map<string, boolean>(),
      ),
      areImagesVerified: vi.fn(async () => false),
    };

    const historicalAggregate = makeAggregate({
      estado: 'ACTIVO',
      tiene_variantes: true,
      images: [{ url: legacyProductUrl, position: 0 }],
      children: [
        {
          id: variantId,
          product_id: validProductId,
          sku: 'SKU-HIST-V1',
          identifying_key: { c1: 'Rojo' },
          estado: 'ACTIVA',
          catalog_version: 2n,
          images: [{ url: legacyVariantUrl, position: 0 }],
          attributes: [
            {
              caracteristica_id: 'c1',
              nombre_snapshot: 'Color',
              valor_id: 'v1',
              valor: 'Rojo',
              es_identificador: true,
            },
          ],
          profile: {
            pesoKg: 1,
            largo: 10,
            ancho: 10,
            alto: 10,
            updatedAt: new Date('2026-01-01T00:00:00Z'),
          },
        },
      ],
      checks: [
        {
          dependency: 'PRICING',
          sku: 'SKU-P0-01',
          state: 'COMPLETED',
        },
        {
          dependency: 'INVENTORY',
          sku: 'SKU-HIST-V1',
          state: 'COMPLETED',
        },
      ],
    });

    const { service } = makeService(managedImages, historicalAggregate);

    await expect(
      service.update(
        validProductId,
        undefined,
        { catalogVersion: 1, nombre: 'Producto Activo Histórico Editado' },
        actor,
      ),
    ).resolves.toMatchObject({ product_id: validProductId, status: 'ACTIVO' });

    await expect(
      service.update(
        validProductId,
        variantId,
        { catalogVersion: 2, imagenUrl: legacyVariantUrl },
        actor,
      ),
    ).resolves.toMatchObject({ variant_id: variantId, status: 'ACTIVA' });

    expect(managedImages.areImagesVerified).not.toHaveBeenCalled();

    // Idempotente sobre estados ya ACTIVOS históricos no debe fallar ni exigir 0006
    await expect(
      service.state(
        validProductId,
        undefined,
        'activate',
        { catalogVersion: 1 },
        actor,
      ),
    ).resolves.toMatchObject({ product_id: validProductId, status: 'ACTIVO' });
    await expect(
      service.state(validProductId, variantId, 'activate', {}, actor),
    ).resolves.toMatchObject({ variant_id: variantId, status: 'ACTIVA' });
  });

  it('update() en producto ACTIVO prepara imageAvailability fuera de la transacción y rechaza si el objeto falta físicamente', async () => {
    const objectPath = `products/0123456789abcdef/${validImageId}.png`;
    const managedUrl = `https://assets.local.test/catalog/${objectPath}`;
    const key = `${validImageId}\0${objectPath}\0${managedUrl}`;
    let inTx = false;
    const availability = new Map<string, boolean>([[key, false]]);
    const managedImages = {
      resolveProductImages: vi.fn(),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(async () => {
        expect(inTx).toBe(false);
        return availability;
      }),
      areImagesVerified: vi.fn(
        async (
          _tx: unknown,
          _scope: unknown,
          _urls: readonly string[],
          map?: ReadonlyMap<string, boolean>,
        ) => map?.get(key) === true,
      ),
    };
    const activeManaged = makeAggregate({
      estado: 'ACTIVO',
      images: [
        {
          url: managedUrl,
          position: 0,
          imageId: validImageId,
          verified: true,
        },
      ],
    });
    const { service } = makeService(managedImages, activeManaged);
    // Intercept transaction boundary
    const transactions = (
      service as unknown as {
        transactions: {
          run: (fn: (t: unknown) => Promise<unknown>) => Promise<unknown>;
        };
      }
    ).transactions;
    const origRun = transactions.run;
    transactions.run = vi.fn(async (fn) => {
      inTx = true;
      try {
        return await origRun(fn);
      } finally {
        inTx = false;
      }
    });

    await expect(
      service.update(
        validProductId,
        undefined,
        { catalogVersion: 1, nombre: 'Edición con imagen borrada' },
        actor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDACION' },
    });
    expect(managedImages.checkAssociatedAvailability).toHaveBeenCalledTimes(1);
    expect(managedImages.areImagesVerified).toHaveBeenCalledWith(
      expect.anything(),
      { productId: validProductId },
      [managedUrl],
      availability,
    );

    // Con el objeto físico disponible, la misma edición es aceptada.
    availability.set(key, true);
    await expect(
      service.update(
        validProductId,
        undefined,
        { catalogVersion: 1, nombre: 'Edición con imagen disponible' },
        actor,
      ),
    ).resolves.toMatchObject({ product_id: validProductId, status: 'ACTIVO' });
  });

  it('update() en variante ACTIVA prepara imageAvailability fuera de la transacción y rechaza si el objeto falta físicamente', async () => {
    const variantId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const parentImgId = '22222222-2222-4222-8222-222222222222';
    const variantImgId = '33333333-3333-4333-8333-333333333333';
    const parentPath = `products/0123456789abcdef/${parentImgId}.png`;
    const variantPath = `products/0123456789abcdef/${variantImgId}.png`;
    const parentUrl = `https://assets.local.test/catalog/${parentPath}`;
    const variantUrl = `https://assets.local.test/catalog/${variantPath}`;
    const parentKey = `${parentImgId}\0${parentPath}\0${parentUrl}`;
    const variantKey = `${variantImgId}\0${variantPath}\0${variantUrl}`;
    const availability = new Map<string, boolean>([
      [parentKey, true],
      [variantKey, false],
    ]);
    const managedImages = {
      resolveProductImages: vi.fn(),
      resolveVariantImage: vi.fn(),
      checkAssociatedAvailability: vi.fn(async () => availability),
      areImagesVerified: vi.fn(
        async (
          _tx: unknown,
          scope: { productId: string; variantId?: string | null },
          _urls: readonly string[],
          map?: ReadonlyMap<string, boolean>,
        ) =>
          scope.variantId
            ? map?.get(variantKey) === true
            : map?.get(parentKey) === true,
      ),
    };
    const variantAggregate = makeAggregate({
      estado: 'ACTIVO',
      tiene_variantes: true,
      images: [
        { url: parentUrl, position: 0, imageId: parentImgId, verified: true },
      ],
      children: [
        {
          id: variantId,
          product_id: validProductId,
          sku: 'SKU-VAR-ACTIVA',
          identifying_key: { c1: 'Azul' },
          estado: 'ACTIVA',
          catalog_version: 2n,
          images: [
            {
              url: variantUrl,
              position: 0,
              imageId: variantImgId,
              verified: true,
            },
          ],
          attributes: [
            {
              caracteristica_id: 'c1',
              nombre_snapshot: 'Color',
              valor_id: 'v1',
              valor: 'Azul',
              es_identificador: true,
            },
          ],
          profile: {
            pesoKg: 1,
            largo: 10,
            ancho: 10,
            alto: 10,
            updatedAt: new Date('2026-01-01T00:00:00Z'),
          },
        },
      ],
      checks: [
        { dependency: 'PRICING', sku: 'SKU-P0-01', state: 'COMPLETED' },
        { dependency: 'INVENTORY', sku: 'SKU-VAR-ACTIVA', state: 'COMPLETED' },
      ],
    });
    const { service } = makeService(managedImages, variantAggregate);
    await expect(
      service.update(
        validProductId,
        variantId,
        {
          catalogVersion: 2,
          perfilFisico: {
            pesoKg: 2,
            dimensionesCm: { largo: 12, ancho: 12, alto: 12 },
          },
        },
        actor,
      ),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'VALIDACION' },
    });

    availability.set(variantKey, true);
    await expect(
      service.update(
        validProductId,
        variantId,
        {
          catalogVersion: 2,
          perfilFisico: {
            pesoKg: 2,
            dimensionesCm: { largo: 12, ancho: 12, alto: 12 },
          },
        },
        actor,
      ),
    ).resolves.toMatchObject({ variant_id: variantId, status: 'ACTIVA' });
  });
});
