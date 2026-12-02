import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { DefaultAzureCredential } from '@azure/identity';

const root = process.cwd();
const queue = 'g6.price-audit.from.pricing';
const namespace = 'g6-local-emulator.servicebus.windows.net';
const connectionString =
  'Endpoint=sb://localhost;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;';

function requireLocalMode() {
  if (process.env.G6_H6_REAL_PILOT !== '1')
    throw new Error('Para ejecutar requiere G6_H6_REAL_PILOT=1.');
  if (
    process.env.NODE_ENV !== 'development' ||
    process.env.MESSAGING_PROVIDER !== 'AZURE_SERVICE_BUS' ||
    process.env.G6_SERVICE_BUS_EMULATOR_ENABLED !== 'true' ||
    process.env.G6_SERVICE_BUS_EMULATOR_CONNECTION_STRING !== connectionString ||
    process.env.G6_SERVICE_BUS_PRODUCTION_ENABLED !== 'false' ||
    process.env.G6_SERVICE_BUS_PILOT_ENABLED !== 'true' ||
    process.env.SERVICE_BUS_NAMESPACE_FQDN !== namespace ||
    process.env.G6_ISOLATED_SERVICE_BUS_URL !== undefined ||
    process.env.PRICING_AMQP_URL !== undefined ||
    process.env.PRICE_AUDIT_AMQP_URL !== undefined
  )
    throw new Error('Configuración fuera del perfil local permitido.');
  return {
    pricingUrl: localDatabaseUrl(
      'G6_H6_PRICING_DATABASE_URL',
      'pricing_dev_login',
    ),
    auditUrl: localDatabaseUrl(
      'G6_H6_PRICE_AUDIT_DATABASE_URL',
      'price_audit_dev_login',
    ),
  };
}

function localDatabaseUrl(key, username) {
  const value = process.env[key];
  let url;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new Error(`${key} no es una URL PostgreSQL válida.`);
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    !['54329', '54330'].includes(url.port) ||
    url.pathname !== '/g6_local' ||
    decodeURIComponent(url.username) !== username ||
    url.searchParams.get('sslmode') !== 'disable' ||
    [...url.searchParams.keys()].some((param) => param !== 'sslmode')
  )
    throw new Error(`${key} debe ser la conexión local g6_local del rol esperado.`);
  return value;
}

async function waitFor(label, operation, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const result = await operation();
      if (result) return result;
    } catch {
      // Reintenta solo durante la ventana de arranque local.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`${label}: no se confirmó dentro de ${timeoutMs} ms.`);
}

const { pricingUrl, auditUrl } = requireLocalMode();
const pricingPool = new Pool({
  connectionString: pricingUrl,
  ssl: false,
  max: 1,
  connectionTimeoutMillis: 2000,
});
const auditPool = new Pool({
  connectionString: auditUrl,
  ssl: false,
  max: 1,
  connectionTimeoutMillis: 2000,
});
let pricingDb;
let auditDb;
let pricingRuntime;
let auditRuntime;
let replayClient;
let replaySender;
let replayReceiver;

