import { NestFactory } from '@nestjs/core';
import { CatalogImageMaintenanceModule } from './catalog-image-maintenance.module.js';
import { CatalogImageService } from './catalog-image.service.js';

export const CLEANUP_BATCH_SIZE = 25;
export const MAX_CLEANUP_BATCHES_PER_RUN = 4;

export async function runCatalogImageCleanupOnce(): Promise<number> {
  const app = await NestFactory.createApplicationContext(
    CatalogImageMaintenanceModule,
    {
      logger: ['error', 'warn'],
    },
  );
  try {
    const images = app.get(CatalogImageService);
    let total = 0;
    for (let batch = 0; batch < MAX_CLEANUP_BATCHES_PER_RUN; batch++) {
      const cleaned = await images.cleanupConfirmedOrphans();
      total += cleaned;
      if (cleaned < CLEANUP_BATCH_SIZE) break;
    }
    return total;
  } finally {
    await app.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replaceAll('\\', '/'))
) {
  runCatalogImageCleanupOnce()
    .then((total) => {
      process.stdout.write(
        JSON.stringify({ status: 'ok', cleaned_orphans: total }) + '\n',
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `catalog-image-cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
