import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import { CatalogTransactionManager } from './catalog-transaction.js';
import type { CatalogTransaction } from './database.js';
import { catalogManagedImages } from './catalog.schema.js';
import { CatalogImageStorageService } from './catalog-image-storage.service.js';
import { validateCatalogImageFile } from './catalog-image.validator.js';
import { catalogError } from './catalog-mutation.input.js';

const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface UploadedCatalogImageReceipt {
  imageId: string;
  objectPath: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  status: 'PENDIENTE' | 'ASOCIADA';
  verified: boolean;
}

@Injectable()
export class CatalogImageService {
  constructor(
    private readonly transactions: CatalogTransactionManager,
    private readonly storage: CatalogImageStorageService,
  ) {}

  async upload(input: {
    file: { buffer?: Buffer; mimetype?: string } | undefined;
    actorSub: string;
    idempotencyKey?: string;
  }): Promise<UploadedCatalogImageReceipt> {
    if (!input.actorSub) {
      throw new ServiceUnavailableException({
        code: 'SERVICIO_NO_DISPONIBLE',
      });
    }
    const key =
      input.idempotencyKey !== undefined
        ? input.idempotencyKey.trim()
        : undefined;
    if (key !== undefined && !IDEMPOTENCY_PATTERN.test(key)) {
      catalogError(400, 'VALIDACION');
    }

    const validated = validateCatalogImageFile(input.file);
    const sha256 = createHash('sha256').update(validated.bytes).digest('hex');

    if (key) {
      const existing = await this.transactions.run(async (tx) => {
        const [row] = await tx
          .select()
          .from(catalogManagedImages)
          .where(
            and(
              eq(catalogManagedImages.actor_sub, input.actorSub),
              eq(catalogManagedImages.idempotency_key, key),
            ),
          )
          .limit(1);
        return row ?? null;
      });
      if (existing) {
        if (existing.sha256 !== sha256) {
          catalogError(409, 'IDEMPOTENCY_CONFLICT');
        }
        return this.toActiveReceipt(existing);
      }
    }

    const imageId = randomUUID();
    const actorHash = createHash('sha256')
      .update(input.actorSub)
      .digest('hex')
      .slice(0, 16);
    const objectPath = `products/${actorHash}/${imageId}.${validated.extension}`;
    const { publicUrl } = await this.storage.putObject({
      objectPath,
      bytes: validated.bytes,
      mimeType: validated.mimeType,
    });

    try {
      const row = await this.transactions.run(async (tx) => {
        const [inserted] = await tx
          .insert(catalogManagedImages)
          .values({
            id: imageId,
            object_path: objectPath,
            public_url: publicUrl,
            mime_type: validated.mimeType,
            size_bytes: validated.bytes.length,
            sha256,
            actor_sub: input.actorSub,
            idempotency_key: key ?? null,
            status: 'PENDIENTE',
          })
          .onConflictDoNothing()
          .returning();
        if (inserted) return inserted;
        if (key) {
          const [raceRow] = await tx
            .select()
            .from(catalogManagedImages)
            .where(
              and(
                eq(catalogManagedImages.actor_sub, input.actorSub),
                eq(catalogManagedImages.idempotency_key, key),
              ),
            )
            .limit(1);
          if (raceRow) return raceRow;
        }
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      });
      if (row.id !== imageId) {
        if (row.sha256 !== sha256) {
          catalogError(409, 'IDEMPOTENCY_CONFLICT');
        }
        const receipt = this.toActiveReceipt(row);
        // An idempotent concurrent request already stored the canonical object.
        await this.storage.removeObject(objectPath);
        return receipt;
      }
      return this.toActiveReceipt(row);
    } catch (error) {
      await this.storage.removeObject(objectPath);
      throw error;
    }
  }

  private toActiveReceipt(
    row: typeof catalogManagedImages.$inferSelect,
  ): UploadedCatalogImageReceipt {
    if (row.status !== 'PENDIENTE' && row.status !== 'ASOCIADA') {
      catalogError(409, 'IDEMPOTENCY_CONFLICT');
    }
    return {
      imageId: row.id,
      objectPath: row.object_path,
      url: row.public_url,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      status: row.status,
      verified: true,
    };
  }

  private isManagedStorageConfigured(): boolean {
    if (process.env.CATALOG_MANAGED_IMAGES_REQUIRED === 'true') {
      return true;
    }
    if (
      process.env.CATALOG_IMAGE_LOCAL_DIR?.trim() ||
      process.env.CATALOG_IMAGE_PUBLIC_BASE_URL?.trim()
    ) {
      return true;
    }
    return Boolean(
      process.env.SUPABASE_URL?.trim() &&
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
    );
  }