try {
  const [pricingIdentity, auditIdentity] = await Promise.all([
    pricingPool.query(
      'SELECT current_user, current_database(), inet_server_port() AS port',
    ),
    auditPool.query(
      'SELECT current_user, current_database(), inet_server_port() AS port',
    ),
  ]);
  if (
    pricingIdentity.rows[0]?.current_user !== 'pricing_dev_login' ||
    pricingIdentity.rows[0]?.current_database !== 'g6_local' ||
    auditIdentity.rows[0]?.current_user !== 'price_audit_dev_login' ||
    auditIdentity.rows[0]?.current_database !== 'g6_local' ||
    Number(pricingIdentity.rows[0]?.port) !== 5432 ||
    Number(auditIdentity.rows[0]?.port) !== 5432
  )
    throw new Error('Conexión PostgreSQL local inesperada.');
  console.log('PostgreSQL Pricing y Price Audit: PASS (loopback, roles separados, g6_local).');

  const pricingPath = (path) => pathToFileURL(resolve(root, 'dist/apps/pricing-svc', path)).href;
  const auditPath = (path) => pathToFileURL(resolve(root, 'dist/apps/price-audit-svc', path)).href;
  const [
    { PricingDatabase },
    { PricingRepository },
    { PricingMutations },
    { PricingServiceBusRuntime },
    { createPricingPriceChangedFacts },
    { pricingEnvelope },
    { outbox },
    { outboxDeliveries },
    { createG6ServiceBusClient },
    { AuditDatabase },
    { AuditRepository },
    { AuditServiceBusRuntime, AuditServiceBusHandler },
    { auditLog, inbox },
    drizzle,
  ] = await Promise.all([
    import(pricingPath('persistence/pricing.database.js')),
    import(pricingPath('persistence/pricing.repository.js')),
    import(pricingPath('application/pricing-mutations.js')),
    import(pricingPath('messaging/service-bus-relay.js')),
    import(pricingPath('messaging/pricing-fact.js')),
    import(pricingPath('messaging/outbox-relay.js')),
    import(pricingPath('persistence/pricing.schema.js')),
    import(pricingPath('messaging/service-bus-deliveries.js')),
    import(pricingPath('g6-local-service-bus-client.js')),
    import(auditPath('persistence/audit.database.js')),
    import(auditPath('persistence/audit.repository.js')),
    import(auditPath('messaging/service-bus-consumer.js')),
    import(auditPath('persistence/audit.schema.js')),
    import('drizzle-orm'),
  ]);
  const { eq, and } = drizzle;
  const serviceBus = { namespace };
  const pricingConfig = {
    nodeEnv: 'development',
    port: 3001,
    databaseUrl: pricingUrl,
    databaseSsl: false,
    priceChangedPublishingEnabled: true,
    serviceBus,
  };
  const auditConfig = {
    nodeEnv: 'development',
    port: 3002,
    databaseUrl: auditUrl,
    databaseSsl: false,
    securityMode: 'G7_AUTHENTICATED',
    hotRetentionMonths: 24,
    archiveRetentionYears: 5,
    serviceBus,
  };

  pricingDb = new PricingDatabase(pricingConfig);
  auditDb = new AuditDatabase(auditConfig);
  if (!(await pricingDb.check()) || !(await auditDb.check()))
    throw new Error('La comprobación de readiness PostgreSQL falló.');
  const pricingRepository = new PricingRepository(pricingDb);
  const auditRepository = new AuditRepository(auditDb);

  const preflightClient = createG6ServiceBusClient(
    namespace,
    new DefaultAzureCredential(),
  );
  const preflightReceiver = preflightClient.createReceiver(queue, {
    receiveMode: 'peekLock',
    skipParsingBodyAsJson: true,
  });
  const existingMessages = await preflightReceiver.peekMessages(10);
  await preflightReceiver.close();
  await preflightClient.close();
  if (existingMessages.length > 0)
    throw new Error(
      `La cola ${queue} ya contiene mensajes; no se consumieron ni modificaron.`,
    );
  console.log('Service Bus Emulator: PASS (cola piloto disponible y vacía antes de la prueba).');

  auditRuntime = new AuditServiceBusRuntime(auditConfig, auditRepository);
  auditRuntime.onApplicationBootstrap();
  await waitFor('Consumer Price Audit', () => auditRuntime.available);
  pricingRuntime = new PricingServiceBusRuntime(pricingConfig, pricingRepository);
  pricingRuntime.onApplicationBootstrap();
  await waitFor('Relay Pricing', () => pricingRuntime.available);

  const sku = `H6PILOT-${randomUUID()}`;
  const productId = randomUUID();
  const correlationId = randomUUID();
  const operationId = randomUUID();
  const userId = randomUUID();
  const now = new Date();
  const input = {
    precioRegular: '49.95',
    accionPrecioOferta: 'ELIMINAR',
    currency: 'PEN',
    motivoCambio: 'ALTA_PRODUCTO',
    usuarioId: userId,
  };
  const mutations = new PricingMutations(pricingRepository, pricingConfig);
  await mutations.update(
    { sku },
    'MARKETPLACE',
    input,
    0n,
    now,
    (before, after) =>
      createPricingPriceChangedFacts(before, after, {
        actor: userId,
        correlationId,
        at: now,
        operation: 'actualizarPrecioSku',
        productId,
        operationId,
      }),
  );
  const [stored] = await pricingDb.db
    .select()
    .from(outbox)
    .where(eq(outbox.correlationId, correlationId));
  if (
    !stored ||
    stored.eventName !== 'pricing.price.changed' ||
    stored.kind !== 'event' ||
    stored.payload.sku !== sku
  )
    throw new Error('Pricing no creó el evento Outbox esperado.');
  console.log(`Pricing lógica real + Outbox: PASS (SKU ${sku}, correlation ${correlationId}).`);

  const auditDelivery = await waitFor(
    'Publicación de Pricing en la cola piloto',
    async () => {
      const [delivery] = await pricingDb.db
        .select()
        .from(outboxDeliveries)
        .where(
          and(
            eq(outboxDeliveries.messageId, stored.messageId),
            eq(outboxDeliveries.destination, queue),
          ),
        );
      return delivery?.sentAt ? delivery : undefined;
    },
    45000,
  );
  const firstAudit = await waitFor(
    'Recepción y persistencia de Price Audit',
    async () => {
      const rows = await auditDb.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.sku, sku));
      return rows.length === 1 ? rows[0] : undefined;
    },
  );
  const [firstInbox] = await auditDb.db
    .select()
    .from(inbox)
    .where(
      and(
        eq(inbox.messageId, stored.messageId),
        eq(inbox.handler, 'price-audit-svc'),
      ),
    );
  if (
    !firstInbox ||
    firstInbox.correlationId !== correlationId ||
    Number(firstAudit.next) !== 49.95 ||
    firstAudit.productId !== productId
  )
    throw new Error('Price Audit no persistió el efecto esperado en PostgreSQL.');
  console.log(
    `Relay y consumidor Price Audit: PASS (sent_at ${auditDelivery.sentAt.toISOString()}, Inbox 1, Audit 1, precio ${firstAudit.next}).`,
  );

  await pricingRuntime.onModuleDestroy();
  pricingRuntime = undefined;
  await auditRuntime.onModuleDestroy();
  auditRuntime = undefined;

  replayClient = createG6ServiceBusClient(
    namespace,
    new DefaultAzureCredential(),
  );
  replaySender = replayClient.createSender(queue);
  await replaySender.sendMessages({
    body: pricingEnvelope(stored),
    messageId: stored.messageId,
    correlationId: stored.correlationId,
    subject: stored.eventName,
    contentType: 'application/json',
    applicationProperties: {
      producer: 'pricing-svc',
      schema_version: stored.schemaVersion,
      route_version: 1,
    },
  });
  replayReceiver = replayClient.createReceiver(queue, {
    receiveMode: 'peekLock',
    skipParsingBodyAsJson: true,
  });
  const [duplicate] = await replayReceiver.receiveMessages(1, {
    maxWaitTimeInMs: 10000,
  });
  if (!duplicate || duplicate.messageId !== stored.messageId)
    throw new Error('No se recibió el replay del mismo messageId.');
  const disposition = await new AuditServiceBusHandler(
    auditRepository,
    replayReceiver,
  ).handle(duplicate);
  if (disposition !== 'completed')
    throw new Error(`El replay terminó como ${disposition}.`);
  const [finalInbox, finalRows] = await Promise.all([
    auditDb.db
      .select()
      .from(inbox)
      .where(
        and(
          eq(inbox.messageId, stored.messageId),
          eq(inbox.handler, 'price-audit-svc'),
        ),
      ),
    auditDb.db.select().from(auditLog).where(eq(auditLog.sku, sku)),
  ]);
  if (finalInbox.length !== 1 || finalRows.length !== 1)
    throw new Error('La deduplicación generó Inbox/Audit duplicados.');
  console.log('Replay mismo messageId: PASS (handler completó; Inbox 1, Audit 1).');
  console.log('E2E local Pricing → Service Bus Emulator → Price Audit: PASS (no es E2E HTTP autenticado G7).');
} finally {
  await replayReceiver?.close().catch(() => undefined);
  await replaySender?.close().catch(() => undefined);
  await replayClient?.close().catch(() => undefined);
  await pricingRuntime?.onModuleDestroy().catch(() => undefined);
  await auditRuntime?.onModuleDestroy().catch(() => undefined);
  await Promise.allSettled([
    pricingDb?.onApplicationShutdown(),
    auditDb?.onApplicationShutdown(),
    pricingPool.end(),
    auditPool.end(),
  ]);
}

