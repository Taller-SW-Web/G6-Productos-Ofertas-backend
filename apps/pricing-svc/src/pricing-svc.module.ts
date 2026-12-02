import { PricingBulkExportController } from './http/bulk-export.controller.js';
import { telemetryLifecycle } from '@g6/observability';
import { Module, type DynamicModule } from '@nestjs/common';
import { PricingSvcController } from './pricing-svc.controller.js';
import { PricingSvcService } from './pricing-svc.service.js';
import { PRICING_CONFIG, validateEnvironment } from './config/environment.js';
import { HealthController } from './health/health.controller.js';
import { PricingReadiness } from './health/pricing-readiness.js';
import { PricingDatabase } from './persistence/pricing.database.js';
import { PricingRepository } from './persistence/pricing.repository.js';
import { PricingReadController } from './http/pricing-read.controller.js';
import { PricingReads } from './http/pricing-reads.js';
import { PricingReadGuard } from './http/pricing-read.guard.js';
import { PricingMutations } from './application/pricing-mutations.js';
import { PricingImports } from './application/pricing-imports.js';
import { PricingImportController } from './http/pricing-import.controller.js';
import {
  CommercialPrices,
  PRICING_CATALOG_CONTEXT,
} from './http/commercial-prices.js';
import {
  CatalogContextHttp,
  PRICING_CATALOG_TOKEN,
  PRICING_CATALOG_H4,
} from './http/catalog-context.js';
import { createH4CatalogClient } from './http/h4-catalog-client.js';
import { CatalogServiceToken } from './http/catalog-token.js';
import { PricingOutboxRelay } from './messaging/outbox-relay.js';
import { PricingServiceBusRuntime } from './messaging/service-bus-relay.js';
import { BulkPriceApplyService } from './messaging/bulk-price-apply.service.js';
import { PricingServiceBusConsumer } from './messaging/service-bus-consumer.js';
import { createPricingPriceChangedFacts } from './messaging/pricing-fact.js';
import { PricingWriteAuthorization } from './http/pricing-write.authorization.js';
import { PricingScheduleReconciler } from './messaging/schedule-reconciler.js';
import { PricingProductInitialization } from './messaging/pricing-initialization.js';
import { CatalogSkuDeactivated } from './messaging/catalog-sku-deactivated.js';
import { PricingInboxConsumer } from './messaging/inbox-consumer.js';
import {
  PRICING_FACT_FACTORY,
  PRICING_WRITE_AUTHORIZER,
  PricingWriteController,
} from './http/pricing-write.controller.js';

@Module({
  imports: [],
  controllers: [
    PricingBulkExportController,
    PricingSvcController,
    HealthController,
    PricingReadController,
    PricingWriteController,
    PricingImportController,
  ],
  providers: [
    telemetryLifecycle,
    PricingSvcService,
    PricingReadiness,
    PricingDatabase,
    PricingRepository,
    PricingReads,
    PricingReadGuard,
    PricingMutations,
    PricingImports,
    CommercialPrices,
    PricingOutboxRelay,
    PricingServiceBusRuntime,
    BulkPriceApplyService,
    PricingServiceBusConsumer,
    PricingScheduleReconciler,
    PricingProductInitialization,
    CatalogSkuDeactivated,
    PricingInboxConsumer,
    PricingWriteAuthorization,
    CatalogContextHttp,
    { provide: PRICING_CATALOG_CONTEXT, useExisting: CatalogContextHttp },
    CatalogServiceToken,
    { provide: PRICING_CATALOG_H4, useFactory: () => createH4CatalogClient() },
    {
      provide: PRICING_CATALOG_TOKEN,
      useFactory:
        (
          tokens: CatalogServiceToken,
          h4: ReturnType<typeof createH4CatalogClient>,
        ) =>
        async (sku?: string) =>
          h4 && sku !== undefined ? h4.issue(sku) : tokens.get(),
      inject: [CatalogServiceToken, PRICING_CATALOG_H4],
    },
    {
      provide: PRICING_WRITE_AUTHORIZER,
      useFactory: (authorization: PricingWriteAuthorization) =>
        authorization.authorize.bind(authorization),
      inject: [PricingWriteAuthorization],
    },
    { provide: PRICING_FACT_FACTORY, useValue: createPricingPriceChangedFacts },
    {
      provide: PRICING_CONFIG,
      useFactory: () => validateEnvironment(process.env),
    },
  ],
  exports: [PricingRepository, PricingMutations],
})
export class PricingSvcModule {
  static forRoot(env: NodeJS.ProcessEnv): DynamicModule {
    return {
      module: PricingSvcModule,
      providers: [
        { provide: PRICING_CONFIG, useValue: validateEnvironment(env) },
      ],
    };
  }
}
