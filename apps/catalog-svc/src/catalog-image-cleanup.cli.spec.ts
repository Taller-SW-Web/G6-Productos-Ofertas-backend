import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { CatalogAmqpRuntime } from './catalog-amqp.js';
import { CatalogImageMaintenanceModule } from './catalog-image-maintenance.module.js';
import { CatalogImageService } from './catalog-image.service.js';
import { CatalogServiceBusRuntime } from './catalog-service-bus.runtime.js';
import { H4SkuListener } from './h4-sku-listener.js';

describe('CatalogImageMaintenanceModule (CLI aislado)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('inicia solo los providers de mantenimiento sin inicializar Service Bus, AMQP ni H4SkuListener', async () => {
    process.env.MESSAGING_PROVIDER = 'AZURE_SERVICE_BUS';
    process.env.SERVICE_BUS_NAMESPACE_FQDN =
      'fixture-catalog.servicebus.windows.net';
    process.env.CATALOG_AMQP_ENABLED = 'true';
    process.env.CATALOG_AMQP_URL = 'amqps://user:pass@rabbit.local.test/vhost';
    process.env.CATALOG_H4_SOCKET_PATH = '/tmp/h4-should-not-start.sock';

    const app = await NestFactory.createApplicationContext(
      CatalogImageMaintenanceModule,
      { logger: false },
    );
    try {
      expect(app.get(CatalogImageService)).toBeInstanceOf(CatalogImageService);
      expect(() =>
        app.get(CatalogServiceBusRuntime, { strict: false }),
      ).toThrow();
      expect(() => app.get(CatalogAmqpRuntime, { strict: false })).toThrow();
      expect(() => app.get(H4SkuListener, { strict: false })).toThrow();
    } finally {
      await app.close();
    }
  });
});
