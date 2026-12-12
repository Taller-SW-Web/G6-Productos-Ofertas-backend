import { currentTaxonomyValue } from './catalog-taxonomy-update.js';
import {
  Inject,
  HttpException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { Database, type CatalogTransaction } from './database.js';
import {
  activationChecks,
  catalogManagedImages,
  outbox,
  productAttributes,
  productImages,
  productIdentifyingCharacteristics,
  products,
  skuIdentity,
  skuPhysicalProfiles,
  variantAttributes,
  variantImages,
  variants,
} from './catalog.schema.js';
import type { Attribute, ProductQuery } from './commercial.types.js';
import type {
  AdminVariant,
  PhysicalSkuData,
  ProductPreparation,
  PreparationDependency,
  VariantPage,
} from './catalog-query.types.js';
import {
  activeAttempt,
  manualRetryAllowed,
  preparationTimeout,
  CATALOG_PREPARATION_CONFIG,
  type CatalogPreparationConfig,
  UnresolvedCatalogAttempt,
} from './catalog-messages.js';
import { catalogSkuContext, catalogSkuRecords } from './catalog-sku-query.js';
import {
  CatalogImageService,
  managedImageAvailabilityKey,
  type ManagedImageReference,
} from './catalog-image.service.js';

type VariantRow = {
  variant_id: string;
  sku: string;
  status: 'BORRADOR' | 'ACTIVA' | 'INACTIVA';
  catalog_version: bigint;
};

function recordValue(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function numericValues(values: (string | null)[]): number[] | null {
  const numbers = values.map((value) =>
    value === null ? Number.NaN : Number(value),
  );
  return numbers.every((value) => Number.isFinite(value) && value > 0)
    ? numbers
    : null;
}

function adminProductSummary(row: typeof products.$inferSelect) {
  const catalogVersion = Number(row.catalog_version);
  if (!Number.isSafeInteger(catalogVersion) || catalogVersion < 0)
    throw new ServiceUnavailableException();
  return {
    productId: row.id,
    catalogVersion,
    estado: row.estado,
    nombre: row.nombre,
    descripcion: row.descripcion,
    categoriaId: row.categoria_id,
    marcaId: row.marca_id,
    tipoProductoId: row.tipo_producto_id,
    skuBase: row.sku_base,
    slug: row.slug,
    tieneVariantes: row.tiene_variantes,
    publicadoAlgunaVez: row.publicado_alguna_vez,
    creadoEn: row.created_at.toISOString(),
    actualizadoEn: row.updated_at.toISOString(),
  };
}

@Injectable()
export class CatalogQueryRepository {
  constructor(
    private readonly database: Database,
    @Inject(CATALOG_PREPARATION_CONFIG)
    private readonly preparation: CatalogPreparationConfig = {
      timeoutMs: preparationTimeout(),
    },
    @Optional()
    private readonly managedImages?: CatalogImageService,
  ) {}

  resolveAdminSkus(skus: readonly string[]) {
    return this.database
      .read((db) =>
        db.transaction(
          async (tx) => {
            const rows = await catalogSkuRecords(tx, skus);
            const bySku = new Map(rows.map((row) => [row.sku, row]));
            return {
              items: skus.map((sku) => {
                const row = bySku.get(sku);
                if (!row)
                  return {
                    sku,
                    resultado: 'NO_ENCONTRADO' as const,
                    productId: null,
                    nombre: null,
                    productoPadre: null,
                    variante: null,
                    estado: null,
                    tipoProductoId: null,
                  };
                if (
                  row.productId === null ||
                  row.productName === null ||
                  row.productTypeId === null ||
                  row.productHasVariants === null ||
                  row.productStatus === null ||
                  (row.variantId !== null &&
                    (row.variantStatus === null || row.variantSku === null))
                )
                  throw new Error('CATALOG_SKU_IDENTITY_INCONSISTENT');
                const context = catalogSkuContext(row);
                const inactive =
                  row.productStatus === 'INACTIVO' ||
                  row.variantStatus === 'INACTIVA';
                return {
                  sku,
                  resultado: inactive
                    ? ('INACTIVO' as const)
                    : context.eligible
                      ? ('ELEGIBLE' as const)
                      : ('NO_ELEGIBLE' as const),
                  productId: row.productId,
                  nombre: row.productName,
                  productoPadre: {
                    productId: row.productId,
                    nombre: row.productName,
                    estado: row.productStatus,
                    tieneVariantes: row.productHasVariants,
                  },
                  variante: row.variantId
                    ? {
                        variantId: row.variantId,
                        sku: row.variantSku,
                        estado: row.variantStatus,
                      }
                    : null,
                  estado: row.variantId ? row.variantStatus : row.productStatus,
                  tipoProductoId: row.productTypeId,
                };
              }),
            };
          },
          { isolationLevel: 'repeatable read', accessMode: 'read only' },
        ),
      )
      .catch((error: unknown) => {
        if (error instanceof ServiceUnavailableException) throw error;
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      });
  }

  physicalData(skus: readonly string[]): Promise<{
    productos: PhysicalSkuData[];
    noEncontrados: string[];
  }> {
    return this.database
      .read((db) =>
        db.transaction(
          async (tx) => {
            const rows = await tx
              .select({
                sku: skuIdentity.sku,
                identityId: skuIdentity.id,
                variantId: skuIdentity.variant_id,
                productId: products.id,
                productHasVariants: products.tiene_variantes,
                productStatus: products.estado,
                variantStatus: variants.estado,
                weight: skuPhysicalProfiles.peso_kg,
                length: skuPhysicalProfiles.largo_cm,
                width: skuPhysicalProfiles.ancho_cm,
                height: skuPhysicalProfiles.alto_cm,
                profileUpdatedAt: skuPhysicalProfiles.updated_at,
              })
              .from(skuIdentity)
              .leftJoin(variants, eq(skuIdentity.variant_id, variants.id))
              .leftJoin(
                products,
                or(
                  eq(skuIdentity.product_id, products.id),
                  eq(variants.product_id, products.id),
                ),
              )
              .leftJoin(
                skuPhysicalProfiles,
                eq(skuIdentity.id, skuPhysicalProfiles.sku_identity_id),
              )
              .where(inArray(skuIdentity.sku, [...new Set(skus)]));
            const bySku = new Map(rows.map((row) => [row.sku, row]));
            // D-G2-02: an existing base with variants is not a physical unit.
            // Validate the whole batch before profiles, regardless of SKU order.
            const basesNoFisicas = [...new Set(skus)].filter((sku) => {
              const row = bySku.get(sku);
              return row?.productHasVariants && !row.variantId;
            });
            if (basesNoFisicas.length)
              throw new HttpException(
                {
                  code: 'SKU_INVALIDO',
                  details: { skusAfectados: basesNoFisicas },
                },
                422,
              );
            const productos: PhysicalSkuData[] = [];
            const noEncontrados: string[] = [];
            const skusAfectados: string[] = [];
            for (const sku of skus) {
              const row = bySku.get(sku);
              if (!row || !row.productId) {
                noEncontrados.push(sku);
                continue;
              }
              const estado = row.variantId
                ? row.variantStatus === 'ACTIVA'
                  ? ['ACTIVO', 'INACTIVO', 'BORRADOR'].includes(
                      row.productStatus ?? '',
                    )
                    ? (row.productStatus as PhysicalSkuData['estado'])
                    : undefined
                  : row.variantStatus === 'INACTIVA'
                    ? 'INACTIVO'
                    : row.variantStatus === 'BORRADOR'
                      ? 'BORRADOR'
                      : undefined
                : row.productStatus === 'ACTIVO'
                  ? 'ACTIVO'
                  : row.productStatus === 'INACTIVO'
                    ? 'INACTIVO'
                    : row.productStatus === 'BORRADOR'
                      ? 'BORRADOR'
                      : undefined;
              if (!estado) {
                throw new ServiceUnavailableException();
              }
              const values = numericValues([
                row.weight,
                row.length,
                row.width,
                row.height,
              ]);
              if (
                !values ||
                !(row.profileUpdatedAt instanceof Date) ||
                !Number.isFinite(row.profileUpdatedAt.getTime())
              ) {
                skusAfectados.push(sku);
                continue;
              }
              productos.push({
                sku,
                estado,
                pesoKg: values[0]!,
                dimensionesCm: {
                  largo: values[1]!,
                  ancho: values[2]!,
                  alto: values[3]!,
                },
                actualizadoEn: row.profileUpdatedAt.toISOString(),
              });
            }
            if (skusAfectados.length)
              throw new HttpException(
                {
                  code: 'DATOS_FISICOS_INCOMPLETOS',
                  details: { skusAfectados },
                },
                422,
              );
            return { productos, noEncontrados };
          },
          { isolationLevel: 'repeatable read', accessMode: 'read only' },
        ),
      )
      .catch((error: unknown) => {
        if (error instanceof HttpException && error.getStatus() === 422)
          throw error;
        throw new ServiceUnavailableException();
      });
  }

  listAdminProducts(query: ProductQuery) {
    const {
      pagina,
      tamanio,
      estado,
      tieneVariantes,
      categoriaId,
      marcaId,
      q,
      tipoProductoIdsIncluidos,
      tipoProductoIdsExcluidos,
    } = query;
    const pattern =
      q === undefined
        ? undefined
        : '%' +
          q.trim().replace(/[\\%_]/g, (character) => '\\' + character) +
          '%';
    const condition = and(
      estado === undefined ? undefined : eq(products.estado, estado),
      tieneVariantes === undefined
        ? undefined
        : eq(products.tiene_variantes, tieneVariantes),
      categoriaId === undefined
        ? undefined
        : eq(products.categoria_id, categoriaId),
      marcaId === undefined ? undefined : eq(products.marca_id, marcaId),
      tipoProductoIdsIncluidos?.length
        ? inArray(products.tipo_producto_id, [...tipoProductoIdsIncluidos])
        : undefined,
      tipoProductoIdsExcluidos?.length
        ? notInArray(products.tipo_producto_id, [...tipoProductoIdsExcluidos])
        : undefined,
      pattern === undefined
        ? undefined
        : or(
            sql`${products.nombre} ILIKE ${pattern}`,
            sql`${products.sku_base} ILIKE ${pattern}`,
          ),
    );
    return this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const [count] = await tx
            .select({ total: sql<number>`count(*)::integer` })
            .from(products)
            .where(condition);
          const rows = await tx
            .select()
            .from(products)
            .where(condition)
            .orderBy(asc(products.nombre), asc(products.id))
            .limit(tamanio)
            .offset((pagina - 1) * tamanio);
          const total = count?.total ?? 0;
          return {
            items: rows.map(adminProductSummary),
            meta: {
              pagina,
              tamanio,
              total,
              totalPaginas: Math.ceil(total / tamanio),
            },
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
  }

  async findAdminProduct(productId: string) {
    const snapshot = await this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const [product] = await tx
            .select()
            .from(products)
            .where(eq(products.id, productId));
          if (!product) return null;
          const structurallyEligible =
            product.estado === 'BORRADOR' &&
            !product.tiene_variantes &&
            product.publicado_alguna_vez === false;
          const [child] = structurallyEligible
            ? await tx
                .select({ id: variants.id })
                .from(variants)
                .where(eq(variants.product_id, product.id))
                .limit(1)
            : [];
          const rawImagenes = await tx
            .select({
              url: productImages.url,
              principal: productImages.principal,
              posicion: productImages.posicion,
            })
            .from(productImages)
            .where(eq(productImages.product_id, product.id))
            .orderBy(asc(productImages.posicion), asc(productImages.id));
          const managedTable = await tx.execute<{ present: string | null }>(
            sql`SELECT to_regclass('catalog.catalog_managed_images')::text AS present`,
          );
          const managedRows =
            managedTable.rows[0]?.present && rawImagenes.length
              ? await tx
                  .select({
                    id: catalogManagedImages.id,
                    public_url: catalogManagedImages.public_url,
                    object_path: catalogManagedImages.object_path,
                    status: catalogManagedImages.status,
                  })
                  .from(catalogManagedImages)
                  .where(
                    and(
                      eq(catalogManagedImages.product_id, product.id),
                      isNull(catalogManagedImages.variant_id),
                      eq(catalogManagedImages.status, 'ASOCIADA'),
                    ),
                  )
              : [];
          const atributos = await tx
            .select({
              caracteristicaId: productAttributes.caracteristica_id,
              nombre: productAttributes.nombre_snapshot,
              valorId: productAttributes.valor_id,
              valor: currentTaxonomyValue(productAttributes),
            })
            .from(productAttributes)
            .where(eq(productAttributes.product_id, product.id))
            .orderBy(asc(productAttributes.caracteristica_id));
          const identifying = await tx
            .select({ id: productIdentifyingCharacteristics.caracteristica_id })
            .from(productIdentifyingCharacteristics)
            .where(eq(productIdentifyingCharacteristics.product_id, product.id))
            .orderBy(asc(productIdentifyingCharacteristics.caracteristica_id));
          const [profile] = await tx
            .select({
              pesoKg: skuPhysicalProfiles.peso_kg,
              largo: skuPhysicalProfiles.largo_cm,
              ancho: skuPhysicalProfiles.ancho_cm,
              alto: skuPhysicalProfiles.alto_cm,
              actualizadoEn: skuPhysicalProfiles.updated_at,
            })
            .from(skuIdentity)
            .innerJoin(
              skuPhysicalProfiles,
              eq(skuPhysicalProfiles.sku_identity_id, skuIdentity.id),
            )
            .where(eq(skuIdentity.product_id, product.id));
          return {
            summary: adminProductSummary(product),
            elegibleCorreccionTipo: structurallyEligible && !child,
            rawImagenes,
            managedRows,
            atributos,
            caracteristicasIdentificadoras: identifying.map((row) => row.id),
            perfilFisico: profile
              ? {
                  pesoKg:
                    profile.pesoKg === null ? null : Number(profile.pesoKg),
                  dimensionesCm: {
                    largo:
                      profile.largo === null ? null : Number(profile.largo),
                    ancho:
                      profile.ancho === null ? null : Number(profile.ancho),
                    alto: profile.alto === null ? null : Number(profile.alto),
                  },
                  actualizadoEn: profile.actualizadoEn.toISOString(),
                }
              : null,
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
    if (!snapshot) return null;
    const managedByUrl = new Map(
      snapshot.managedRows.map((m) => [m.public_url, m]),
    );
    const matchedManaged = snapshot.rawImagenes.flatMap((img) => {
      const managed = managedByUrl.get(img.url);
      return managed ? [managed] : [];
    });
    const availability =
      matchedManaged.length && this.managedImages
        ? await this.managedImages.checkObjectsAvailability(matchedManaged)
        : new Map<string, boolean>();
    const imagenes = snapshot.rawImagenes.map((img) => {
      const managed = managedByUrl.get(img.url);
      return {
        ...img,
        imageId: managed?.id ?? null,
        verified:
          Boolean(managed) &&
          availability.get(managedImageAvailabilityKey(managed!)) === true,
      };
    });
    return {
      ...snapshot.summary,
      elegibleCorreccionTipo: snapshot.elegibleCorreccionTipo,
      imagenes,
      atributos: snapshot.atributos,
      caracteristicasIdentificadoras: snapshot.caracteristicasIdentificadoras,
      perfilFisico: snapshot.perfilFisico,
    };
  }

  exportVariantIdentities(
    productIds: string[],
    page: number,
    size: number,
    includeAllStates = false,
  ) {
    const selected = and(
      inArray(variants.product_id, productIds),
      eq(products.tiene_variantes, true),
      ...(includeAllStates
        ? []
        : [eq(variants.estado, 'ACTIVA'), eq(products.estado, 'ACTIVO')]),
    );
    return this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const [count] = await tx
            .select({ total: sql<number>`count(*)::integer` })
            .from(variants)
            .innerJoin(products, eq(products.id, variants.product_id))
            .where(selected);
          const items = await tx
            .select({ product_id: variants.product_id, sku: variants.sku })
            .from(variants)
            .innerJoin(products, eq(products.id, variants.product_id))
            .where(selected)
            .orderBy(asc(variants.product_id), asc(variants.id))
            .limit(size)
            .offset((page - 1) * size);
          return {
            items,
            meta: { pagina: page, tamanio: size, total: count?.total ?? 0 },
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
  }

  async listVariants(
    productId: string,
    page: number,
    pageSize: number,
    status?: 'BORRADOR' | 'ACTIVA' | 'INACTIVA',
    commercialOnly = false,
  ): Promise<VariantPage | null> {
    const snapshot = await this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const [product] = await tx
            .select({ id: products.id, estado: products.estado })
            .from(products)
            .where(sql`${products.id}::text = ${productId}`)
            .limit(1);
          if (!product || (commercialOnly && product.estado !== 'ACTIVO'))
            return null;
          const condition = and(
            eq(variants.product_id, product.id),
            commercialOnly
              ? and(
                  eq(variants.estado, 'ACTIVA'),
                  status ? eq(variants.estado, status) : undefined,
                )
              : status
                ? eq(variants.estado, status)
                : undefined,
          );
          const [count] = await tx
            .select({ total: sql<number>`count(*)::integer` })
            .from(variants)
            .where(condition);
          const rows = await tx
            .select({
              variant_id: variants.id,
              sku: variants.sku,
              status: variants.estado,
              catalog_version: variants.catalog_version,
            })
            .from(variants)
            .where(condition)
            .orderBy(asc(variants.id))
            .limit(pageSize)
            .offset((page - 1) * pageSize);
          const total = count?.total ?? 0;
          const hydrated = await this.adminVariantsSnapshot(
            tx,
            product.id,
            rows,
            !commercialOnly,
          );
          return {
            hydrated,
            meta: {
              pagina: page,
              tamanio: pageSize,
              total,
              totalPaginas: total === 0 ? 0 : Math.ceil(total / pageSize),
            },
          };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
    if (!snapshot) return null;
    const items = await this.materializeAdminVariants(
      snapshot.hydrated,
      commercialOnly,
    );
    return {
      items,
      meta: snapshot.meta,
    };
  }

  async findVariant(
    productId: string,
    variantId: string,
  ): Promise<AdminVariant | null> {
    const snapshot = await this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const [row] = await tx
            .select({
              product_id: products.id,
              variant_id: variants.id,
              sku: variants.sku,
              status: variants.estado,
              catalog_version: variants.catalog_version,
            })
            .from(variants)
            .innerJoin(products, eq(variants.product_id, products.id))
            .where(
              and(
                sql`${products.id}::text = ${productId}`,
                sql`${variants.id}::text = ${variantId}`,
              ),
            )
            .limit(1);
          if (!row) return null;
          return this.adminVariantsSnapshot(tx, row.product_id, [row], true);
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
    if (!snapshot) return null;
    const items = await this.materializeAdminVariants(snapshot, false);
    return items[0] ?? null;
  }

  private async adminVariantsSnapshot(
    tx: CatalogTransaction,
    productId: string,
    rows: VariantRow[],
    includeManaged: boolean,
  ): Promise<{
    entries: Array<{
      item: Omit<AdminVariant, 'image_verified' | 'imageVerified'>;
      imageRefs: Array<{ url: string; managed?: ManagedImageReference }>;
    }>;
    matchedManaged: ManagedImageReference[];
  }> {
    if (!rows.length) return { entries: [], matchedManaged: [] };
    const ids = rows.map((row) => row.variant_id);
    const values = await tx
      .select({
        variant_id: variantAttributes.variant_id,
        caracteristica_id: variantAttributes.caracteristica_id,
        nombre: variantAttributes.nombre_snapshot,
        valor_id: variantAttributes.valor_id,
        valor: currentTaxonomyValue(variantAttributes),
        identifying: variantAttributes.es_identificador,
      })
      .from(variantAttributes)
      .where(inArray(variantAttributes.variant_id, ids))
      .orderBy(
        asc(variantAttributes.variant_id),
        asc(variantAttributes.caracteristica_id),
      );
    const images = await tx
      .select({ variant_id: variantImages.variant_id, url: variantImages.url })
      .from(variantImages)
      .where(inArray(variantImages.variant_id, ids))
      .orderBy(
        asc(variantImages.variant_id),
        asc(variantImages.posicion),
        asc(variantImages.id),
      );
    const managedTable =
      includeManaged && typeof tx.execute === 'function'
        ? await tx.execute<{ present: string | null }>(
            sql`SELECT to_regclass('catalog.catalog_managed_images')::text AS present`,
          )
        : { rows: [] };
    const managedVariantRows = managedTable.rows[0]?.present
      ? await tx
          .select({
            id: catalogManagedImages.id,
            variant_id: catalogManagedImages.variant_id,
            public_url: catalogManagedImages.public_url,
            object_path: catalogManagedImages.object_path,
          })
          .from(catalogManagedImages)
          .where(
            and(
              eq(catalogManagedImages.product_id, productId),
              inArray(catalogManagedImages.variant_id, ids),
              eq(catalogManagedImages.status, 'ASOCIADA'),
            ),
          )
      : [];
    const managedByVariantUrl = new Map<string, ManagedImageReference>(
      managedVariantRows.map((m) => [
        `${m.variant_id}:${m.public_url}`,
        {
          id: m.id,
          object_path: m.object_path,
          public_url: m.public_url,
        },
      ]),
    );
    const profiles = await tx
      .select({
        variantId: skuIdentity.variant_id,
        weight: skuPhysicalProfiles.peso_kg,
        length: skuPhysicalProfiles.largo_cm,
        width: skuPhysicalProfiles.ancho_cm,
        height: skuPhysicalProfiles.alto_cm,
        updatedAt: skuPhysicalProfiles.updated_at,
      })
      .from(skuIdentity)
      .innerJoin(
        skuPhysicalProfiles,
        eq(skuIdentity.id, skuPhysicalProfiles.sku_identity_id),
      )
      .where(inArray(skuIdentity.variant_id, ids));
    const attributesByVariant = new Map<string, typeof values>();
    for (const value of values) {
      const group = attributesByVariant.get(value.variant_id) ?? [];
      group.push(value);
      attributesByVariant.set(value.variant_id, group);
    }
    const imagesByVariant = new Map<string, typeof images>();
    for (const image of images) {
      const group = imagesByVariant.get(image.variant_id) ?? [];
      group.push(image);
      imagesByVariant.set(image.variant_id, group);
    }
    const profileByVariant = new Map(
      profiles.map((profile) => [profile.variantId, profile]),
    );
    const entries: Array<{
      item: Omit<AdminVariant, 'image_verified' | 'imageVerified'>;
      imageRefs: Array<{ url: string; managed?: ManagedImageReference }>;
    }> = [];
    const matchedManaged: ManagedImageReference[] = [];
    for (const row of rows) {
      const rowValues = attributesByVariant.get(row.variant_id) ?? [];
      const rowImages = imagesByVariant.get(row.variant_id) ?? [];
      const profile = profileByVariant.get(row.variant_id);
      const version = Number(row.catalog_version);
      if (!Number.isSafeInteger(version) || version < 0)
        throw new ServiceUnavailableException();
      const dimensions = profile
        ? numericValues([profile.length, profile.width, profile.height])
        : null;
      const weight = profile ? numericValues([profile.weight])?.[0] : undefined;
      const physicalProfile =
        profile && profile.updatedAt && dimensions && weight !== undefined
          ? {
              sku: row.sku,
              estado:
                row.status === 'BORRADOR'
                  ? ('BORRADOR' as const)
                  : row.status === 'ACTIVA'
                    ? ('ACTIVO' as const)
                    : ('INACTIVO' as const),
              pesoKg: weight,
              dimensionesCm: {
                largo: dimensions[0]!,
                ancho: dimensions[1]!,
                alto: dimensions[2]!,
              },
              actualizadoEn: profile.updatedAt.toISOString(),
            }
          : null;
      const attributeProjection = (identifying: boolean): Attribute[] =>
        rowValues
          .filter((value) => value.identifying === identifying)
          .map(
            ({
              variant_id: _variantId,
              identifying: _internal,
              ...attribute
            }) => attribute,
          );
      const imageRefs = rowImages.map((image) => {
        const managed = managedByVariantUrl.get(
          `${row.variant_id}:${image.url}`,
        );
        if (managed) matchedManaged.push(managed);
        return { url: image.url, managed };
      });
      entries.push({
        item: {
          variant_id: row.variant_id,
          sku: row.sku,
          status: row.status,
          identifying_attributes: attributeProjection(true),
          non_identifying_attributes: attributeProjection(false),
          images: rowImages.map((image) => image.url),
          physical_profile: physicalProfile,
          catalog_version: version,
        },
        imageRefs,
      });
    }
    return { entries, matchedManaged };
  }

  private async materializeAdminVariants(
    snapshot: {
      entries: Array<{
        item: Omit<AdminVariant, 'image_verified' | 'imageVerified'>;
        imageRefs: Array<{ url: string; managed?: ManagedImageReference }>;
      }>;
      matchedManaged: ManagedImageReference[];
    },
    commercialOnly: boolean,
  ): Promise<AdminVariant[]> {
    const availability =
      !commercialOnly && snapshot.matchedManaged.length && this.managedImages
        ? await this.managedImages.checkObjectsAvailability(
            snapshot.matchedManaged,
          )
        : new Map<string, boolean>();
    return snapshot.entries.map(({ item, imageRefs }) => {
      const isVerified =
        !commercialOnly &&
        imageRefs.length > 0 &&
        imageRefs.every(
          ({ managed }) =>
            Boolean(managed) &&
            availability.get(managedImageAvailabilityKey(managed!)) === true,
        );
      if (commercialOnly) {
        const { catalog_version: _cv, ...commercialRest } = item;
        return {
          ...commercialRest,
          imageVerified: false,
        } as AdminVariant;
      }
      return {
        ...item,
        image_verified: isVerified,
        imageVerified: isVerified,
      };
    });
  }

  productPreparation(productId: string): Promise<ProductPreparation | null> {
    return this.database
      .read((db) =>
        db.transaction(
          async (tx) => {
            const [product] = await tx
              .select({
                product_id: products.id,
                sku_base: products.sku_base,
                tiene_variantes: products.tiene_variantes,
              })
              .from(products)
              .where(sql`${products.id}::text = ${productId}`)
              .limit(1);
            if (!product) return null;
            const children = product.tiene_variantes
              ? await tx
                  .select({ variant_id: variants.id, sku: variants.sku })
                  .from(variants)
                  .where(eq(variants.product_id, product.product_id))
                  .orderBy(asc(variants.id))
              : [];
            const checks = await tx
              .select({
                sku: activationChecks.sku,
                dependency: activationChecks.dependency,
                state: activationChecks.state,
                resultPayload: activationChecks.result_payload,
                operationId: activationChecks.operation_id,
              })
              .from(activationChecks)
              .where(eq(activationChecks.product_id, product.product_id));
            const requests = checks.length
              ? await tx
                  .select()
                  .from(outbox)
                  .where(
                    inArray(
                      outbox.operation_id,
                      checks.map((c) => c.operationId),
                    ),
                  )
              : [];
            const timeout = this.preparation.timeoutMs;
            const byKey = new Map(
              checks.map((check) => [
                check.dependency + '\0' + check.sku,
                check,
              ]),
            );
            const dependency = (
              kind: 'PRICING' | 'INVENTORY',
              sku: string,
            ): PreparationDependency => {
              const check = byKey.get(kind + '\0' + sku);
              if (
                !check ||
                !['PENDING', 'COMPLETED', 'REJECTED'].includes(check.state)
              )
                throw new ServiceUnavailableException();
              const result = check.resultPayload;
              const code =
                recordValue(result) && typeof result.code === 'string'
                  ? result.code
                  : null;
              return {
                status: check.state as PreparationDependency['status'],
                manual_retry_allowed:
                  check.state === 'PENDING' &&
                  timeout !== undefined &&
                  manualRetryAllowed(
                    check.state,
                    activeAttempt(
                      requests.filter(
                        (r) =>
                          r.operation_id === check.operationId &&
                          r.event_name ===
                            (kind === 'PRICING'
                              ? 'pricing.product.initialization.requested'
                              : 'inventory.sku.initialization.requested'),
                      ),
                    ),
                    timeout,
                  ),
                code,
              };
            };
            return {
              product_id: product.product_id,
              tiene_variantes: product.tiene_variantes,
              pricing: dependency('PRICING', product.sku_base),
              inventario: product.tiene_variantes
                ? null
                : dependency('INVENTORY', product.sku_base),
              variantes: children.map((child) => ({
                variant_id: child.variant_id,
                sku: child.sku,
                inventario: dependency('INVENTORY', child.sku),
              })),
            };
          },
          { isolationLevel: 'repeatable read', accessMode: 'read only' },
        ),
      )
      .catch((error: unknown) => {
        if (error instanceof UnresolvedCatalogAttempt)
          throw new ServiceUnavailableException();
        throw error;
      });
  }

  filterSellableSkus(filters: {
    productoId?: string;
    categoriaId?: string;
    marcaId?: string;
    sku?: string;
    cursorSku?: string;
    tamanio: number;
  }): Promise<{
    items: Array<{
      sku: string;
      productoId: string;
      categoriaId: string | null;
      marcaId: string | null;
    }>;
    nextCursor: string | null;
  }> {
    return this.database.read((db) =>
      db.transaction(
        async (tx) => {
          const conditions = [
            eq(products.estado, 'ACTIVO'),
            or(
              and(
                isNull(skuIdentity.variant_id),
                eq(products.tiene_variantes, false),
              ),
              and(
                isNotNull(skuIdentity.variant_id),
                eq(products.tiene_variantes, true),
                eq(variants.estado, 'ACTIVA'),
              ),
            ),
            filters.productoId
              ? sql`${products.id}::text = ${filters.productoId}`
              : undefined,
            filters.categoriaId
              ? sql`${products.categoria_id}::text = ${filters.categoriaId}`
              : undefined,
            filters.marcaId
              ? sql`${products.marca_id}::text = ${filters.marcaId}`
              : undefined,
            filters.sku ? eq(skuIdentity.sku, filters.sku) : undefined,
            filters.cursorSku
              ? gt(skuIdentity.sku, filters.cursorSku)
              : undefined,
          ];
          const rows = await tx
            .select({
              sku: skuIdentity.sku,
              productoId: products.id,
              categoriaId: products.categoria_id,
              marcaId: products.marca_id,
            })
            .from(skuIdentity)
            .leftJoin(variants, eq(skuIdentity.variant_id, variants.id))
            .innerJoin(
              products,
              or(
                eq(skuIdentity.product_id, products.id),
                eq(variants.product_id, products.id),
              ),
            )
            .where(and(...conditions))
            .orderBy(asc(skuIdentity.sku))
            .limit(filters.tamanio + 1);

          const hasMore = rows.length > filters.tamanio;
          const items = (hasMore ? rows.slice(0, filters.tamanio) : rows).map(
            (row) => ({
              sku: row.sku,
              productoId: row.productoId,
              categoriaId: row.categoriaId ?? null,
              marcaId: row.marcaId ?? null,
            }),
          );
          const nextCursor =
            hasMore && items.length > 0
              ? Buffer.from(
                  JSON.stringify({ sku: items[items.length - 1]!.sku }),
                  'utf8',
                ).toString('base64url')
              : null;
          return { items, nextCursor };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
  }
}
