import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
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
export class CatalogImageService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(CatalogImageService.name);
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private activeCleanup?: Promise<number>;
  private stopping = false;

  constructor(
    private readonly transactions: CatalogTransactionManager,
    private readonly storage: CatalogImageStorageService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.CATALOG_IMAGE_CLEANUP_ENABLED !== 'true') return;
    const rawInterval = Number(
      process.env.CATALOG_IMAGE_CLEANUP_INTERVAL_MS ?? 15 * 60 * 1000,
    );
    const intervalMs =
      Number.isFinite(rawInterval) && rawInterval >= 1000
        ? rawInterval
        : 15 * 60 * 1000;
    this.cleanupTimer = setInterval(() => {
      void this.runScheduledCleanup();
    }, intervalMs);
    this.cleanupTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    await this.activeCleanup?.catch(() => undefined);
  }

  private runScheduledCleanup(): Promise<number> {
    if (this.stopping || this.activeCleanup) {
      return this.activeCleanup ?? Promise.resolve(0);
    }
    const run = this.cleanupConfirmedOrphans()
      .catch((error) => {
        this.logger.warn(
          `Limpieza periódica de imágenes huérfanas diferida: ${error instanceof Error ? error.message : 'error desconocido'}`,
        );
        return 0;
      })
      .finally(() => {
        this.activeCleanup = undefined;
      });
    this.activeCleanup = run;
    return run;
  }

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

    const validated = await validateCatalogImageFile(input.file);
    const sha256 = createHash('sha256').update(validated.bytes).digest('hex');

    const imageId = randomUUID();
    const actorHash = createHash('sha256')
      .update(input.actorSub)
      .digest('hex')
      .slice(0, 16);
    const objectPath = `products/${actorHash}/${imageId}.${validated.extension}`;
    const expectedPublicUrl = this.storage.buildPublicUrl(objectPath);

    // Phase 1 (short SQL txn): persist durable SUBIENDO intent BEFORE remote POST.
    const reservation = await this.transactions.run(async (tx) => {
      if (key) {
        const [existing] = await tx
          .select()
          .from(catalogManagedImages)
          .where(
            and(
              eq(catalogManagedImages.actor_sub, input.actorSub),
              eq(catalogManagedImages.idempotency_key, key),
            ),
          )
          .limit(1);
        if (existing) {
          return { kind: 'existing' as const, row: existing };
        }
      }

      const [inserted] = await tx
        .insert(catalogManagedImages)
        .values({
          id: imageId,
          object_path: objectPath,
          public_url: expectedPublicUrl,
          mime_type: validated.mimeType,
          size_bytes: validated.bytes.length,
          sha256,
          actor_sub: input.actorSub,
          idempotency_key: key ?? null,
          status: 'SUBIENDO',
        })
        .onConflictDoNothing()
        .returning();
      if (inserted) {
        return { kind: 'reserved' as const, row: inserted };
      }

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
        if (raceRow) {
          return { kind: 'existing' as const, row: raceRow };
        }
      }

      throw new ServiceUnavailableException({
        code: 'SERVICIO_NO_DISPONIBLE',
      });
    });

    if (reservation.kind === 'existing') {
      if (reservation.row.sha256 !== sha256) {
        catalogError(409, 'IDEMPOTENCY_CONFLICT');
      }
      return this.toActiveReceipt(reservation.row);
    }

    // Phase 2 (outside SQL txn): upload object to remote Storage.
    // On timeout/network failure, keep SUBIENDO row so maintenance reconciles/deletes safely.
    const { publicUrl } = await this.storage.putObject({
      objectPath,
      bytes: validated.bytes,
      mimeType: validated.mimeType,
    });

    // Phase 3 (short SQL txn): finalize SUBIENDO -> PENDIENTE only if still SUBIENDO.
    const confirmedRow = await this.transactions.run(async (tx) => {
      const [updated] = await tx
        .update(catalogManagedImages)
        .set({
          status: 'PENDIENTE',
          public_url: publicUrl,
        })
        .where(
          and(
            eq(catalogManagedImages.id, imageId),
            eq(catalogManagedImages.status, 'SUBIENDO'),
          ),
        )
        .returning();
      return updated ?? null;
    });

    if (!confirmedRow) {
      catalogError(409, 'IDEMPOTENCY_CONFLICT');
    }
    return this.toActiveReceipt(confirmedRow);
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
          (record.status !== 'PENDIENTE' && record.status !== 'ASOCIADA') ||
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
      // Preserve existing historical image references on edits; always reject new arbitrary external URLs.
      if (!existingUrls.has(item.url)) {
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
    if (input.imageId) {
      if (!hasTable) catalogError(422, 'IMAGEN_INVALIDA');
      const [record] = await tx
        .select()
        .from(catalogManagedImages)
        .where(eq(catalogManagedImages.id, input.imageId))
        .for('update');
      if (
        !record ||
        (record.status !== 'PENDIENTE' && record.status !== 'ASOCIADA') ||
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
    if (!input.imagenUrl || !existingUrls.has(input.imagenUrl)) {
      catalogError(422, 'IMAGEN_INVALIDA');
    }
    return input.imagenUrl;
  }

  /** Reads metadata in a short transaction, then checks controlled objects without SQL locks. */
  async checkAssociatedAvailability(
    productId: string,
  ): Promise<ReadonlyMap<string, boolean>> {
    const rows = await this.transactions.run(async (tx) => {
      if (!(await this.hasManagedImagesTable(tx))) return [];
      return tx
        .select({
          public_url: catalogManagedImages.public_url,
          object_path: catalogManagedImages.object_path,
        })
        .from(catalogManagedImages)
        .where(
          and(
            eq(catalogManagedImages.product_id, productId),
            eq(catalogManagedImages.status, 'ASOCIADA'),
          ),
        );
    });
    const result = new Map<string, boolean>();
    const deadline = AbortSignal.timeout(10_000);
    // Bound concurrency and the entire availability check; absent entries fail closed.
    for (let i = 0; i < rows.length; i += 4) {
      if (deadline.aborted) break;
      await Promise.all(
        rows.slice(i, i + 4).map(async (row) => {
          result.set(
            row.public_url,
            await this.storage.exists(row.object_path, deadline),
          );
        }),
      );
    }
    return result;
  }

  async areImagesVerified(
    tx: CatalogTransaction,
    scope: { productId: string; variantId?: string | null },
    urls: readonly string[],
    availability?: ReadonlyMap<string, boolean>,
  ): Promise<boolean> {
    if (!urls.length) return false;
    if (!(await this.hasManagedImagesTable(tx))) {
      return false;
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
    return urls.every(
      (url) =>
        verifiedUrls.has(url) &&
        (!availability || availability.get(url) === true),
    );
  }

  /**
   * Two-phase lease-based cleanup with fencing token (cleanup_lease_id):
   * 1. Short SQL txn claims expired SUBIENDO, expired PENDIENTE, or expired-lease ELIMINANDO rows.
   * 2. Remote Storage DELETE executes outside any SQL transaction.
   * 3. Short SQL txn confirms HUERFANA_ELIMINADA ONLY if status='ELIMINANDO' and cleanup_lease_id
   *    still matches this worker's leaseId (ambiguous DELETE failures remain ELIMINANDO for lease retry).
   */
  async cleanupConfirmedOrphans(
    ttlMs = 24 * 60 * 60 * 1000,
    leaseMs = 60 * 1000,
  ): Promise<number> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - ttlMs);
    const leaseCutoff = new Date(now.getTime() - leaseMs);
    const leaseId = randomUUID();

    const claimed = await this.transactions.run(async (tx) => {
      if (!(await this.hasManagedImagesTable(tx))) return [];
      const rows = await tx
        .select()
        .from(catalogManagedImages)
        .where(
          or(
            and(
              eq(catalogManagedImages.status, 'SUBIENDO'),
              lt(catalogManagedImages.created_at, cutoff),
            ),
            and(
              eq(catalogManagedImages.status, 'PENDIENTE'),
              lt(catalogManagedImages.created_at, cutoff),
            ),
            and(
              eq(catalogManagedImages.status, 'ELIMINANDO'),
              lt(catalogManagedImages.cleanup_claimed_at, leaseCutoff),
            ),
          ),
        )
        .limit(25)
        .for('update', { skipLocked: true });
      if (!rows.length) return [];

      await tx
        .update(catalogManagedImages)
        .set({
          status: 'ELIMINANDO',
          cleanup_claimed_at: now,
          cleanup_lease_id: leaseId,
        })
        .where(
          inArray(
            catalogManagedImages.id,
            rows.map((r) => r.id),
          ),
        );
      return rows.map((r) => ({ id: r.id, object_path: r.object_path }));
    });

    if (!claimed.length) return 0;

    const deletedIds: string[] = [];
    for (const row of claimed) {
      if (await this.storage.removeObject(row.object_path)) {
        deletedIds.push(row.id);
      }
    }

    if (!deletedIds.length) return 0;

    return this.transactions.run(async (tx) => {
      const confirmed = await tx
        .update(catalogManagedImages)
        .set({
          status: 'HUERFANA_ELIMINADA',
          cleanup_lease_id: null,
        })
        .where(
          and(
            inArray(catalogManagedImages.id, deletedIds),
            eq(catalogManagedImages.status, 'ELIMINANDO'),
            eq(catalogManagedImages.cleanup_lease_id, leaseId),
          ),
        )
        .returning({ id: catalogManagedImages.id });
      return confirmed.length;
    });
  }
}
