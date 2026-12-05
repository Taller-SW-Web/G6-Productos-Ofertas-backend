import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { CatalogImageService } from './catalog-image.service.js';

export async function runCatalogImageCleanupOnce(): Promise<number> {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const images = app.get(CatalogImageService);
    let total = 0;
    while (true) {
      const cleaned = await images.cleanupConfirmedOrphans();
      total += cleaned;
      if (cleaned < 100) break;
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
