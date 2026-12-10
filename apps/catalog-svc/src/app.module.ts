import { CatalogBulkExportController } from './bulk-export.controller.js';
import { telemetryLifecycle } from '@g6/observability';
import { H4SkuListener } from './h4-sku-listener.js';
import { ReadinessController as CommercialReadinessController } from './readiness.controller.js';
import { DynamicModule, Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { APP_FILTER } from '@nestjs/core';
import { CATALOG_POSTGRES_CONFIG, Database } from './database.js';
import { PostgresCatalogRepository } from './postgres-catalog.repository.js';
import { PostgresCatalogWriteRepository } from './postgres-catalog-write.repository.js';
import { CatalogTransactionManager } from './catalog-transaction.js';
import { CommercialService } from './commercial.service.js';
import { CommercialController } from './commercial.controller.js';
import {
  CATALOG_TAXONOMY_CONFIG,
  readTaxonomyConfig,
} from './taxonomy-config.js';
import { TaxonomyClient } from './taxonomy.client.js';
import { ProblemFilter } from './problem.filter.js';
import { CatalogConfig } from './config.js';
import { CATALOG_DATABASE, ReadinessController } from './readiness.js';
import { CatalogQueryRepository } from './catalog-query.repository.js';
import { CatalogQueryService } from './catalog-query.service.js';
import { CatalogQueryController } from './catalog-query.controller.js';
import { CatalogSkuContextController } from './catalog-sku-context.controller.js';
import { CatalogInternalSkuController } from './catalog-internal-sku.controller.js';
import { CatalogMutationController } from './catalog-mutation.controller.js';
import { CatalogImageController } from './catalog-image.controller.js';
import { CatalogImageService } from './catalog-image.service.js';
import { CatalogImageStorageService } from './catalog-image-storage.service.js';
import {
  CATALOG_PRODUCT_CREATION_POLICY,
  CatalogMutationService,
} from './catalog-mutation.service.js';
import { approvedCatalogProductPolicy } from './catalog-product.policy.js';
import {
  CATALOG_TAXONOMY_IDENTITY,
  CatalogMasterClient,
} from './catalog-master.client.js';
import { CatalogTelemetry } from './catalog-telemetry.js';
import { CATALOG_READ_DEMO, readCatalogReadDemo } from './catalog-read-demo.js';
import {
  CatalogBulkService,
  CatalogBulkIdentity,
} from './catalog-bulk.service.js';
import {
  CatalogMessageService,
  CATALOG_BULK_HANDLER,
} from './catalog-message.service.js';
import {
  CATALOG_AMQP_SETTINGS,
  CatalogAmqpRuntime,
  readCatalogAmqpConfig,
} from './catalog-amqp.js';
import {
  CATALOG_PREPARATION_CONFIG,
  preparationTimeout,
} from './catalog-messages.js';
import {
  CATALOG_SECURITY_CONFIG,
  CatalogAuthGuard,
  CatalogTokenVerifier,
  readCatalogSecurityConfig,
} from './catalog-auth.js';
import {
  CatalogPriceFilter,
  CATALOG_PRICING_IDENTITY,
} from './catalog-price-filter.js';
import { CatalogPricingIdentityProvider } from './catalog-pricing-identity.js';
import {
  CatalogBulkContentClient,
  CatalogBulkContentIdentity,
} from './catalog-bulk-content.js';
import { BarcodeRepository } from './barcode.repository.js';
import { BarcodeService } from './barcode.service.js';
import { HistoricalRecoveryController } from './historical-recovery.controller.js';
import {
  HistoricalRecoveryService,
  HISTORICAL_RECOVERY_CAPABILITIES,
  HISTORICAL_PRICING_CONTRACT,
  readHistoricalRecoveryCapabilities,
} from './historical-recovery.service.js';
import { readHistoricalPricingContract } from './historical-pricing.contract.js';
import { CatalogServiceBusRuntime } from './catalog-service-bus.runtime.js';

@Module({
  imports: [],
  controllers: [
    CatalogBulkExportController,
    AppController,
    CommercialController,
    CatalogSkuContextController,
    CatalogInternalSkuController,
    CatalogQueryController,
    CatalogImageController,
    CatalogMutationController,
    HistoricalRecoveryController,
    ReadinessController,
  ],
  providers: [
    telemetryLifecycle,
    H4SkuListener,
    AppService,
    Database,
    CatalogTransactionManager,
    PostgresCatalogRepository,
    CatalogQueryRepository,
    PostgresCatalogWriteRepository,
    CommercialService,
    CatalogPriceFilter,
    CatalogPricingIdentityProvider,
    CatalogBulkContentIdentity,
    CatalogBulkContentClient,
    {
      provide: CATALOG_PRICING_IDENTITY,
      useExisting: CatalogPricingIdentityProvider,
    },
    BarcodeRepository,
    BarcodeService,
    CatalogQueryService,
    CatalogImageStorageService,
    CatalogImageService,
    CatalogMutationService,
    HistoricalRecoveryService,
    {
      provide: HISTORICAL_PRICING_CONTRACT,
      useFactory: () => readHistoricalPricingContract(),
    },
    {
      provide: HISTORICAL_RECOVERY_CAPABILITIES,
      useFactory: () => readHistoricalRecoveryCapabilities(),
    },
    {
      provide: CATALOG_PRODUCT_CREATION_POLICY,
      useValue: approvedCatalogProductPolicy,
    },
    CatalogMasterClient,
    CatalogMessageService,
    CatalogBulkService,
    { provide: CATALOG_BULK_HANDLER, useExisting: CatalogBulkService },
    CatalogBulkIdentity,
    { provide: CATALOG_TAXONOMY_IDENTITY, useExisting: CatalogBulkIdentity },
    CatalogTelemetry,
    CatalogAmqpRuntime,
    CatalogServiceBusRuntime,
    {
      provide: CATALOG_AMQP_SETTINGS,
      useFactory: () => ({ connection: readCatalogAmqpConfig() }),
    },
    {
      provide: CATALOG_PREPARATION_CONFIG,
      useFactory: () => ({ timeoutMs: preparationTimeout() }),
    },
    TaxonomyClient,
    CatalogTokenVerifier,
    CatalogAuthGuard,
    { provide: CATALOG_READ_DEMO, useFactory: () => readCatalogReadDemo() },
    {
      provide: CATALOG_SECURITY_CONFIG,
      useFactory: () => readCatalogSecurityConfig(process.env),
    },
    {
      provide: CATALOG_TAXONOMY_CONFIG,
      useFactory: () => readTaxonomyConfig(process.env),
    },
    CommercialReadinessController,
    {
      provide: CATALOG_DATABASE,
      useFactory: (commercial: CommercialReadinessController) => ({
        check: async () => {
          await commercial.ready();
        },
      }),
      inject: [CommercialReadinessController],
    },
    { provide: APP_FILTER, useClass: ProblemFilter },
  ],
})
export class AppModule {
  static forRoot(config: CatalogConfig): DynamicModule {
    return {
      module: AppModule,
      providers: [
        {
          provide: HISTORICAL_PRICING_CONTRACT,
          useValue: config.historicalPricingContract,
        },
        { provide: CatalogConfig, useValue: config },
        { provide: CATALOG_TAXONOMY_CONFIG, useValue: config.taxonomy },
        { provide: CATALOG_SECURITY_CONFIG, useValue: config.security },
        { provide: CATALOG_AMQP_SETTINGS, useValue: config.amqp },
        { provide: CATALOG_PREPARATION_CONFIG, useValue: config.preparation },
        { provide: CATALOG_POSTGRES_CONFIG, useValue: config.database },
        { provide: CATALOG_READ_DEMO, useValue: config.readDemo },
        {
          provide: HISTORICAL_RECOVERY_CAPABILITIES,
          useValue: config.historicalRecoveryCapabilities,
        },
      ],
    };
  }
}
