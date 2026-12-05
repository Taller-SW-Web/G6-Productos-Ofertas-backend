import { describe, expect, it, vi } from 'vitest';
import { prepareBulkUpload } from '../../bulk-svc/src/bulk-import.service.js';
import {
  createBulkTemplateCsv,
  parseBulkTemplate,
} from '../../bulk-svc/src/domain/bulk-template-v2.js';
import { CatalogImageService } from './catalog-image.service.js';
import type { CatalogImageStorageService } from './catalog-image-storage.service.js';
import type { CatalogTransactionManager } from './catalog-transaction.js';
import { CatalogMutationService } from './catalog-mutation.service.js';
import type { PostgresCatalogWriteRepository } from './postgres-catalog-write.repository.js';
import type { CatalogMasterClient } from './catalog-master-client.js';

describe('Bulk v2 con imágenes gestionadas en Catálogo (P0-2)', () => {
  const actorA = '11111111-1111-4111-8111-111111111111';
  const actorB = '22222222-2222-4222-8222-222222222222';
  const catId = 'aaaa1111-1111-4111-8111-111111111111';
  const brandId = 'bbbb2222-2222-4222-8222-222222222222';
  const typeId = 'cccc3333-3333-4333-8333-333333333333';
  const canonicalSimpleUrl =
    'https://storage.local/catalog-products/products/actor-a/simple.png';
  const canonicalVariantUrl =
    'https://storage.local/catalog-products/products/actor-a/variant.png';

  function createManagedImageEnv() {
    const receipts = new Map<
      string,
      {
        id: string;
        public_url: string;
        actor_sub: string;
        status: string;
        product_id: string | null;
        variant_id: string | null;
        associated_at: Date | null;
      }
    >([
      [
        canonicalSimpleUrl,
        {
          id: '44444444-4444-4444-8444-444444444441',
          public_url: canonicalSimpleUrl,
          actor_sub: actorA,
          status: 'PENDIENTE',
          product_id: null,
          variant_id: null,
          associated_at: null,
        },
      ],
      [
        canonicalVariantUrl,
        {
          id: '44444444-4444-4444-8444-444444444442',
          public_url: canonicalVariantUrl,
          actor_sub: actorA,
          status: 'PENDIENTE',
          product_id: null,
          variant_id: null,
          associated_at: null,
        },
      ],
    ]);

    let updateTargetId: string | null = null;
    const tx = {
      execute: vi.fn(async () => ({
        rows: [{ present: 'catalog.catalog_managed_images' }],
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => {
            const matches = updateTargetId
              ? [...receipts.values()].filter(
                  (r) => r.public_url === updateTargetId,
                )
              : [...receipts.values()];
            return Object.assign(Promise.resolve([]), {
              limit: vi.fn(() =>
                Object.assign(Promise.resolve([]), {
                  for: vi.fn(async () => matches),
                }),
              ),
              for: vi.fn(async () => matches),
            });
          }),
        })),
      })),
      update: vi.fn(() => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn(async () => {
            if (updateTargetId && receipts.has(updateTargetId)) {
              const current = receipts.get(updateTargetId)!;
              receipts.set(updateTargetId, {
                ...current,
                status: String(patch.status ?? current.status),
                product_id:
                  (patch.product_id as string | null) ?? current.product_id,
                variant_id:
                  patch.variant_id !== undefined
                    ? (patch.variant_id as string | null)
                    : current.variant_id,
                associated_at:
                  (patch.associated_at as Date | null) ?? current.associated_at,
              });
            }
          }),
        })),
      })),
    };

    return {
      receipts,
      setLookupUrl(url: string) {
        updateTargetId = url;
      },
      tx,
      imageService: new CatalogImageService(
        { run: vi.fn() } as unknown as CatalogTransactionManager,
        {} as CatalogImageStorageService,
      ),
    };
  }

  it('asocia recibos PENDIENTE de producto simple y variante en Bulk ALTA cuando el actor coincide y rechaza URL externa o actor ajeno', async () => {
    const header = createBulkTemplateCsv().toString('utf8').trim();
    const csv = [
      header,
      `ALTA,,,BULK-SIMPLE,,Producto Simple Bulk,Descripcion,${catId},${brandId},${typeId},false,25.00,[],,${canonicalSimpleUrl},0`,
      `ALTA,,,BULK-VAR,BULK-VAR-ROJO,Producto Var Bulk,Descripcion,${catId},${brandId},${typeId},true,35.00,[],"{""identificadores"":[{""caracteristica_id"":""dddd4444-4444-4444-8444-444444444444"",""nombre"":""Color"",""valor_id"":null,""valor"":""Rojo""}],""no_identificadores"":[]}",${canonicalVariantUrl},0`,
    ].join('\r\n');

    const prepared = prepareBulkUpload(
      parseBulkTemplate(Buffer.from(csv, 'utf8'), 'CSV'),
    );
    expect(prepared.rows).toHaveLength(2);

    const simpleIntent = {
      ...prepared.rows[0]!.product,
      bulkOwnerSub: actorA,
    };
    const variantIntent = prepared.rows[1]!.variant!;
    expect(variantIntent.imagenUrl).toBe(canonicalVariantUrl);

    const env = createManagedImageEnv();
    const repository = {
      insertProduct: vi.fn(async (_tx, data) => ({
        ...data,
        catalog_version: 1n,
        updated_at: new Date(),
      })),
      insertVariant: vi.fn(async (_tx, data) => ({
        ...data,
        catalog_version: 1n,
        updated_at: new Date(),
      })),
      insertVariantAttribute: vi.fn(),
      insertIdentifyingCharacteristic: vi.fn(),
      replaceProductCollections: vi.fn(),
      replaceVariantCollections: vi.fn(),
      replaceProfile: vi.fn(),
      insertActivationCheck: vi.fn(),
      insertOutboxMessage: vi.fn(),
      aggregate: vi.fn(async (_tx, p) => ({
        ...p,
        images: [{ url: canonicalSimpleUrl, position: 0 }],
        attributes: [],
        profile: null,
        children: [
          {
            id: '55555555-5555-4555-8555-555555555555',
            product_id: p.id,
            sku: 'BULK-VAR-ROJO',
            identifying_key: { 'c-color': { valor: 'Rojo' } },
            estado: 'BORRADOR',
            catalog_version: 1n,
            images: [{ url: canonicalVariantUrl, position: 0 }],
            attributes: [],
            profile: null,
          },
        ],
        checks: [],
      })),
    } as unknown as PostgresCatalogWriteRepository;

    const masters = {
      masters: vi.fn(async () => ({ schemaVersion: 1 })),
      attributes: vi.fn(async () => []),
    } as unknown as CatalogMasterClient;

    const mutationService = new CatalogMutationService(
      {
        run: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(env.tx)),
      } as never,
      repository,
      masters,
      { resolve: vi.fn(async () => ({ slug: 'bulk-slug', moneda: 'USD' })) },
      { timeoutMs: 5000 },
      env.imageService,
    );

    // 1. Producto simple via Bulk (allowCanonicalPendingUrl=true, mismo actorA)
    env.setLookupUrl(canonicalSimpleUrl);
    await expect(
      mutationService.createProduct(simpleIntent, {
        authorization: 'Bearer bulk-internal',
        correlationId: '00000000-0000-4000-8000-000000000001',
        subject: actorA,
        allowCanonicalPendingUrl: true,
      }),
    ).resolves.toMatchObject({ sku_base: 'BULK-SIMPLE' });
    expect(env.receipts.get(canonicalSimpleUrl)?.status).toBe('ASOCIADA');
    expect(env.receipts.get(canonicalSimpleUrl)?.variant_id).toBeNull();

    // 2. Variante via Bulk (allowCanonicalPendingUrl=true, mismo actorA)
    env.setLookupUrl(canonicalVariantUrl);
    await expect(
      env.imageService.resolveVariantImage(
        env.tx as never,
        actorA,
        'prod-var-1',
        'var-1',
        { imagenUrl: String(variantIntent.imagenUrl) },
        new Set(),
        { allowCanonicalPendingUrl: true },
      ),
    ).resolves.toBe(canonicalVariantUrl);
    expect(env.receipts.get(canonicalVariantUrl)?.status).toBe('ASOCIADA');
    expect(env.receipts.get(canonicalVariantUrl)?.product_id).toBe(
      'prod-var-1',
    );
    expect(env.receipts.get(canonicalVariantUrl)?.variant_id).toBe('var-1');

    // 3. Actor diferente NO puede apropiarse del recibo ajeno ni pasando URL canónica
    const alienUrl = canonicalVariantUrl;
    env.receipts.get(alienUrl)!.status = 'PENDIENTE';
    env.receipts.get(alienUrl)!.product_id = null;
    env.receipts.get(alienUrl)!.variant_id = null;
    await expect(
      env.imageService.resolveVariantImage(
        env.tx as never,
        actorB,
        'prod-var-2',
        'var-2',
        { imagenUrl: alienUrl },
        new Set(),
        { allowCanonicalPendingUrl: true },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });

    // 4. URL externa arbitraria siempre es rechazada aunque allowCanonicalPendingUrl=true
    env.setLookupUrl('https://evil.example/external.png');
    await expect(
      env.imageService.resolveVariantImage(
        env.tx as never,
        actorA,
        'prod-var-2',
        'var-2',
        { imagenUrl: 'https://evil.example/external.png' },
        new Set(),
        { allowCanonicalPendingUrl: true },
      ),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'IMAGEN_INVALIDA' },
    });
  });
});