  private async hasManagedImagesTable(
    tx: CatalogTransaction,
  ): Promise<boolean> {
    const res = await tx.execute<{ present: string | null }>(
      sql`SELECT to_regclass('catalog.catalog_managed_images')::text AS present`,
    );
    return Boolean(res.rows[0]?.present);
  }

  async resolveProductImages(
    tx: CatalogTransaction,
    actorSub: string | undefined,
    productId: string,
    items: readonly { imageId?: string; url?: string; principal: boolean }[],
    existingUrls: ReadonlySet<string> = new Set(),
    options?: { allowCanonicalPendingUrl?: boolean },
  ): Promise<Array<{ url: string; principal: boolean }>> {
    if (!items.length) return [];
    const hasTable = await this.hasManagedImagesTable(tx);
    const managedRequired = this.isManagedStorageConfigured();
    const resolved: Array<{ url: string; principal: boolean }> = [];
    for (const item of items) {
      if (item.imageId) {
        if (!hasTable) catalogError(422, 'IMAGEN_INVALIDA');
        const [record] = await tx
          .select()
          .from(catalogManagedImages)
          .where(eq(catalogManagedImages.id, item.imageId))
          .for('update');
        if (
          !record ||
          record.status === 'HUERFANA_ELIMINADA' ||
          (actorSub && record.actor_sub !== actorSub) ||
          (record.product_id !== null && record.product_id !== productId) ||
          record.variant_id !== null
        ) {
          catalogError(422, 'IMAGEN_INVALIDA');
        }
        await tx
          .update(catalogManagedImages)
          .set({
            status: 'ASOCIADA',
            product_id: productId,
            associated_at: record.associated_at ?? new Date(),
          })
          .where(eq(catalogManagedImages.id, record.id));
        resolved.push({ url: record.public_url, principal: item.principal });
        continue;
      }
      if (!item.url) catalogError(422, 'IMAGEN_INVALIDA');
      if (hasTable) {
        const [byUrl] = await tx
          .select()
          .from(catalogManagedImages)
          .where(eq(catalogManagedImages.public_url, item.url))
          .limit(1)
          .for('update');
        if (byUrl) {
          if (
            byUrl.status === 'ASOCIADA' &&
            byUrl.product_id === productId &&
            byUrl.variant_id === null
          ) {
            resolved.push({ url: byUrl.public_url, principal: item.principal });
            continue;
          }
          if (
            options?.allowCanonicalPendingUrl &&
            byUrl.status === 'PENDIENTE' &&
            Boolean(actorSub) &&
            byUrl.actor_sub === actorSub &&
            byUrl.product_id === null &&
            byUrl.variant_id === null
          ) {
            await tx
              .update(catalogManagedImages)
              .set({
                status: 'ASOCIADA',
                product_id: productId,
                associated_at: byUrl.associated_at ?? new Date(),
              })
              .where(eq(catalogManagedImages.id, byUrl.id));
            resolved.push({ url: byUrl.public_url, principal: item.principal });
            continue;
          }
          // Unassociated PENDIENTE, deleted, or foreign-owned objects must be linked by imageId (or owner-matched Bulk canonical URL).
          catalogError(422, 'IMAGEN_INVALIDA');
        }
      }
      // Preserve existing historical image references on edits; reject new arbitrary URLs when managed storage/0006 is active.
      if ((hasTable || managedRequired) && !existingUrls.has(item.url)) {
        catalogError(422, 'IMAGEN_INVALIDA');
      }
      resolved.push({ url: item.url, principal: item.principal });
    }
    return resolved;
  }

