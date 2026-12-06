import { Module } from '@nestjs/common';
import { CatalogImageStorageService } from './catalog-image-storage.service.js';
import { CatalogImageService } from './catalog-image.service.js';
import { CatalogTransactionManager } from './catalog-transaction.js';
import { Database } from './database.js';

@Module({
  providers: [
    Database,
    CatalogTransactionManager,
    CatalogImageStorageService,
    CatalogImageService,
  ],
})
export class CatalogImageMaintenanceModule {}
