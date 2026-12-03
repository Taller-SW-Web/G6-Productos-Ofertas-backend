import { initialize, shutdownTelemetry } from '../runtime.mjs';
await initialize(process.env.H6_SERVICE);
const { Test } = await import('@nestjs/testing');
let app;
if (process.env.H6_SERVICE === 'catalog-svc') {
  const { AppModule } =
    await import('../../../dist/apps/catalog-svc/app.module.js');
  const { Database } =
    await import('../../../dist/apps/catalog-svc/database.js');
  const { CATALOG_SECURITY_CONFIG } =
    await import('../../../dist/apps/catalog-svc/catalog-auth.js');
  const { CATALOG_AMQP_SETTINGS } =
    await import('../../../dist/apps/catalog-svc/catalog-amqp.js');
  const { CATALOG_TAXONOMY_CONFIG } =
    await import('../../../dist/apps/catalog-svc/taxonomy-config.js');
  const { CATALOG_READ_DEMO } =
    await import('../../../dist/apps/catalog-svc/catalog-read-demo.js');
  const { catalogCorrelation } =
    await import('../../../dist/apps/catalog-svc/bootstrap.js');
  const database = new Database({
    pool: { connectionString: process.env.H6_PG_URL },
    expectedRole: 'catalog_app',
    database: 'postgres',
    user: 'catalog_app',
    password: 'unused-test-metadata',
    mode: 'direct',
  });
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(Database)
    .useValue(database)
    .overrideProvider(CATALOG_SECURITY_CONFIG)
    .useValue({
      issuer: process.env.H6_JWKS_BASE,
      jwksUrl: process.env.H6_JWKS_BASE + '/jwks',
    })
    .overrideProvider(CATALOG_AMQP_SETTINGS)
    .useValue({})
    .overrideProvider(CATALOG_TAXONOMY_CONFIG)
    .useValue({ origin: process.env.H6_JWKS_BASE })
    .overrideProvider(CATALOG_READ_DEMO)
    .useValue({ enabled: false, restricted: false })
    .compile();
  app = module.createNestApplication({ logger: false });
  app.use(catalogCorrelation);
} else {
  const { ApiGatewayModule } =
    await import('../../../dist/apps/api-gateway/api-gateway.module.js');
  const { GATEWAY_SETTINGS } =
    await import('../../../dist/apps/api-gateway/routing/gateway-settings.js');
  const module = await Test.createTestingModule({ imports: [ApiGatewayModule] })
    .overrideProvider(GATEWAY_SETTINGS)
    .useValue({
      upstreams: { 'catalog-svc': process.env.H6_UPSTREAM },
      issuer: process.env.H6_JWKS_BASE,
      jwksUrl: process.env.H6_JWKS_BASE + '/jwks',
      timeoutMs: 5000,
      maxBytes: 1024 * 1024,
      publicOperations: [],
      demoNoAuthEnabled: false,
    })
    .compile();
  app = module.createNestApplication({ logger: false, bodyParser: false });
}
await app.listen(0, '127.0.0.1');
process.send?.({ port: new URL(await app.getUrl()).port });
process.on('message', async (command) => {
  if (command === 'stop') {
    await app.close();
    await shutdownTelemetry();
    process.send?.({ stopped: true });
    process.disconnect();
  }
});