  async resolveVariantImage(
    tx: CatalogTransaction,
    actorSub: string | undefined,
    productId: string,
    variantId: string,
    input: { imageId?: string; imagenUrl?: string },
    existingUrls: ReadonlySet<string> = new Set(),
    options?: { allowCanonicalPendingUrl?: boolean },
  ): Promise<string | undefined> {
    if (!input.imageId && !input.imagenUrl) return undefined;
    const hasTable = await this.hasManagedImagesTable(tx);
    const managedRequired = this.isManagedStorageConfigured();
    if (input.imageId) {
      if (!hasTable) catalogError(422, 'IMAGEN_INVALIDA');
      const [record] = await tx
        .select()
        .from(catalogManagedImages)
        .where(eq(catalogManagedImages.id, input.imageId))
        .for('update');
      if (
        !record ||
        record.status === 'HUERFANA_ELIMINADA' ||
        (actorSub && record.actor_sub !== actorSub) ||
        (record.product_id !== null && record.product_id !== productId) ||
        (record.variant_id !== null && record.variant_id !== variantId) ||
        (record.status === 'ASOCIADA' && record.variant_id === null)
      ) {
        catalogError(422, 'IMAGEN_INVALIDA');
      }
      await tx
        .update(catalogManagedImages)
        .set({
          status: 'ASOCIADA',
          product_id: productId,
          variant_id: variantId,
          associated_at: record.associated_at ?? new Date(),
        })
        .where(eq(catalogManagedImages.id, record.id));
      return record.public_url;
    }
    if (input.imagenUrl && hasTable) {
      const [byUrl] = await tx
        .select()
        .from(catalogManagedImages)
        .where(eq(catalogManagedImages.public_url, input.imagenUrl))
        .limit(1)
        .for('update');
      if (byUrl) {
        if (
          byUrl.status === 'ASOCIADA' &&
          byUrl.product_id === productId &&
          byUrl.variant_id === variantId
        ) {
          return byUrl.public_url;
        }
        if (
          options?.allowCanonicalPendingUrl &&
          byUrl.status === 'PENDIENTE' &&
          Boolean(actorSub) &&
          byUrl.actor_sub === actorSub &&
          byUrl.product_id === null &&
          byUrl.variant_id === null
        ) {
          await tx
            .update(catalogManagedImages)
            .set({
              status: 'ASOCIADA',
              product_id: productId,
              variant_id: variantId,
              associated_at: byUrl.associated_at ?? new Date(),
            })
            .where(eq(catalogManagedImages.id, byUrl.id));
          return byUrl.public_url;
        }
        catalogError(422, 'IMAGEN_INVALIDA');
      }
    }
    if (
      !input.imagenUrl ||
      ((hasTable || managedRequired) && !existingUrls.has(input.imagenUrl))
    ) {
      catalogError(422, 'IMAGEN_INVALIDA');
    }
    return input.imagenUrl;
  }

  async areImagesVerified(
    tx: CatalogTransaction,
    scope: { productId: string; variantId?: string | null },
    urls: readonly string[],
  ): Promise<boolean> {
    if (!urls.length) return false;
    if (!(await this.hasManagedImagesTable(tx))) {
      if (this.isManagedStorageConfigured()) {
        return false;
      }
      return urls.every((url) => /^https?:\/\/\S+$/i.test(url));
    }
    const rows = await tx
      .select({
        public_url: catalogManagedImages.public_url,
        variant_id: catalogManagedImages.variant_id,
      })
      .from(catalogManagedImages)
      .where(
        and(
          eq(catalogManagedImages.product_id, scope.productId),
          eq(catalogManagedImages.status, 'ASOCIADA'),
          inArray(catalogManagedImages.public_url, [...urls]),
        ),
      );
    const verifiedUrls = new Set(
      rows
        .filter((row) =>
          scope.variantId
            ? row.variant_id === scope.variantId
            : row.variant_id === null,
        )
        .map((row) => row.public_url),
    );
    return urls.every((url) => verifiedUrls.has(url));
  }

  /** Removes only confirmed unassociated PENDIENTE uploads older than ttlMs. */
  async cleanupConfirmedOrphans(ttlMs = 24 * 60 * 60 * 1000): Promise<number> {
    const cutoff = new Date(Date.now() - ttlMs);
    return this.transactions.run(async (tx) => {
      if (!(await this.hasManagedImagesTable(tx))) return 0;
      const rows = await tx
        .select()
        .from(catalogManagedImages)
        .where(
          and(
            eq(catalogManagedImages.status, 'PENDIENTE'),
            lt(catalogManagedImages.created_at, cutoff),
          ),
        )
        .limit(100)
        .for('update', { skipLocked: true });
      if (!rows.length) return 0;

      const deletedIds: string[] = [];
      for (const row of rows) {
        if (await this.storage.removeObject(row.object_path)) {
          deletedIds.push(row.id);
        }
      }
      if (!deletedIds.length) return 0;

      await tx
        .update(catalogManagedImages)
        .set({ status: 'HUERFANA_ELIMINADA' })
        .where(inArray(catalogManagedImages.id, deletedIds));
      return deletedIds.length;
    });
  }
}
