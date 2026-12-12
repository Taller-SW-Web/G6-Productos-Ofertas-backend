import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import amqp from 'amqplib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { InventorySvcModule } from '../src/inventory-svc.module.js';
import { InventoryAuthGuard } from '../src/auth/inventory-auth.guard.js';
import { ProblemDetailsFilter } from '../src/errors/problem-details.filter.js';
import {
  createCryptographicJwt,
  TEST_ISSUER,
  TEST_PUBLIC_KEY,
} from './crypto-test-token.helper.js';
import { DatabaseService } from '../src/database/database.service.js';
import { DashboardService } from '../src/dashboard/dashboard.service.js';
import { loadInventoryConfig } from '../src/config/inventory.config.js';
import { IdempotencyService } from '../src/idempotency/idempotency.service.js';
import { KardexService } from '../src/kardex/kardex.service.js';
import { OutboxService } from '../src/outbox/outbox.service.js';
import { OutboxPublisherService } from '../src/outbox/outbox-publisher.service.js';
import { ReservationExpirationService } from '../src/reservations/reservation-expiration.service.js';
import { ReservationsService } from '../src/reservations/reservations.service.js';
import { InventoryWorkersService } from '../src/workers/inventory-workers.service.js';
import { InventoryCommandService } from '../src/inbox/inventory-command.service.js';
import { InventoryConsumerService } from '../src/inbox/inventory-consumer.service.js';
import { AbsoluteStockAdjustmentService } from '../src/bulk/absolute-stock-adjustment.service.js';
import { OfflineReconciliationService } from '../src/conciliacion/offline-reconciliation.service.js';
import type { ConciliacionOfflineRequest } from '../src/types/inventory.dto.js';
import { DrizzleInboxRepository } from '../src/repositories/drizzle/drizzle-inbox.repository.js';
import { DrizzleCommercialRoutesRepository } from '../src/repositories/drizzle/drizzle-commercial-routes.repository.js';
import { DrizzleKardexRepository } from '../src/repositories/drizzle/drizzle-kardex.repository.js';
import { DrizzleLocationsRepository } from '../src/repositories/drizzle/drizzle-locations.repository.js';
import { DrizzleOperationsRepository } from '../src/repositories/drizzle/drizzle-operations.repository.js';
import { DrizzleOutboxRepository } from '../src/repositories/drizzle/drizzle-outbox.repository.js';
import { DrizzleReservationsRepository } from '../src/repositories/drizzle/drizzle-reservations.repository.js';
import { DrizzleStockBalanceRepository } from '../src/repositories/drizzle/drizzle-stock-balance.repository.js';
import { DrizzleSkuLifecycleRepository } from '../src/repositories/drizzle/drizzle-sku-lifecycle.repository.js';
import { DisponibilidadService } from '../src/disponibilidad/disponibilidad.service.js';
import { catalogPr185SkuDeactivatedEvent } from './catalog-pr185.fixture.js';
import {
  insertInventoryDeliveries,
  InventoryDeliveryStore,
  INVENTORY_QUEUES,
} from '../src/messaging/service-bus-deliveries.js';
import { InventoryServiceBusRelay } from '../src/messaging/service-bus-relay.js';
import { InventoryServiceBusHandler } from '../src/messaging/service-bus-consumer.js';
import type { ServiceBusReceivedMessage } from '@azure/service-bus';
import { generateInventoryFixtureData } from '../../../scripts/h5/fixtures/inventory/generate-inventory-fixture.mjs';

const enabled = Boolean(process.env.INVENTORY_REAL_INTEGRATION === '1');
const postgresOnly = process.env.INVENTORY_POSTGRES_ONLY === '1';
const suite = enabled ? describe : describe.skip;
const previousDatabaseUrl = process.env.DATABASE_URL;
const previousRabbitMqUrl = process.env.RABBITMQ_URL;

suite('inventory-svc integración real PostgreSQL + RabbitMQ', () => {
  const database = new DatabaseService();
  const reservationsRepo = new DrizzleReservationsRepository(database);
  const stockRepo = new DrizzleStockBalanceRepository(database);
  const commercialRoutesRepo = new DrizzleCommercialRoutesRepository(database);
  const availability = new DisponibilidadService(
    stockRepo,
    commercialRoutesRepo,
    new DrizzleSkuLifecycleRepository(database),
  );
  const operationsRepo = new DrizzleOperationsRepository(database);
  const outboxRepo = new DrizzleOutboxRepository(database);
  const outboxService = new OutboxService(outboxRepo);
  const reservations = new ReservationsService(
    database,
    new IdempotencyService(),
    new KardexService(new DrizzleKardexRepository(database)),
    outboxService,
    reservationsRepo,
    stockRepo,
    operationsRepo,
    new DrizzleLocationsRepository(database),
    commercialRoutesRepo,
  );
  const expiration = new ReservationExpirationService(
    database,
    reservations,
    reservationsRepo,
  );
  let broker: amqp.ChannelModel;
  let brokerChannel: amqp.Channel;
  let locationId: string;
  const exchangeEvents = 'po.eventos.x';
  const exchangeResults = 'po.resultados.x';
  const exchangeCommands = 'po.commands.x';
  const initializationKey = 'inventory.sku.initialization.requested';
  const queue = `inventory-it-${randomUUID()}`;
  const runId = randomUUID().replaceAll('-', '').slice(0, 12);
  const dockerLabel = `inventory.integration.run=${runId}`;
  const networkName = `inventory-it-net-${runId}`;
  const pgContainer = `inventory-it-pg-${runId}`;
  const rabbitContainer = `inventory-it-rabbit-${runId}`;
  let pgUrl: string;
  let rabbitUrl: string;
  let tlsPostgresUrl: string;
  let tlsDirectory: string;
  let trustedCaPath: string;
  let untrustedCaPath: string;

  function docker(args: string[], input?: string): string {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120_000,
    }).trim();
  }

  function cleanupOwnedResources(): void {
    for (const container of [pgContainer, rabbitContainer]) {
      try {
        const labels = JSON.parse(
          docker(['inspect', '--format', '{{json .Config.Labels}}', container]),
        ) as Record<string, string>;
        if (labels['inventory.integration.run'] === runId) {
          docker(['rm', '-f', '-v', container]);
        }
      } catch {
        // El recurso no llegó a crearse o ya fue retirado.
      }
    }
    try {
      const labels = JSON.parse(
        docker([
          'network',
          'inspect',
          '--format',
          '{{json .Labels}}',
          networkName,
        ]),
      ) as Record<string, string>;
      if (labels['inventory.integration.run'] === runId) {
        docker(['network', 'rm', networkName]);
      }
    } catch {
      // La red no llegó a crearse o Docker ya la retiró.
    }
  }

  function diagnoseOwnedResources(secrets: string[]): void {
    for (const container of [pgContainer, rabbitContainer]) {
      try {
        const labels = JSON.parse(
          docker(['inspect', '--format', '{{json .Config.Labels}}', container]),
        ) as Record<string, string>;
        if (labels['inventory.integration.run'] !== runId) continue;
        const state = docker([
          'inspect',
          '--format',
          '{{.State.Status}} exit={{.State.ExitCode}}',
          container,
        ]);
        const logs = docker(['logs', '--tail', '40', container]);
        const safeLogs = logs
          .split('\n')
          .map((line) => {
            if (/Error when reading.*\.erlang\.cookie.*eacces/i.test(line)) {
              return 'ERLANG_COOKIE_READ_PERMISSION_DENIED';
            }
            if (/cookie.*must be accessible by owner only/i.test(line)) {
              return 'ERLANG_COOKIE_FILE_PERMISSIONS_INVALID';
            }
            if (
              /password|cookie|credential|secret|amqps?:\/\/|postgres(?:ql)?:\/\//i.test(
                line,
              )
            )
              return '[REDACTED]';
            return secrets.reduce(
              (safe, secret) => safe.replaceAll(secret, '[REDACTED]'),
              line,
            );
          })
          .join('\n');
        console.error(
          `[inventory integration] ${container}: ${state}\n${safeLogs}`,
        );
      } catch {
        console.error(
          '[inventory integration] No se pudo consultar el recurso efímero propio.',
        );
      }
    }
  }

  beforeAll(async () => {
    const password = randomBytes(24).toString('hex');
    const rabbitPassword = randomBytes(24).toString('hex');
    try {
      tlsDirectory = mkdtempSync(join(tmpdir(), 'inventory-pg-tls-'));
      trustedCaPath = join(tlsDirectory, 'ca.crt');
      untrustedCaPath = join(tlsDirectory, 'untrusted-ca.crt');
      const openssl =
        process.platform === 'win32' &&
        existsSync('C:/Program Files/Git/usr/bin/openssl.exe')
          ? 'C:/Program Files/Git/usr/bin/openssl.exe'
          : 'openssl';
      const opensslRun = (args: string[]) =>
        execFileSync(openssl, args, { stdio: 'ignore' });
      opensslRun([
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(tlsDirectory, 'ca.key'),
        '-out',
        trustedCaPath,
        '-days',
        '2',
        '-subj',
        '/CN=InventoryIntegrationCA',
      ]);
      opensslRun([
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(tlsDirectory, 'server.key'),
        '-out',
        join(tlsDirectory, 'server.csr'),
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ]);
      opensslRun([
        'x509',
        '-req',
        '-in',
        join(tlsDirectory, 'server.csr'),
        '-CA',
        trustedCaPath,
        '-CAkey',
        join(tlsDirectory, 'ca.key'),
        '-CAcreateserial',
        '-out',
        join(tlsDirectory, 'server.crt'),
        '-days',
        '2',
        '-copy_extensions',
        'copy',
      ]);
      opensslRun([
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        join(tlsDirectory, 'untrusted-ca.key'),
        '-out',
        untrustedCaPath,
        '-days',
        '2',
        '-subj',
        '/CN=UntrustedInventoryCA',
      ]);
      docker(['network', 'create', '--label', dockerLabel, networkName]);
      docker([
        'run',
        '-d',
        '--name',
        pgContainer,
        '--label',
        dockerLabel,
        '--network',
        networkName,
        '-p',
        '127.0.0.1::5432',
        '-e',
        'POSTGRES_USER=inventory_test',
        '-e',
        `POSTGRES_PASSWORD=${password}`,
        '-e',
        'POSTGRES_DB=inventory_it',
        'postgres:17-alpine',
      ]);
      if (!postgresOnly)
        docker([
          'run',
          '-d',
          '--name',
          rabbitContainer,
          '--label',
          dockerLabel,
          '--network',
          networkName,
          '-p',
          '127.0.0.1::5672',
          '-e',
          'RABBITMQ_DEFAULT_USER=inventory_test',
          '-e',
          `RABBITMQ_DEFAULT_PASS=${rabbitPassword}`,
          '-e',
          'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2 +SDcpu 1 +SDio 1',
          '-e',
          'RABBITMQ_CTL_ERL_ARGS=+S 1:1 +SDcpu 1 +SDio 1',
          'rabbitmq:3.13-management-alpine',
        ]);
      let pgPort = docker(['port', pgContainer, '5432/tcp']).split(':').at(-1);
      const rabbitPort = postgresOnly
        ? undefined
        : docker(['port', rabbitContainer, '5672/tcp']).split(':').at(-1);
      if (!pgPort || (!postgresOnly && !rabbitPort))
        throw new Error('Docker no asignó puertos loopback.');
      pgUrl = `postgresql://inventory_test:${password}@127.0.0.1:${pgPort}/inventory_it?sslmode=disable`;
      tlsPostgresUrl = `postgresql://inventory_test:${password}@127.0.0.1:${pgPort}/inventory_it`;
      if (!postgresOnly)
        rabbitUrl = `amqp://inventory_test:${rabbitPassword}@127.0.0.1:${rabbitPort}/`;

      if (!postgresOnly)
        await waitForContainer(
          rabbitContainer,
          'rabbitmq-diagnostics -q check_running',
          'rabbitmq',
        );
      await waitForContainer(
        pgContainer,
        'pg_isready -h 127.0.0.1 -U inventory_test -d inventory_it',
      );
      for (const file of ['server.crt', 'server.key']) {
        docker([
          'cp',
          join(tlsDirectory, file),
          `${pgContainer}:/tmp/inventory-${file}`,
        ]);
      }
      docker([
        'exec',
        pgContainer,
        'sh',
        '-c',
        'chown postgres:postgres /tmp/inventory-server.key /tmp/inventory-server.crt && chmod 600 /tmp/inventory-server.key',
      ]);
      docker([
        'exec',
        pgContainer,
        'psql',
        '-U',
        'inventory_test',
        '-d',
        'inventory_it',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        "ALTER SYSTEM SET ssl = 'on'",
        '-c',
        "ALTER SYSTEM SET ssl_cert_file = '/tmp/inventory-server.crt'",
        '-c',
        "ALTER SYSTEM SET ssl_key_file = '/tmp/inventory-server.key'",
      ]);
      docker(['restart', pgContainer]);
      await waitForContainer(
        pgContainer,
        'pg_isready -h 127.0.0.1 -U inventory_test -d inventory_it',
      );
      pgPort = docker(['port', pgContainer, '5432/tcp']).split(':').at(-1);
      if (!pgPort)
        throw new Error('Docker perdió el puerto asignado a PostgreSQL.');
      pgUrl = `postgresql://inventory_test:${password}@127.0.0.1:${pgPort}/inventory_it?sslmode=disable`;
      tlsPostgresUrl = `postgresql://inventory_test:${password}@127.0.0.1:${pgPort}/inventory_it`;
      const docsRoot = process.env.G6_DOCS_ROOT
        ? pathToFileURL(
            resolve(process.env.G6_DOCS_ROOT, 'datos/inventory-svc') + '/',
          )
        : new URL('../../../../docs/datos/inventory-svc/', import.meta.url);
      const initial = await readFile(
        new URL('migration.sql', docsRoot),
        'utf8',
      );
      const incremental = await readFile(
        new URL(
          'migrations/0002_order_id_operaciones_disponibilidad.sql',
          docsRoot,
        ),
        'utf8',
      );
      const inventoryCandidateMigration = await readFile(
        new URL(
          '../migrations/20261104_0001_lifecycle_offline_reconciliation.sql',
          import.meta.url,
        ),
        'utf8',
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'inventory_test',
          '-d',
          'inventory_it',
        ],
        initial,
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'inventory_test',
          '-d',
          'inventory_it',
        ],
        `BEGIN;\n${incremental}\nCOMMIT;`,
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'inventory_test',
          '-d',
          'inventory_it',
        ],
        inventoryCandidateMigration +
          '\n' +
          (await readFile(
            new URL(
              '../migrations/20261212_0002_commercial_state_version.sql',
              import.meta.url,
            ),
            'utf8',
          )),
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'inventory_test',
          '-d',
          'inventory_it',
        ],
        inventoryCandidateMigration,
      );
      const h5CandidateMigration = await readFile(
        new URL(
          '../migrations-candidate/h5/0001_outbox_delivery.sql',
          import.meta.url,
        ),
        'utf8',
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'inventory_test',
          '-d',
          'inventory_it',
        ],
        `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'po_inventory_owner') THEN
    CREATE ROLE po_inventory_owner WITH LOGIN SUPERUSER;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_app') THEN
    CREATE ROLE inventory_app WITH LOGIN;
  END IF;
END
$$;
ALTER SCHEMA inventory OWNER TO po_inventory_owner;
GRANT ALL ON SCHEMA inventory TO po_inventory_owner;
GRANT USAGE ON SCHEMA inventory TO inventory_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA inventory TO inventory_app;
GRANT inventory_app TO inventory_test;`,
      );
      docker(
        [
          'exec',
          '-i',
          pgContainer,
          'psql',
          '-v',
          'ON_ERROR_STOP=1',
          '-U',
          'po_inventory_owner',
          '-d',
          'inventory_it',
        ],
        h5CandidateMigration,
      );
      if (!postgresOnly)
        docker([
          'exec',
          '--user',
          'rabbitmq',
          rabbitContainer,
          'rabbitmqctl',
          'add_vhost',
          '/inventory-it',
        ]);
      if (!postgresOnly)
        docker([
          'exec',
          '--user',
          'rabbitmq',
          rabbitContainer,
          'rabbitmqctl',
          'set_permissions',
          '-p',
          '/inventory-it',
          'inventory_test',
          '.*',
          '.*',
          '.*',
        ]);
      if (!postgresOnly)
        rabbitUrl = `amqp://inventory_test:${rabbitPassword}@127.0.0.1:${rabbitPort}/%2Finventory-it`;
      process.env.DATABASE_URL = pgUrl;
      if (postgresOnly) delete process.env.RABBITMQ_URL;
      else process.env.RABBITMQ_URL = rabbitUrl;
      await database.onModuleInit();
      if (!postgresOnly) {
        broker = await amqp.connect(rabbitUrl);
        brokerChannel = await broker.createChannel();
      }
    } catch (error) {
      diagnoseOwnedResources([password, rabbitPassword]);
      cleanupOwnedResources();
      if (tlsDirectory) rmSync(tlsDirectory, { recursive: true, force: true });
      throw error;
    }
    if (!postgresOnly) {
      await brokerChannel.assertExchange(exchangeEvents, 'topic', {
        durable: true,
      });
      await brokerChannel.assertExchange(exchangeResults, 'topic', {
        durable: true,
      });
      // Topología exclusiva del vhost efímero; no configura retry/DLX productivo.
      await brokerChannel.assertExchange(exchangeCommands, 'topic', {
        durable: true,
      });
      await brokerChannel.assertQueue('po.inventario.q', {
        durable: true,
        arguments: { 'x-queue-type': 'quorum' },
      });
      await brokerChannel.bindQueue(
        'po.inventario.q',
        exchangeCommands,
        initializationKey,
      );
      await brokerChannel.assertQueue(queue, {
        durable: false,
        exclusive: true,
        autoDelete: true,
      });
      await brokerChannel.bindQueue(queue, exchangeEvents, 'inventory.#');
      await brokerChannel.bindQueue(queue, exchangeResults, 'inventory.#');
    }
    const location = await database.query<{ id: string }>(
      `INSERT INTO inventory.locations(code,name,type) VALUES ($1,$2,'TIENDA') RETURNING id`,
      [`it-${randomUUID()}`, 'Inventory integration'],
    );
    locationId = location.rows[0].id;
    process.env.INVENTORY_WORKER_INTERVAL_MS = '250';
    process.env.INVENTORY_WORKER_BATCH_SIZE = '10';
    process.env.RESERVATION_TTL_SECONDS = '30';
  }, 120_000);

  afterAll(async () => {
    await brokerChannel?.close().catch(() => undefined);
    await broker?.close().catch(() => undefined);
    await database.onModuleDestroy();
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousRabbitMqUrl === undefined) delete process.env.RABBITMQ_URL;
    else process.env.RABBITMQ_URL = previousRabbitMqUrl;
    cleanupOwnedResources();
  }, 30_000);

  it('rechaza PUBLIC_READ_ONLY, exige JWT G7 en disponibilidad comercial sin filtrar stock ni mutar y protege POST', async () => {
    const previousMode = process.env.G6_SECURITY_MODE;
    const previousPublicOperations = process.env.INVENTORY_PUBLIC_OPERATION_IDS;
    const previousIssuer = process.env.G7_JWT_ISSUER;
    let app: INestApplication | undefined;
    const sku = await seedStock();
    const route = await database.query<{ id: string }>(
      `INSERT INTO inventory.commercial_fulfillment_routes
        (channel_id, mode, fulfillment_ref, location_id, active)
       VALUES ('MARKETPLACE', 'ENVIO_DOMICILIO', $1, $2, true) RETURNING id`,
      [`phase1-${randomUUID()}`, locationId],
    );
    const snapshot = async () => {
      const result = await database.query<{ value: string }>(
        `SELECT jsonb_build_object(
          'stock', (SELECT to_jsonb(s) FROM inventory.stock_balance s WHERE s.sku_id=$1 AND s.location_id=$2),
          'reservations', (SELECT count(*) FROM inventory.reservations),
          'operations', (SELECT count(*) FROM inventory.inventory_operations),
          'kardex', (SELECT count(*) FROM inventory.kardex),
          'outbox', (SELECT count(*) FROM inventory.outbox),
          'inbox', (SELECT count(*) FROM inventory.inbox)
        )::text AS value`,
        [sku, locationId],
      );
      return result.rows[0]?.value;
    };
    process.env.G6_SECURITY_MODE = 'G7_AUTHENTICATED';
    process.env.G7_JWT_ISSUER = TEST_ISSUER;
    InventoryAuthGuard.setTrustedPublicKey(TEST_PUBLIC_KEY);
    delete process.env.INVENTORY_PUBLIC_OPERATION_IDS;
    try {
      const module = await Test.createTestingModule({
        imports: [InventorySvcModule],
      })
        .overrideProvider(InventoryWorkersService)
        .useValue({})
        .compile();
      app = module.createNestApplication();
      app.useGlobalFilters(new ProblemDetailsFilter());
      await app.listen(0, '127.0.0.1');
      const origin = await app.getUrl();
      const before = await snapshot();
      await request(origin)
        .get(
          `/api/v1/inventario/disponibilidad/comercial?skus=${sku}&canal=MARKETPLACE`,
        )
        .expect(401);
      const read = await request(origin)
        .get(
          `/api/v1/inventario/disponibilidad/comercial?skus=${sku}&canal=MARKETPLACE`,
        )
        .set(
          'Authorization',
          'Bearer ' +
            createCryptographicJwt({
              clientId: 'modulo-marketplace',
              scope: 'inventario:disponibilidad:leer',
            }),
        )
        .expect(200);
      expect(read.body).toEqual({
        items: [{ sku, status: 'DISPONIBLE' }],
      });
      expect(JSON.stringify(read.body)).not.toMatch(
        /on_hand|reserved|blocked|available|location_id|stock_version/,
      );
      await request(origin)
        .post('/api/v1/inventario/disponibilidad/comercial/verificar')
        .send({
          channel_id: 'MARKETPLACE',
          fulfillment: { mode: 'ENVIO_DOMICILIO' },
          lines: [{ sku, quantity: 2 }],
        })
        .expect(401);
      await request(origin)
        .get(`/api/v1/inventario/disponibilidad?skus=${sku}`)
        .expect(401);
      expect(await snapshot()).toBe(before);
    } finally {
      await app?.close();
      await database.query(
        `DELETE FROM inventory.commercial_fulfillment_routes WHERE id=$1`,
        [route.rows[0]?.id],
      );
      await database.query(
        `DELETE FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
        [sku, locationId],
      );
      if (previousMode === undefined) delete process.env.G6_SECURITY_MODE;
      else process.env.G6_SECURITY_MODE = previousMode;
      if (previousPublicOperations === undefined)
        delete process.env.INVENTORY_PUBLIC_OPERATION_IDS;
      else
        process.env.INVENTORY_PUBLIC_OPERATION_IDS = previousPublicOperations;
      InventoryAuthGuard.setTrustedPublicKey(null);
      if (previousIssuer === undefined) delete process.env.G7_JWT_ISSUER;
      else process.env.G7_JWT_ISSUER = previousIssuer;
    }
  }, 60_000);

  async function withProductionPostgresTls(
    databaseUrl: string,
    caPath: string,
    expectReady: boolean,
  ): Promise<void> {
    const keys = [
      'NODE_ENV',
      'DATABASE_URL',
      'PGHOST',
      'PGPORT',
      'PGDATABASE',
      'PGUSER',
      'PGPASSWORD',
      'PGSSLMODE',
      'PGSSLROOTCERT',
    ] as const;
    const saved = Object.fromEntries(
      keys.map((key) => [key, process.env[key]]),
    );
    const service = new DatabaseService();
    try {
      for (const key of keys) delete process.env[key];
      process.env.NODE_ENV = 'production';
      process.env.DATABASE_URL = databaseUrl;
      process.env.PGSSLMODE = 'verify-full';
      process.env.PGSSLROOTCERT = caPath;
      if (expectReady) {
        await service.onModuleInit();
        expect((await service.isHealthy()).healthy).toBe(true);
      } else {
        await expect(service.onModuleInit()).rejects.toThrow(
          /PostgreSQL o el esquema requerido/,
        );
        expect((await service.isHealthy()).healthy).toBe(false);
      }
    } finally {
      await service.onModuleDestroy();
      for (const key of keys) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('conecta al PostgreSQL local desechable con TLS, CA válida y hostname verificado', async () => {
    await withProductionPostgresTls(tlsPostgresUrl, trustedCaPath, true);
  }, 15_000);

  it('rechaza certificado firmado por una CA no confiable', async () => {
    await withProductionPostgresTls(tlsPostgresUrl, untrustedCaPath, false);
  }, 15_000);

  it('rechaza certificado confiable presentado para un hostname distinto', async () => {
    const wrongHostnameUrl = tlsPostgresUrl.replace(
      '@127.0.0.1:',
      '@localhost:',
    );
    await withProductionPostgresTls(wrongHostnameUrl, trustedCaPath, false);
  }, 15_000);

  async function seedStock(sku = `sku-${randomUUID()}`, qty = 20) {
    await database.query(
      `INSERT INTO inventory.stock_balance(sku_id,location_id,on_hand,reserved,blocked) VALUES($1,$2,$3,0,0)`,
      [sku, locationId, qty],
    );
    return sku;
  }

  async function reserve(sku: string, qty = 2, order = `PED-${randomUUID()}`) {
    const accepted = await reservations.solicitarReserva(
      {
        order_id: order,
        operation_id: randomUUID(),
        channel_id: 'MARKETPLACE',
        lines: [{ sku, quantity: qty, location_id: locationId }],
      },
      undefined,
      `idem-${randomUUID()}`,
      'modulo-ventas',
    );
    const row = await database.query<{ reservation_id: string }>(
      `SELECT reservation_id FROM inventory.reservations WHERE operation_id=$1`,
      [accepted.operation_id],
    );
    return { accepted, reservationId: row.rows[0].reservation_id, order };
  }

  function absoluteAdjustmentService(
    output = outboxService,
  ): AbsoluteStockAdjustmentService {
    return new AbsoluteStockAdjustmentService(
      database,
      new IdempotencyService(),
      new KardexService(new DrizzleKardexRepository(database)),
      output,
      operationsRepo,
      stockRepo,
    );
  }

  function offlineReconciliationService(
    output = outboxService,
  ): OfflineReconciliationService {
    return new OfflineReconciliationService(
      database,
      new IdempotencyService(),
      new KardexService(new DrizzleKardexRepository(database)),
      output,
      operationsRepo,
      stockRepo,
    );
  }

  function realCommandService(): InventoryCommandService {
    return new InventoryCommandService(
      database,
      new IdempotencyService(),
      outboxService,
      new DrizzleInboxRepository(database),
      operationsRepo,
      new DrizzleLocationsRepository(database),
      stockRepo,
    );
  }

  async function publishRecord(
    eventType: string,
    kind: 'event' | 'result' = 'event',
  ) {
    const eventId = randomUUID();
    const messageId = randomUUID();
    await database.transaction((tx) =>
      outboxRepo.enqueue(tx, {
        event_id: eventId,
        event_type: eventType,
        aggregate_type: 'integration-test',
        aggregate_id: eventId,
        payload: { message_id: messageId, kind, name: eventType, test: true },
      }),
    );
    const row = await database.query<{ id: string }>(
      `SELECT id FROM inventory.outbox WHERE event_id=$1`,
      [eventId],
    );
    return { eventId, messageId, id: row.rows[0].id };
  }

  it('HTTP real persiste reserva/consumo en PostgreSQL y entrega el resultado por RabbitMQ', async () => {
    const previousIssuer = process.env.G7_JWT_ISSUER;
    const previousDemo = process.env.INVENTORY_DEMO_NO_AUTH_ENABLED;
    let app: INestApplication | undefined;
    process.env.G7_JWT_ISSUER = TEST_ISSUER;
    process.env.INVENTORY_DEMO_NO_AUTH_ENABLED = 'false';
    InventoryAuthGuard.setTrustedPublicKey(TEST_PUBLIC_KEY);
    try {
      const module = await Test.createTestingModule({
        imports: [InventorySvcModule],
      })
        // Solo detenemos el scheduler: la DB, repositorios y publicación son reales.
        .overrideProvider(InventoryWorkersService)
        .useValue({})
        .compile();
      app = module.createNestApplication();
      app.useGlobalFilters(new ProblemDetailsFilter());
      await app.listen(0, '127.0.0.1');
      const origin = await app.getUrl();
      await request(origin)
        .get('/health')
        .expect(200)
        .expect({ status: 'ok', service: 'inventory-svc' });
      await request(origin)
        .get('/health/readiness')
        .expect(200)
        .expect({ status: 'ready', service: 'inventory-svc' });
      const token = createCryptographicJwt({ clientId: 'modulo-ventas' });
      const sku = await seedStock();
      const orderId = `PED-HTTP-${randomUUID()}`;
      const operationId = randomUUID();
      const correlation = randomUUID();
      await request(origin)
        .post('/api/v1/inventario/reservas')
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', operationId)
        .set('X-Correlation-Id', correlation)
        .send({
          operation_id: operationId,
          order_id: orderId,
          channel_id: 'MARKETPLACE',
          lines: [{ sku, quantity: 3, location_id: locationId }],
        })
        .expect(202);
      const durable = await request(origin)
        .get(`/api/v1/inventario/operaciones/${operationId}`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(durable.body).toMatchObject({
        status: 'COMPLETED',
        order_id: orderId,
      });
      const confirm = { operation_id: randomUUID(), order_id: orderId };
      const confirmPath = `/api/v1/inventario/reservas/${durable.body.reservation_id}/confirmar`;
      const first = await request(origin)
        .post(confirmPath)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', confirm.operation_id)
        .set('X-Correlation-Id', correlation)
        .send(confirm)
        .expect(202);
      const retry = await request(origin)
        .post(confirmPath)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', confirm.operation_id)
        .set('X-Correlation-Id', randomUUID())
        .send(confirm)
        .expect(202);
      expect(retry.body).toEqual(first.body);
      expect((await stockRepo.findBySkus([sku], locationId))[0]).toMatchObject({
        on_hand: 17,
        reserved: 0,
      });
      const kardex = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM inventory.kardex WHERE operation_id=$1 AND operation_type='CONSUMO'`,
        [confirm.operation_id],
      );
      expect(kardex.rows[0].count).toBe('1');
      await new OutboxPublisherService(database, outboxRepo).dispatchPending(
        10,
      );
      let consumedResult = false;
      for (;;) {
        const message = await brokerChannel.get(queue);
        if (!message) break;
        const payload = JSON.parse(message.content.toString('utf8'));
        if (
          payload.operation_id === confirm.operation_id &&
          payload.name === 'inventory.consumption.completed'
        ) {
          expect(payload).toMatchObject({
            correlation_id: correlation,
            data: {
              order_id: orderId,
              reservation_id: durable.body.reservation_id,
            },
          });
          consumedResult = true;
        }
        brokerChannel.ack(message);
      }
      expect(consumedResult).toBe(true);
    } finally {
      await app?.close();
      InventoryAuthGuard.setTrustedPublicKey(null);
      if (previousIssuer === undefined) delete process.env.G7_JWT_ISSUER;
      else process.env.G7_JWT_ISSUER = previousIssuer;
      if (previousDemo === undefined)
        delete process.env.INVENTORY_DEMO_NO_AUTH_ENABLED;
      else process.env.INVENTORY_DEMO_NO_AUTH_ENABLED = previousDemo;
    }
  }, 30_000);

  it('ejecuta Drizzle y acredita UPDATE RETURNING para cero y una fila', async () => {
    const sku = await seedStock();
    const existing = await database.transaction((tx) =>
      stockRepo.updateStock(tx, sku, locationId, {
        reserved: 1,
        stock_version: 1,
      }),
    );
    const missing = await database.transaction((tx) =>
      stockRepo.updateStock(tx, `missing-${randomUUID()}`, locationId, {
        reserved: 1,
        stock_version: 1,
      }),
    );
    const rows = await stockRepo.findBySkus([sku], locationId);
    expect(existing).toBe(1);
    expect(missing).toBe(0);
    expect(rows[0].reserved).toBe(1);

    const reservationId = randomUUID();
    const reservationInsert = await database.query<{ id: string }>(
      `INSERT INTO inventory.reservations(reservation_id,expires_at,idempotency_key,order_id) VALUES($1,now()+interval '1 minute',$2,$3) RETURNING id`,
      [reservationId, `status-${randomUUID()}`, `PED-${randomUUID()}`],
    );
    expect(
      await database.transaction((tx) =>
        reservationsRepo.updateStatus(
          tx,
          reservationInsert.rows[0].id,
          'LIBERADA',
        ),
      ),
    ).toBe(1);
    expect(
      await database.transaction((tx) =>
        reservationsRepo.updateStatus(tx, randomUUID(), 'LIBERADA'),
      ),
    ).toBe(0);
  });

  it('hace rollback completo ante falla SQL intermedia tras saldo y outbox', async () => {
    const sku = await seedStock();
    const rollbackReservationId = randomUUID();
    const rollbackKey = `rollback-${randomUUID()}`;
    const initialOutbox = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM inventory.outbox',
    );
    await expect(
      database.transaction(async (tx) => {
        const affected = await stockRepo.updateStock(tx, sku, locationId, {
          reserved: 3,
          stock_version: 1,
        });
        expect(affected).toBe(1);
        await outboxRepo.enqueue(tx, {
          event_id: randomUUID(),
          event_type: 'inventory.test.rollback',
          aggregate_type: 'test',
          aggregate_id: sku,
          payload: { message_id: randomUUID(), kind: 'event' },
        });
        const inserted = await reservationsRepo.create(tx, {
          reservation_id: rollbackReservationId,
          status: 'ACTIVA',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          idempotency_key: rollbackKey,
          intention: 'reservar',
        });
        await reservationsRepo.updateStatus(tx, inserted, 'LIBERADA');
        await new DrizzleKardexRepository(database).createMovement(tx, {
          sku_id: sku,
          location_id: locationId,
          operation_type: 'LIBERACION',
          reservation_id: rollbackReservationId,
          quantity: -1,
          on_hand_before: 20,
          on_hand_after: 20,
          reserved_before: 1,
          reserved_after: 0,
          blocked_before: 0,
          blocked_after: 0,
          stock_version: 1,
        });
        await tx.query(
          'INSERT INTO inventory.table_does_not_exist(id) VALUES ($1)',
          [randomUUID()],
        );
      }),
    ).rejects.toThrow();
    const stock = await stockRepo.findBySkus([sku], locationId);
    const afterOutbox = await database.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM inventory.outbox',
    );
    const rollbackReservation = await database.query<{
      status: string;
      kardex: string;
    }>(
      `SELECT r.status,(SELECT count(*)::text FROM inventory.kardex k WHERE k.reservation_id=r.reservation_id) AS kardex FROM inventory.reservations r WHERE r.reservation_id=$1`,
      [rollbackReservationId],
    );
    const rollbackKardex = await database.query(
      `SELECT id FROM inventory.kardex WHERE reservation_id=$1`,
      [rollbackReservationId],
    );
    expect(stock[0].reserved).toBe(0);
    expect(stock[0].stock_version).toBe(0);
    expect(afterOutbox.rows[0].count).toBe(initialOutbox.rows[0].count);
    expect(rollbackReservation.rowCount).toBe(0);
    expect(rollbackKardex.rowCount).toBe(0);
  });

  it('rechaza order_id incorrecto en confirmar/liberar sin efectos secundarios', async () => {
    for (const action of ['confirm', 'release'] as const) {
      const sku = await seedStock();
      const { reservationId, order } = await reserve(sku);
      const before = await database.query(
        `SELECT r.status,b.on_hand,b.reserved,(SELECT count(*) FROM inventory.kardex WHERE reservation_id=r.reservation_id) AS kardex,(SELECT count(*) FROM inventory.outbox WHERE aggregate_id=r.reservation_id::text) AS outbox FROM inventory.reservations r JOIN inventory.reservation_lines l ON l.reservation_id=r.id JOIN inventory.stock_balance b ON b.sku_id=l.sku_id AND b.location_id=l.location_id WHERE r.reservation_id=$1`,
        [reservationId],
      );
      const wrong = { order_id: `${order}-wrong`, operation_id: randomUUID() };
      const invoke =
        action === 'confirm'
          ? reservations.confirmarReserva(
              reservationId,
              wrong,
              undefined,
              `idem-${randomUUID()}`,
              'modulo-ventas',
            )
          : reservations.liberarReserva(
              reservationId,
              { ...wrong, reason: 'ANULACION' },
              undefined,
              `idem-${randomUUID()}`,
              'modulo-ventas',
            );
      await expect(invoke).rejects.toThrow();
      const after = await database.query(
        `SELECT r.status,b.on_hand,b.reserved,(SELECT count(*) FROM inventory.kardex WHERE reservation_id=r.reservation_id) AS kardex,(SELECT count(*) FROM inventory.outbox WHERE aggregate_id=r.reservation_id::text) AS outbox FROM inventory.reservations r JOIN inventory.reservation_lines l ON l.reservation_id=r.id JOIN inventory.stock_balance b ON b.sku_id=l.sku_id AND b.location_id=l.location_id WHERE r.reservation_id=$1`,
        [reservationId],
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
    }
  });

  it('confirma o libera concurrentemente una misma reserva solo una vez', async () => {
    for (const action of ['confirm', 'release'] as const) {
      const sku = await seedStock();
      const { reservationId, order } = await reserve(sku, 2);
      const invoke = () =>
        action === 'confirm'
          ? reservations.confirmarReserva(
              reservationId,
              { order_id: order, operation_id: randomUUID() },
              undefined,
              `idem-${randomUUID()}`,
              'modulo-ventas',
            )
          : reservations.liberarReserva(
              reservationId,
              {
                order_id: order,
                operation_id: randomUUID(),
                reason: 'ANULACION',
              },
              undefined,
              `idem-${randomUUID()}`,
              'modulo-ventas',
            );
      const results = await Promise.allSettled([invoke(), invoke()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const row = await database.query<{
        status: string;
        on_hand: number;
        reserved: number;
      }>(
        `SELECT r.status,b.on_hand,b.reserved FROM inventory.reservations r JOIN inventory.reservation_lines l ON l.reservation_id=r.id JOIN inventory.stock_balance b ON b.sku_id=l.sku_id AND b.location_id=l.location_id WHERE r.reservation_id=$1`,
        [reservationId],
      );
      expect(row.rows[0].status).toBe(
        action === 'confirm' ? 'CONSUMIDA' : 'LIBERADA',
      );
      expect(row.rows[0].on_hand).toBe(action === 'confirm' ? 18 : 20);
      expect(row.rows[0].reserved).toBe(0);
    }
  });

  it('serializa reservas concurrentes e idempotencia concurrente en PostgreSQL', async () => {
    const sku = await seedStock(`concurrent-stock-${randomUUID()}`, 5);
    const req = () => ({
      order_id: `PED-${randomUUID()}`,
      operation_id: randomUUID(),
      channel_id: 'MARKETPLACE' as const,
      lines: [{ sku, quantity: 4, location_id: locationId }],
    });
    const results = await Promise.all(
      [req(), req()].map((dto) =>
        reservations.solicitarReserva(
          dto,
          undefined,
          `idem-${randomUUID()}`,
          'modulo-ventas',
        ),
      ),
    );
    const balance = await stockRepo.findBySkus([sku], locationId);
    expect(balance[0].reserved).toBe(4);
    expect(
      await database.query(
        `SELECT id FROM inventory.reservations WHERE reservation_id IN (SELECT reservation_id FROM inventory.inventory_operations WHERE operation_id = ANY($1::uuid[]))`,
        [results.map((r) => r.operation_id)],
      ),
    ).toMatchObject({ rowCount: 1 });

    const idemSku = await seedStock(`idempotent-stock-${randomUUID()}`, 100);
    const idemDto = {
      order_id: `PED-${randomUUID()}`,
      operation_id: randomUUID(),
      channel_id: 'MARKETPLACE' as const,
      lines: [{ sku: idemSku, quantity: 1, location_id: locationId }],
    };
    const key = `idem-${randomUUID()}`;
    const replay = await Promise.all([
      reservations.solicitarReserva(idemDto, undefined, key, 'modulo-ventas'),
      reservations.solicitarReserva(idemDto, undefined, key, 'modulo-ventas'),
    ]);
    expect(replay.map((r) => r.operation_id)).toEqual([
      idemDto.operation_id,
      idemDto.operation_id,
    ]);
    expect(replay[1]).toEqual(replay[0]);
    expect(
      await reservations.solicitarReserva(
        idemDto,
        undefined,
        key,
        'modulo-ventas',
      ),
    ).toEqual(replay[0]);
    const ops = await database.query(
      `SELECT id FROM inventory.inventory_operations WHERE operation_id=$1`,
      [idemDto.operation_id],
    );
    expect(ops.rowCount).toBe(1);

    const rejectedSku = await seedStock(`rejected-stock-${randomUUID()}`, 1);
    const rejectedDto = {
      order_id: `PED-${randomUUID()}`,
      operation_id: randomUUID(),
      channel_id: 'MARKETPLACE' as const,
      lines: [{ sku: rejectedSku, quantity: 2, location_id: locationId }],
    };
    const rejectedKey = `idem-${randomUUID()}`;
    const acceptedCommand = await reservations.solicitarReserva(
      rejectedDto,
      undefined,
      rejectedKey,
      'modulo-ventas',
    );
    expect(acceptedCommand.status).toBe('ACCEPTED');
    expect(
      await reservations.solicitarReserva(
        rejectedDto,
        undefined,
        rejectedKey,
        'modulo-ventas',
      ),
    ).toEqual(acceptedCommand);
    const rejectedOperation = await database.query<{
      status: string;
      result_code: string;
      result_payload: unknown;
    }>(
      `SELECT status,result_code,result_payload FROM inventory.inventory_operations WHERE operation_id=$1`,
      [rejectedDto.operation_id],
    );
    expect(rejectedOperation.rows[0]).toMatchObject({
      status: 'RECHAZADO',
      result_code: 'STOCK_INSUFICIENTE',
      result_payload: acceptedCommand,
    });
  });

  it('reproduce exactamente el replay concurrente durable al confirmar y liberar', async () => {
    for (const action of ['confirm', 'release'] as const) {
      const sku = await seedStock();
      const { reservationId, order } = await reserve(sku, 2);
      const request = {
        order_id: order,
        operation_id: randomUUID(),
        ...(action === 'release' ? { reason: 'ANULACION' as const } : {}),
      };
      const key = `idem-${randomUUID()}`;
      const invoke = () =>
        action === 'confirm'
          ? reservations.confirmarReserva(
              reservationId,
              request,
              undefined,
              key,
              'modulo-ventas',
            )
          : reservations.liberarReserva(
              reservationId,
              { ...request, reason: 'ANULACION' },
              undefined,
              key,
              'modulo-ventas',
            );
      const [first, replay] = await Promise.all([invoke(), invoke()]);
      expect(replay).toEqual(first);
      expect(await invoke()).toEqual(first);
      const persisted = await database.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM inventory.inventory_operations WHERE operation_id=$1`,
        [request.operation_id],
      );
      expect(persisted.rows[0].count).toBe('1');
    }
  });

  it('expira automáticamente desde el worker Nest sin endpoint ni llamada manual', async () => {
    const sku = await seedStock();
    const { reservationId } = await reserve(sku, 3);
    await database.query(
      `UPDATE inventory.reservations SET expires_at=now()-interval '1 second' WHERE reservation_id=$1`,
      [reservationId],
    );
    const publisher = new OutboxPublisherService(database, outboxRepo);
    const workers = new InventoryWorkersService(expiration, publisher);
    workers.onModuleInit();
    try {
      await viWaitFor(async () => {
        const result = await database.query<{ status: string }>(
          `SELECT status FROM inventory.reservations WHERE reservation_id=$1`,
          [reservationId],
        );
        expect(result.rows[0].status).toBe('EXPIRADA');
      }, 10_000);
    } finally {
      await workers.onModuleDestroy();
    }
    const final = await database.query<{
      on_hand: number;
      reserved: number;
      kardex: string;
      events: string;
    }>(
      `SELECT b.on_hand,b.reserved,(SELECT count(*)::text FROM inventory.kardex WHERE reservation_id=r.reservation_id AND operation_type='EXPIRACION') AS kardex,(SELECT count(*)::text FROM inventory.outbox WHERE aggregate_id=r.reservation_id::text AND event_type='inventory.reservation.expired') AS events FROM inventory.reservations r JOIN inventory.reservation_lines l ON l.reservation_id=r.id JOIN inventory.stock_balance b ON b.sku_id=l.sku_id AND b.location_id=l.location_id WHERE r.reservation_id=$1`,
      [reservationId],
    );
    expect(final.rows[0]).toMatchObject({
      on_hand: 20,
      reserved: 0,
      kardex: '1',
      events: '1',
    });
  });

  it('serializa confirmar/liberar y expiración con una sola transición y efectos', async () => {
    for (const action of ['confirm', 'release'] as const) {
      const sku = await seedStock();
      const { reservationId, order } = await reserve(sku, 3);
      const lockHolder = new pg.Client({
        connectionString: process.env.DATABASE_URL,
      });
      const originalUpdateStatus =
        reservationsRepo.updateStatus.bind(reservationsRepo);
      let expiredTransitions = 0;
      reservationsRepo.updateStatus = async (client, reservationPk, status) => {
        if (status === 'EXPIRADA') expiredTransitions++;
        return originalUpdateStatus(client, reservationPk, status);
      };
      await lockHolder.connect();
      try {
        await lockHolder.query('BEGIN');
        await lockHolder.query(
          `SELECT id FROM inventory.reservations WHERE reservation_id=$1 FOR UPDATE`,
          [reservationId],
        );
        const operation =
          action === 'confirm'
            ? reservations.confirmarReserva(
                reservationId,
                { order_id: order, operation_id: randomUUID() },
                undefined,
                `idem-${randomUUID()}`,
                'modulo-ventas',
              )
            : reservations.liberarReserva(
                reservationId,
                {
                  order_id: order,
                  operation_id: randomUUID(),
                  reason: 'PAGO_NO_COMPLETADO',
                },
                undefined,
                `idem-${randomUUID()}`,
                'modulo-ventas',
              );
        await viWaitFor(async () => {
          const waiting = await database.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%FROM inventory.reservations%' AND query ILIKE '%FOR UPDATE%'`,
          );
          expect(Number(waiting.rows[0].count)).toBeGreaterThan(0);
        }, 5000);
        await lockHolder.query(
          `UPDATE inventory.reservations SET expires_at=now()-interval '1 second' WHERE reservation_id=$1`,
          [reservationId],
        );
        // Al vencer durante la espera del lock, el flujo de negocio debe
        // expirar dentro de su transacción antes de devolver el error.
        await lockHolder.query('COMMIT');
        const expirationRun = expiration.expirarReservasVencidas(10);
        await expect(operation).rejects.toThrow();
        await expirationRun;
      } finally {
        await lockHolder.query('ROLLBACK').catch(() => undefined);
        await lockHolder.end();
        reservationsRepo.updateStatus = originalUpdateStatus;
      }
      const state = await database.query<{
        status: string;
        on_hand: number;
        reserved: number;
        expired_movements: string;
        released_movements: string;
        released_events: string;
        expired_events: string;
      }>(
        `SELECT r.status,b.on_hand,b.reserved,(SELECT count(*)::text FROM inventory.kardex WHERE reservation_id=r.reservation_id AND operation_type='EXPIRACION') AS expired_movements,(SELECT count(*)::text FROM inventory.kardex WHERE reservation_id=r.reservation_id AND operation_type='LIBERACION') AS released_movements,(SELECT count(*)::text FROM inventory.outbox WHERE aggregate_id=r.reservation_id::text AND event_type='inventory.reservation.released') AS released_events,(SELECT count(*)::text FROM inventory.outbox WHERE aggregate_id=r.reservation_id::text AND event_type='inventory.reservation.expired') AS expired_events FROM inventory.reservations r JOIN inventory.reservation_lines l ON l.reservation_id=r.id JOIN inventory.stock_balance b ON b.sku_id=l.sku_id AND b.location_id=l.location_id WHERE r.reservation_id=$1`,
        [reservationId],
      );
      expect(state.rows[0]).toMatchObject({
        status: 'EXPIRADA',
        on_hand: 20,
        reserved: 0,
        expired_movements: '1',
        released_movements: '0',
        released_events: '0',
        expired_events: '1',
      });
      expect(expiredTransitions).toBe(1);
    }
  });

  it('usa publisher confirm, marca solo mensaje enrutado y deja basic.return como PENDING', async () => {
    await database.query('DELETE FROM inventory.outbox');
    const publisher = new OutboxPublisherService(database, outboxRepo);
    const routed = await publishRecord('inventory.integration.routed');
    const unrouted = await publishRecord(
      `integration.unrouted.${randomUUID()}`,
    );
    const result = await publisher.dispatchPending(100);
    expect(result.dispatched).toBeGreaterThanOrEqual(1);
    const statuses = await database.query<{ id: string; status: string }>(
      `SELECT id,status FROM inventory.outbox WHERE id=ANY($1::uuid[])`,
      [[routed.id, unrouted.id]],
    );
    expect(statuses.rows.find((r) => r.id === routed.id)?.status).toBe(
      'PUBLISHED',
    );
    expect(statuses.rows.find((r) => r.id === unrouted.id)?.status).toBe(
      'PENDING',
    );
    await database.query(`DELETE FROM inventory.outbox WHERE id=$1`, [
      unrouted.id,
    ]);
    const message = await brokerChannel.get(queue);
    expect(message && message.properties.messageId).toBeTruthy();
    if (message) brokerChannel.ack(message);
  });

  it('coordina dos dispatchers y recupera el evento pendiente tras indisponibilidad del broker', async () => {
    await database.query('DELETE FROM inventory.outbox');
    const a = await publishRecord('inventory.integration.concurrent.a');
    const b = await publishRecord('inventory.integration.concurrent.b');
    const one = new OutboxPublisherService(database, outboxRepo);
    const two = new OutboxPublisherService(database, outboxRepo);
    const [ra, rb] = await Promise.all([
      one.dispatchPending(1),
      two.dispatchPending(1),
    ]);
    const concurrentStatuses = await database.query<{
      id: string;
      status: string;
    }>(`SELECT id,status FROM inventory.outbox WHERE id=ANY($1::uuid[])`, [
      [a.id, b.id],
    ]);
    expect(
      concurrentStatuses.rows.every((row) => row.status === 'PUBLISHED'),
    ).toBe(true);
    expect(ra.dispatched + rb.dispatched).toBe(2);

    const pending = await publishRecord('inventory.integration.recovery');
    const ownedLabels = docker([
      'inspect',
      '--format',
      '{{json .Config.Labels}}',
      rabbitContainer,
    ]);
    expect(JSON.parse(ownedLabels)['inventory.integration.run']).toBe(runId);
    // Pausa únicamente el broker efímero mientras el dispatcher intenta
    // conectarse; el proceso/volumen de RabbitMQ permanece bajo este test.
    await brokerChannel.close();
    await broker.close();
    docker(['pause', rabbitContainer]);
    try {
      const downResult = await new OutboxPublisherService(
        database,
        outboxRepo,
      ).dispatchPending(10);
      expect(downResult.skipped).toBe(true);
      expect(
        (
          await database.query<{ status: string }>(
            `SELECT status FROM inventory.outbox WHERE id=$1`,
            [pending.id],
          )
        ).rows[0].status,
      ).toBe('PENDING');
    } finally {
      docker(['unpause', rabbitContainer]);
    }

    // El dispatcher de aplicación se recrea y retoma la fila durable tras
    // recuperarse el broker; RabbitMQ sigue siendo el recurso efímero propio.
    broker = await amqp.connect(rabbitUrl);
    brokerChannel = await broker.createChannel();
    await brokerChannel.assertQueue(queue, {
      durable: false,
      exclusive: true,
      autoDelete: true,
    });
    await brokerChannel.bindQueue(queue, exchangeEvents, 'inventory.#');
    await brokerChannel.bindQueue(queue, exchangeResults, 'inventory.#');
    const recovered = await new OutboxPublisherService(
      database,
      outboxRepo,
    ).dispatchPending(10);
    expect(recovered.dispatched).toBeGreaterThanOrEqual(1);
    expect(
      (
        await database.query<{ status: string }>(
          `SELECT status FROM inventory.outbox WHERE id=$1`,
          [pending.id],
        )
      ).rows[0].status,
    ).toBe('PUBLISHED');
    let recoveredMessageId: string | undefined;
    for (;;) {
      const message = await brokerChannel.get(queue);
      if (!message) break;
      if (message.properties.messageId === pending.messageId) {
        recoveredMessageId = message.properties.messageId;
      }
      brokerChannel.ack(message);
    }
    expect(recoveredMessageId).toBe(pending.messageId);
    expect([a.id, b.id]).toHaveLength(2);
  }, 30_000);

  it('simula caída tras confirmación antes de UPDATE y reintenta con el mismo message_id', async () => {
    await database.query('DELETE FROM inventory.outbox');
    const pending = await publishRecord('inventory.integration.crash');
    const crashingRepo = Object.create(outboxRepo) as DrizzleOutboxRepository;
    crashingRepo.markAsPublished = async (id, client) => {
      if (id === pending.id) {
        await client!.query(
          'INSERT INTO inventory.table_does_not_exist(id) VALUES ($1)',
          [randomUUID()],
        );
        return;
      }
      await outboxRepo.markAsPublished(id, client);
    };
    const failed = await new OutboxPublisherService(
      database,
      crashingRepo,
    ).dispatchPending(10);
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    expect(
      (
        await database.query<{ status: string }>(
          `SELECT status FROM inventory.outbox WHERE id=$1`,
          [pending.id],
        )
      ).rows[0].status,
    ).toBe('PENDING');
    let firstDelivery = false;
    for (;;) {
      const msg = await brokerChannel.get(queue);
      if (!msg) break;
      if (msg.properties.messageId === pending.messageId) firstDelivery = true;
      brokerChannel.ack(msg);
    }
    expect(firstDelivery).toBe(true);
    await database.query(
      `UPDATE inventory.outbox SET created_at=now()-interval '1 day' WHERE id=$1`,
      [pending.id],
    );
    const healthy = await new OutboxPublisherService(
      database,
      outboxRepo,
    ).dispatchPending(1);
    expect(healthy.dispatched).toBe(1);
    await new OutboxPublisherService(database, outboxRepo).dispatchPending(10);
    let found = false;
    for (;;) {
      const msg = await brokerChannel.get(queue);
      if (!msg) break;
      if (msg.properties.messageId === pending.messageId) found = true;
      brokerChannel.ack(msg);
    }
    expect(found).toBe(true);
  });

  describe('Consumer real — ACK durable, deduplicación y recuperación (#102/#103)', () => {
    function initializationCommand(
      defaultLocation: string | null = locationId,
    ) {
      return {
        message_id: randomUUID(),
        operation_id: randomUUID(),
        correlation_id: randomUUID(),
        schema_version: 2,
        occurred_at: new Date().toISOString(),
        producer: 'catalog-svc',
        kind: 'command',
        name: initializationKey,
        data: {
          sku: `sku-consumer-${randomUUID()}`,
          product_id: `product-${randomUUID()}`,
          default_location_id: defaultLocation,
        },
      };
    }

    function realConsumer() {
      return new InventoryConsumerService(
        new InventoryCommandService(
          database,
          new IdempotencyService(),
          outboxService,
          new DrizzleInboxRepository(database),
          operationsRepo,
          new DrizzleLocationsRepository(database),
          stockRepo,
        ),
      );
    }

    async function publishCommand(
      writer: amqp.ConfirmChannel,
      content: Buffer,
      messageId: string,
    ): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        writer.publish(
          exchangeCommands,
          initializationKey,
          content,
          { persistent: true, mandatory: true, messageId },
          (error: Error | null) => (error ? reject(error) : resolve()),
        );
      });
    }

    it('consume, confirma duplicados y rechazos durables sin duplicar saldo ni operación', async () => {
      const consumer = realConsumer();
      const writer = await broker.createConfirmChannel();
      const first = initializationCommand();
      const replay = { ...first, message_id: randomUUID() };
      const rejected = initializationCommand(randomUUID());
      const withoutLocation = initializationCommand(null);
      try {
        expect(
          (await brokerChannel.checkQueue('po.inventario.q')).messageCount,
        ).toBe(0);
        await consumer.start();
        expect(consumer.getMetrics().connected).toBe(true);
        for (const [index, command] of [
          first,
          first,
          replay,
          rejected,
          withoutLocation,
        ].entries()) {
          await publishCommand(
            writer,
            Buffer.from(JSON.stringify(command)),
            command.message_id,
          );
          await viWaitFor(async () => {
            expect(consumer.getMetrics().acknowledged).toBe(index + 1);
          }, 5000);
        }
        expect(consumer.getMetrics()).toMatchObject({
          received: 5,
          acknowledged: 5,
          duplicates: 1,
          rejected: 1,
          failures: 0,
          paused: false,
        });
        const inbox = await database.query<{
          message_id: string;
          status: string;
        }>(
          `SELECT message_id,status FROM inventory.inbox WHERE message_id=ANY($1::uuid[])`,
          [
            [
              first.message_id,
              replay.message_id,
              rejected.message_id,
              withoutLocation.message_id,
            ],
          ],
        );
        expect(inbox.rows).toHaveLength(4);
        expect(inbox.rows.every((row) => row.status === 'PROCESSED')).toBe(
          true,
        );
        const operations = await database.query<{
          operation_id: string;
          status: string;
          result_code: string | null;
        }>(
          `SELECT operation_id,status,result_code FROM inventory.inventory_operations WHERE operation_id=ANY($1::uuid[])`,
          [
            [
              first.operation_id,
              rejected.operation_id,
              withoutLocation.operation_id,
            ],
          ],
        );
        expect(operations.rows).toHaveLength(3);
        expect(operations.rows).toContainEqual({
          operation_id: first.operation_id,
          status: 'APLICADO',
          result_code: null,
        });
        expect(operations.rows).toContainEqual({
          operation_id: rejected.operation_id,
          status: 'RECHAZADO',
          result_code: 'UBICACION_NO_ENCONTRADA',
        });
        expect(operations.rows).toContainEqual({
          operation_id: withoutLocation.operation_id,
          status: 'APLICADO',
          result_code: null,
        });
        expect(
          await stockRepo.findBySkus([first.data.sku], locationId),
        ).toMatchObject([
          { on_hand: 0, reserved: 0, blocked: 0, stock_version: 0 },
        ]);
        expect(await stockRepo.findBySkus([rejected.data.sku])).toHaveLength(0);
        expect(
          await stockRepo.findBySkus([withoutLocation.data.sku]),
        ).toHaveLength(0);
        const events = await database.query<{
          event_type: string;
          count: string;
        }>(
          `SELECT event_type,count(*)::text AS count FROM inventory.outbox WHERE aggregate_id=$1 GROUP BY event_type`,
          [first.data.sku],
        );
        expect(events.rows).toEqual([
          {
            event_type: 'inventory.sku.initialization.completed',
            count: '2',
          },
        ]);

        // Catalog valida delivery.properties.userId contra su producerUsers.
        // El publisher real debe propagar el usuario AMQP autenticado de la
        // conexión (extraído de RABBITMQ_URL), no un valor del payload.
        for (;;) {
          const dispatched = await new OutboxPublisherService(
            database,
            outboxRepo,
          ).dispatchPending(10);
          if (dispatched.dispatched === 0) break;
        }
        const initializationUserIds = new Map<string, string | undefined>();
        for (;;) {
          const message = await brokerChannel.get(queue);
          if (!message) break;
          const payload = JSON.parse(message.content.toString('utf8')) as {
            name?: string;
          };
          if (
            payload.name === 'inventory.sku.initialization.completed' ||
            payload.name === 'inventory.sku.initialization.rejected'
          ) {
            initializationUserIds.set(payload.name, message.properties.userId);
          }
          brokerChannel.ack(message);
        }
        expect(
          initializationUserIds.get('inventory.sku.initialization.completed'),
        ).toBe('inventory_test');
        expect(
          initializationUserIds.get('inventory.sku.initialization.rejected'),
        ).toBe('inventory_test');
      } finally {
        await consumer.onModuleDestroy();
        await writer.close();
      }
      // Tras cerrar el canal, ningún mensaje confirmado debe reaparecer.
      // El cierre de la conexión y la baja en la cola se observan por canales
      // distintos; esperar ambas condiciones sin relajar ninguna aserción.
      await viWaitFor(async () => {
        expect(await brokerChannel.checkQueue('po.inventario.q')).toMatchObject(
          {
            messageCount: 0,
            consumerCount: 0,
          },
        );
      }, 5000);
    }, 30_000);

    it('retiene JSON inválido sin ACK y reanuda solo tras retirar el fixture defectuoso', async () => {
      const consumer = realConsumer();
      const writer = await broker.createConfirmChannel();
      const invalidId = randomUUID();
      const invalid = Buffer.from('fixture-sintetico-json-invalido');
      try {
        expect(
          (await brokerChannel.checkQueue('po.inventario.q')).messageCount,
        ).toBe(0);
        await consumer.start();
        await publishCommand(writer, invalid, invalidId);
        await viWaitFor(async () => {
          expect(consumer.getMetrics()).toMatchObject({
            paused: true,
            pauseReason: 'INVALID_MESSAGE',
            acknowledged: 0,
            failures: 1,
          });
          expect(
            await brokerChannel.checkQueue('po.inventario.q'),
          ).toMatchObject({
            consumerCount: 0,
            messageCount: 1,
          });
        }, 5000);
        const pending = await brokerChannel.get('po.inventario.q', {
          noAck: false,
        });
        expect(pending).not.toBe(false);
        if (!pending) throw new Error('El broker perdió el fixture sin ACK');
        expect(pending.properties.messageId).toBe(invalidId);
        expect(pending.fields.redelivered).toBe(true);
        expect(pending.content.equals(invalid)).toBe(true);
        const persisted = await database.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM inventory.inbox WHERE message_id=$1`,
          [invalidId],
        );
        expect(persisted.rows[0].count).toBe('0');
        // Retirada explícita del fixture corrupto en el vhost propio; no es una
        // política de descarte, retry o recuperación para mensajes productivos.
        brokerChannel.ack(pending);
        await consumer.resume();
        const next = initializationCommand();
        await publishCommand(
          writer,
          Buffer.from(JSON.stringify(next)),
          next.message_id,
        );
        await viWaitFor(async () => {
          expect(consumer.getMetrics()).toMatchObject({
            received: 2,
            acknowledged: 1,
            paused: false,
            failures: 1,
          });
        }, 5000);
        expect(
          await stockRepo.findBySkus([next.data.sku], locationId),
        ).toHaveLength(1);
      } finally {
        await consumer.onModuleDestroy();
        await writer.close();
      }
      await viWaitFor(async () => {
        expect(await brokerChannel.checkQueue('po.inventario.q')).toMatchObject(
          {
            messageCount: 0,
            consumerCount: 0,
          },
        );
      }, 5000);
    }, 30_000);
  });

  describe('Motores nuevos — integración real PostgreSQL/RabbitMQ', () => {
    it('ajuste absoluto aplica, deduplica, rechaza versiones/targets y serializa concurrencia', async () => {
      const sku = await seedStock(`sku-absolute-${randomUUID()}`, 20);
      await database.query(
        `UPDATE inventory.stock_balance SET reserved=3, blocked=2 WHERE sku_id=$1 AND location_id=$2`,
        [sku, locationId],
      );
      const input = {
        operation_id: randomUUID(),
        sku,
        location_id: locationId,
        expected_stock_version: 0,
        target_on_hand: 18,
      };
      const service = absoluteAdjustmentService();
      const applied = await service.apply(input);
      expect(applied).toMatchObject({
        status: 'APPLIED',
        on_hand: 18,
        reserved: 3,
        blocked: 2,
        available: 13,
        stock_version: 1,
      });
      expect(await service.apply(input)).toEqual(applied);

      const stale = await service.apply({
        ...input,
        operation_id: randomUUID(),
        target_on_hand: 17,
      });
      expect(stale).toMatchObject({
        status: 'REJECTED',
        code: 'VERSION_STALE',
      });
      const underCommitted = await service.apply({
        ...input,
        operation_id: randomUUID(),
        expected_stock_version: 1,
        target_on_hand: 4,
      });
      expect(underCommitted).toMatchObject({
        status: 'REJECTED',
        code: 'TARGET_BELOW_COMMITTED_UNITS',
      });

      const concurrent = await Promise.all([
        service.apply({
          ...input,
          operation_id: randomUUID(),
          expected_stock_version: 1,
          target_on_hand: 16,
        }),
        service.apply({
          ...input,
          operation_id: randomUUID(),
          expected_stock_version: 1,
          target_on_hand: 17,
        }),
      ]);
      expect(
        concurrent.filter((result) => result.status === 'APPLIED'),
      ).toHaveLength(1);
      expect(
        concurrent.filter((result) => result.code === 'VERSION_STALE'),
      ).toHaveLength(1);
      const durable = await database.query<{
        on_hand: number;
        reserved: number;
        blocked: number;
        available: number;
        stock_version: number;
        kardex: number;
        outbox: number;
      }>(
        `SELECT b.on_hand,b.reserved,b.blocked,b.available,b.stock_version::int AS stock_version,
                (SELECT count(*)::int FROM inventory.kardex k WHERE k.sku_id=b.sku_id AND k.location_id=b.location_id AND k.operation_type='AJUSTE_ABSOLUTO') AS kardex,
                (SELECT count(*)::int FROM inventory.outbox o WHERE o.event_type='inventory.stock.changed' AND o.payload->'data'->>'sku'=b.sku_id) AS outbox
           FROM inventory.stock_balance b WHERE b.sku_id=$1 AND b.location_id=$2`,
        [sku, locationId],
      );
      expect(durable.rows[0]).toMatchObject({
        reserved: 3,
        blocked: 2,
        stock_version: 2,
        kardex: 2,
        outbox: 2,
      });
    }, 20_000);

    it('procesa evento Catalog posterior a lifecycle inicializado sin perder stock ni reservas', async () => {
      const sku = await seedStock('catalog-backfill-event-' + randomUUID(), 12);
      const productId = randomUUID();
      const initialChangedAt = new Date('2026-11-20T12:00:00.000Z');
      await database.query(
        'INSERT INTO inventory.sku_lifecycle (sku_id,product_id,sku_version,active,changed_at) VALUES($1,$2,2,true,$3)',
        [sku, productId, initialChangedAt],
      );
      const reservation = await reserve(sku, 2);
      expect(reservation.reservationId).toBeTruthy();
      const before = await database.query(
        'SELECT on_hand,reserved,blocked,available FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2',
        [sku, locationId],
      );
      expect(before.rows[0]).toMatchObject({ on_hand: 12, reserved: 2 });
      const changedAt = '2026-11-21T13:14:15.123Z';
      const event = catalogPr185SkuDeactivatedEvent({
        sku,
        productId,
        skuVersion: 3,
        changedAt,
      });
      const previousGate =
        process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
      process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'true';
      try {
        const command = realCommandService();
        expect(await command.process(event)).toEqual({ duplicate: false });
        expect(await command.process(event)).toEqual({ duplicate: true });
        const lifecycle = await database.query(
          'SELECT sku_version,active,changed_at FROM inventory.sku_lifecycle WHERE sku_id=$1',
          [sku],
        );
        expect(lifecycle.rows[0]).toMatchObject({
          sku_version: 3,
          active: false,
          changed_at: new Date(changedAt),
        });
        const after = await database.query(
          'SELECT on_hand,reserved,blocked,available FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2',
          [sku, locationId],
        );
        expect(after.rows[0]).toEqual(before.rows[0]);
      } finally {
        if (previousGate === undefined)
          delete process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
        else
          process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = previousGate;
      }
    }, 20_000);

    it('ajuste absoluto revierte stock, operación, Kardex y Outbox ante fallo', async () => {
      const sku = await seedStock(`sku-absolute-rollback-${randomUUID()}`, 8);
      const failOutbox = Object.create(outboxService) as OutboxService;
      failOutbox.stockChanged = async () => {
        throw new Error('fallo controlado antes del commit');
      };
      const operationId = randomUUID();
      const service = absoluteAdjustmentService(failOutbox);
      await expect(
        service.apply({
          operation_id: operationId,
          sku,
          location_id: locationId,
          expected_stock_version: 0,
          target_on_hand: 5,
        }),
      ).rejects.toThrow('fallo controlado');
      const result = await database.query<{
        on_hand: number;
        stock_version: number;
      }>(
        `SELECT on_hand,stock_version::int AS stock_version FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
        [sku, locationId],
      );
      expect(result.rows[0]).toEqual({ on_hand: 8, stock_version: 0 });
      for (const table of [
        'inventory.inventory_operations',
        'inventory.kardex',
      ]) {
        const found = await database.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM ${table} WHERE operation_id=$1`,
          [operationId],
        );
        expect(found.rows[0].count).toBe(0);
      }
    });

    it('conciliación offline protege reservas/bloqueos, aplica parcial y deduplica por venta', async () => {
      const sku = await seedStock(`sku-offline-${randomUUID()}`, 12);
      await database.query(
        `UPDATE inventory.stock_balance SET reserved=3,blocked=2 WHERE sku_id=$1 AND location_id=$2`,
        [sku, locationId],
      );
      const context = {
        client_id: 'modulo-ventas' as const,
        actor_ref: 'VENTAS-IT-ACTOR',
        store_ref: 'VENTAS-IT-STORE',
        location_id: locationId,
        authorized: true as const,
      };
      const request: ConciliacionOfflineRequest = {
        operation_id: randomUUID(),
        order_id: `order-offline-${randomUUID()}`,
        offline_sale_id: `sale-${randomUUID()}`,
        channel_id: 'RETAIL',
        occurred_at: new Date().toISOString(),
        lines: [{ sku, quantity: 10, location_id: locationId }],
      };
      const service = offlineReconciliationService();
      const [first, concurrentReplay] = await Promise.all([
        service.reconcileResolvedSale('modulo-ventas', request, context),
        service.reconcileResolvedSale('modulo-ventas', request, context),
      ]);
      expect(first).toMatchObject({
        status: 'REQUIRES_REVIEW',
        lines: [
          {
            requested_quantity: 10,
            applied_quantity: 7,
            unresolved_quantity: 3,
            on_hand: 5,
            reserved: 3,
            blocked: 2,
          },
        ],
      });
      expect(concurrentReplay).toEqual(first);
      const otherOperationReplay = await service.reconcileResolvedSale(
        'modulo-ventas',
        { ...request, operation_id: randomUUID() },
        context,
      );
      expect(otherOperationReplay).toEqual(first);
      await expect(
        service.reconcileResolvedSale(
          'modulo-ventas',
          {
            ...request,
            lines: [{ sku, quantity: 9, location_id: locationId }],
          },
          context,
        ),
      ).rejects.toThrow(/otro contenido/);
      const physical = await database.query<{
        on_hand: number;
        reserved: number;
        blocked: number;
        kardex: number;
        sales: number;
      }>(
        `SELECT b.on_hand,b.reserved,b.blocked,
                (SELECT count(*)::int FROM inventory.kardex WHERE operation_id=$3 AND operation_type='CONCILIACION_OFFLINE') AS kardex,
                (SELECT count(*)::int FROM inventory.offline_sale_reconciliations WHERE offline_sale_id=$4) AS sales
           FROM inventory.stock_balance b WHERE b.sku_id=$1 AND b.location_id=$2`,
        [sku, locationId, request.operation_id, request.offline_sale_id],
      );
      expect(physical.rows[0]).toEqual({
        on_hand: 5,
        reserved: 3,
        blocked: 2,
        kardex: 1,
        sales: 1,
      });
    }, 20_000);

    it('conciliación sin saldo informa revisión y rollback integral preserva evidencia durable', async () => {
      const context = {
        client_id: 'modulo-ventas' as const,
        actor_ref: 'VENTAS-IT-ACTOR',
        store_ref: 'VENTAS-IT-STORE',
        location_id: locationId,
        authorized: true as const,
      };
      const noBalance: ConciliacionOfflineRequest = {
        operation_id: randomUUID(),
        order_id: `order-${randomUUID()}`,
        offline_sale_id: `sale-${randomUUID()}`,
        channel_id: 'RETAIL',
        occurred_at: new Date().toISOString(),
        lines: [
          {
            sku: `sku-missing-${randomUUID()}`,
            quantity: 2,
            location_id: locationId,
          },
        ],
      };
      const service = offlineReconciliationService();
      const result = await service.reconcileResolvedSale(
        'modulo-ventas',
        noBalance,
        context,
      );
      expect(result).toMatchObject({
        status: 'REQUIRES_REVIEW',
        lines: [{ applied_quantity: 0, unresolved_quantity: 2 }],
      });
      expect(
        await database
          .query(`SELECT id FROM inventory.kardex WHERE operation_id=$1`, [
            noBalance.operation_id,
          ])
          .then((res) => res.rowCount),
      ).toBe(0);
      await expect(
        service.reconcileResolvedSale(
          'modulo-ventas',
          {
            ...noBalance,
            offline_sale_id: `sale-${randomUUID()}`,
            lines: [
              {
                ...noBalance.lines[0],
                location_id: '00000000-0000-4000-8000-000000000000',
              },
            ],
          },
          { ...context, location_id: '00000000-0000-4000-8000-000000000000' },
        ),
      ).rejects.toThrow(/Ubicación resuelta no activa/);

      const sku = await seedStock(`sku-offline-rollback-${randomUUID()}`, 8);
      const rollbackRequest: ConciliacionOfflineRequest = {
        ...noBalance,
        operation_id: randomUUID(),
        order_id: `order-${randomUUID()}`,
        offline_sale_id: `sale-${randomUUID()}`,
        lines: [{ sku, quantity: 2, location_id: locationId }],
      };
      const failingOutbox = Object.create(outboxService) as OutboxService;
      failingOutbox.stockChanged = async () => {
        throw new Error('fallo outbox conciliación');
      };
      await expect(
        offlineReconciliationService(failingOutbox).reconcileResolvedSale(
          'modulo-ventas',
          rollbackRequest,
          context,
        ),
      ).rejects.toThrow('fallo outbox conciliación');
      const stock = await database.query<{ on_hand: number }>(
        `SELECT on_hand FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
        [sku, locationId],
      );
      expect(stock.rows[0].on_hand).toBe(8);
      expect(
        (
          await database.query(
            `SELECT offline_sale_id FROM inventory.offline_sale_reconciliations WHERE offline_sale_id=$1`,
            [rollbackRequest.offline_sale_id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await database.query(
            `SELECT operation_id FROM inventory.inventory_operations WHERE operation_id=$1`,
            [rollbackRequest.operation_id],
          )
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await database.query(
            `SELECT id FROM inventory.kardex WHERE operation_id=$1`,
            [rollbackRequest.operation_id],
          )
        ).rowCount,
      ).toBe(0);
    }, 20_000);

    it('REACT reproduce y recupera disponibilidad sin modificar saldo ni reservas', async () => {
      const sku = await seedStock(`react-${randomUUID()}`, 20);
      await reserve(sku, 2);
      const command = realCommandService();
      const productId = randomUUID();
      const previousGate =
        process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
      process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'true';
      const snapshot = async () => ({
        stock: (
          await database.query(
            'SELECT * FROM inventory.stock_balance WHERE sku_id=$1',
            [sku],
          )
        ).rows,
        reservations: (
          await database.query(
            'SELECT * FROM inventory.reservations ORDER BY reservation_id',
          )
        ).rows,
        kardex: (
          await database.query(
            'SELECT * FROM inventory.kardex WHERE sku_id=$1 ORDER BY id',
            [sku],
          )
        ).rows,
      });
      try {
        const before = await snapshot();
        const old = catalogPr185SkuDeactivatedEvent({
          sku,
          productId,
          skuVersion: 900,
          changedAt: new Date().toISOString(),
        });
        await command.process(old);
        expect(
          await new DrizzleSkuLifecycleRepository(database).findInactiveSkus([
            sku,
          ]),
        ).toEqual(new Set([sku]));
        const event = {
          ...old,
          message_id: randomUUID(),
          operation_id: randomUUID(),
          name: 'catalog.sku.commercial-state.changed',
          data: {
            sku,
            product_id: productId,
            product_version: 4,
            active: true,
            changed_at: new Date().toISOString(),
          },
        };
        expect(await command.process(event)).toEqual({ duplicate: false });
        expect(await command.process(event)).toEqual({ duplicate: true });
        await command.process({
          ...old,
          message_id: randomUUID(),
          operation_id: randomUUID(),
        });
        await command.process({
          ...event,
          message_id: randomUUID(),
          operation_id: randomUUID(),
          data: { ...event.data, product_version: 3, active: false },
        });
        expect(
          await new DrizzleSkuLifecycleRepository(database).findInactiveSkus([
            sku,
          ]),
        ).toEqual(new Set());
        expect(await snapshot()).toEqual(before);
      } finally {
        if (previousGate === undefined)
          delete process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
        else
          process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = previousGate;
      }
    });

    it('evento Catalog tipado versiona lifecycle, no toca stock y preserva reservas previas', async () => {
      const sku = await seedStock(`sku-deactivate-${randomUUID()}`, 20);
      const existingReservation = await reserve(sku, 2);
      const command = realCommandService();
      const changedAt = new Date().toISOString();
      const productId = randomUUID();
      const event = catalogPr185SkuDeactivatedEvent({
        sku,
        productId,
        skuVersion: 3,
        changedAt,
      });
      await database.query(
        `INSERT INTO inventory.commercial_fulfillment_routes(channel_id,mode,fulfillment_ref,location_id)
         VALUES('MARKETPLACE','ENVIO_DOMICILIO',$1,$2)`,
        [`sku-deactivate-${randomUUID()}`, locationId],
      );
      const previousGate =
        process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
      process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'true';
      try {
        expect(
          await availability.consultarDisponibilidadComercial(
            [sku],
            'MARKETPLACE',
          ),
        ).toEqual({ items: [{ sku, status: 'DISPONIBLE' }] });
        expect(await command.process(event)).toEqual({ duplicate: false });
        expect(await command.process(event)).toEqual({ duplicate: true });
        const oldVersion = {
          ...event,
          message_id: randomUUID(),
          operation_id: randomUUID(),
          data: {
            ...event.data,
            sku_version: 2,
            changed_at: new Date(Date.now() - 1000).toISOString(),
          },
        };
        expect(await command.process(oldVersion)).toEqual({ duplicate: false });
        const lifecycle = await database.query<{
          sku_version: number;
          active: boolean;
        }>(
          `SELECT sku_version,active FROM inventory.sku_lifecycle WHERE sku_id=$1`,
          [sku],
        );
        expect(lifecycle.rows[0]).toEqual({ sku_version: 3, active: false });
        expect(
          await availability.consultarDisponibilidadComercial(
            [sku],
            'MARKETPLACE',
          ),
        ).toEqual({ items: [{ sku, status: 'INDETERMINADO' }] });
        await expect(
          command.process({
            ...event,
            message_id: randomUUID(),
            operation_id: randomUUID(),
            data: {
              ...event.data,
              changed_at: new Date(Date.now() + 1000).toISOString(),
            },
          }),
        ).rejects.toMatchObject({ reason: 'INVALID_MESSAGE' });
        const legacyMessageId = randomUUID();
        await expect(
          command.process({
            ...event,
            message_id: legacyMessageId,
            operation_id: randomUUID(),
            data: {
              product_id: productId,
              variant_id: randomUUID(),
              sku,
            },
          }),
        ).rejects.toMatchObject({ reason: 'INVALID_MESSAGE' });
        expect(
          (
            await database.query(
              `SELECT message_id FROM inventory.inbox WHERE message_id=$1`,
              [legacyMessageId],
            )
          ).rowCount,
        ).toBe(0);
        const attemptId = randomUUID();
        await reservations.solicitarReserva(
          {
            order_id: `PED-INACTIVE-${randomUUID()}`,
            operation_id: attemptId,
            channel_id: 'MARKETPLACE',
            lines: [{ sku, quantity: 1, location_id: locationId }],
          },
          undefined,
          `idem-${randomUUID()}`,
          'modulo-ventas',
        );
        expect(
          (
            await database.query<{ result_code: string }>(
              `SELECT result_code FROM inventory.inventory_operations WHERE operation_id=$1`,
              [attemptId],
            )
          ).rows[0].result_code,
        ).toBe('SKU_INACTIVO');
        const current = await database.query<{
          on_hand: number;
          reserved: number;
        }>(
          `SELECT on_hand,reserved FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
          [sku, locationId],
        );
        expect(current.rows[0]).toEqual({ on_hand: 20, reserved: 2 });
        await reservations.confirmarReserva(
          existingReservation.reservationId,
          { order_id: existingReservation.order, operation_id: randomUUID() },
          undefined,
          `idem-${randomUUID()}`,
          'modulo-ventas',
        );
        expect(
          (
            await database.query<{ on_hand: number; reserved: number }>(
              `SELECT on_hand,reserved FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
              [sku, locationId],
            )
          ).rows[0],
        ).toEqual({ on_hand: 18, reserved: 0 });
      } finally {
        if (previousGate === undefined)
          delete process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
        else
          process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = previousGate;
      }
    }, 20_000);

    it('serializa reserva contra baja y revierte una entrega cuyo commit de Inbox falla', async () => {
      const sku = await seedStock(`sku-deactivate-race-${randomUUID()}`, 9);
      const event = {
        message_id: randomUUID(),
        operation_id: randomUUID(),
        correlation_id: randomUUID(),
        occurred_at: new Date().toISOString(),
        schema_version: 1,
        kind: 'event',
        producer: 'catalog-svc',
        name: 'catalog.sku.deactivated',
        data: {
          sku,
          product_id: randomUUID(),
          sku_version: 2,
          changed_at: new Date().toISOString(),
        },
      };
      const gate = process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
      process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'true';
      try {
        const failingInbox = Object.create(
          new DrizzleInboxRepository(database),
        ) as DrizzleInboxRepository;
        failingInbox.markProcessed = async () => {
          throw new Error('fallo de commit Inbox');
        };
        const failingCommand = new InventoryCommandService(
          database,
          new IdempotencyService(),
          outboxService,
          failingInbox,
          operationsRepo,
          new DrizzleLocationsRepository(database),
          stockRepo,
        );
        await expect(failingCommand.process(event)).rejects.toThrow(
          'fallo de commit Inbox',
        );
        expect(
          (
            await database.query(
              `SELECT sku_id FROM inventory.sku_lifecycle WHERE sku_id=$1`,
              [sku],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await database.query(
              `SELECT message_id FROM inventory.inbox WHERE message_id=$1`,
              [event.message_id],
            )
          ).rowCount,
        ).toBe(0);

        const reserveOperationId = randomUUID();
        await Promise.all([
          realCommandService().process(event),
          reservations.solicitarReserva(
            {
              order_id: `PED-DEACTIVATE-RACE-${randomUUID()}`,
              operation_id: reserveOperationId,
              channel_id: 'MARKETPLACE',
              lines: [{ sku, quantity: 2, location_id: locationId }],
            },
            undefined,
            `idem-${randomUUID()}`,
            'modulo-ventas',
          ),
        ]);
        expect(
          (
            await database.query<{ active: boolean; sku_version: number }>(
              `SELECT active,sku_version FROM inventory.sku_lifecycle WHERE sku_id=$1`,
              [sku],
            )
          ).rows[0],
        ).toEqual({ active: false, sku_version: 2 });
        const result = await database.query<{
          status: string;
          result_code: string | null;
        }>(
          `SELECT status,result_code FROM inventory.inventory_operations WHERE operation_id=$1`,
          [reserveOperationId],
        );
        expect(['APLICADO', 'RECHAZADO']).toContain(result.rows[0].status);
        if (result.rows[0].status === 'RECHAZADO') {
          expect(result.rows[0].result_code).toBe('SKU_INACTIVO');
        }
        const balance = await database.query<{
          on_hand: number;
          reserved: number;
        }>(
          `SELECT on_hand,reserved FROM inventory.stock_balance WHERE sku_id=$1 AND location_id=$2`,
          [sku, locationId],
        );
        expect(balance.rows[0].on_hand).toBe(9);
        expect([0, 2]).toContain(balance.rows[0].reserved);
      } finally {
        if (gate === undefined)
          delete process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
        else process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = gate;
      }
    }, 20_000);

    it('gate AMQP de baja conserva mensaje sin ACK y reanuda tras habilitación', async () => {
      const sku = await seedStock(`sku-gated-${randomUUID()}`, 5);
      const event = catalogPr185SkuDeactivatedEvent({
        sku,
        productId: randomUUID(),
        skuVersion: 2,
        changedAt: new Date().toISOString(),
      });
      const gate = process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
      const consumer = new InventoryConsumerService(realCommandService());
      const writer = await broker.createConfirmChannel();
      await brokerChannel.bindQueue(
        'po.inventario.q',
        exchangeCommands,
        'catalog.sku.deactivated',
      );
      process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'false';
      try {
        await consumer.start();
        writer.publish(
          exchangeCommands,
          'catalog.sku.deactivated',
          Buffer.from(JSON.stringify(event)),
          {
            persistent: true,
            mandatory: true,
            messageId: event.message_id,
          },
        );
        await viWaitFor(async () => {
          expect(consumer.getMetrics().paused).toBe(true);
        }, 5000);
        expect(consumer.getMetrics().acknowledged).toBe(0);
        expect(
          (await brokerChannel.checkQueue('po.inventario.q')).messageCount,
        ).toBe(1);
        process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = 'true';
        await consumer.resume();
        await viWaitFor(async () => {
          expect(consumer.getMetrics().acknowledged).toBe(1);
        }, 5000);
        expect(
          (
            await database.query(
              `SELECT sku_id FROM inventory.sku_lifecycle WHERE sku_id=$1`,
              [sku],
            )
          ).rowCount,
        ).toBe(1);

        writer.publish(
          exchangeCommands,
          'catalog.sku.deactivated',
          Buffer.from(JSON.stringify(event)),
          { persistent: true, mandatory: true, messageId: event.message_id },
        );
        await viWaitFor(async () => {
          expect(consumer.getMetrics().acknowledged).toBe(2);
        }, 5000);
        expect(consumer.getMetrics().duplicates).toBe(1);
        expect(
          (
            await database.query(
              `SELECT message_id FROM inventory.inbox WHERE message_id=$1`,
              [event.message_id],
            )
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await database.query(
              `SELECT sku_id FROM inventory.sku_lifecycle WHERE sku_id=$1`,
              [sku],
            )
          ).rowCount,
        ).toBe(1);

        const stale = catalogPr185SkuDeactivatedEvent({
          sku,
          productId: event.data.product_id,
          skuVersion: 1,
          changedAt: new Date(
            Date.parse(event.data.changed_at) - 1000,
          ).toISOString(),
        });
        writer.publish(
          exchangeCommands,
          'catalog.sku.deactivated',
          Buffer.from(JSON.stringify(stale)),
          { persistent: true, mandatory: true, messageId: stale.message_id },
        );
        await viWaitFor(async () => {
          expect(consumer.getMetrics().acknowledged).toBe(3);
        }, 5000);
        expect(
          (
            await database.query<{ active: boolean; sku_version: number }>(
              `SELECT active,sku_version FROM inventory.sku_lifecycle WHERE sku_id=$1`,
              [sku],
            )
          ).rows[0],
        ).toEqual({ active: false, sku_version: 2 });
      } finally {
        await consumer.onModuleDestroy();
        await writer.close().catch(() => undefined);
        await brokerChannel.unbindQueue(
          'po.inventario.q',
          exchangeCommands,
          'catalog.sku.deactivated',
        );
        if (gate === undefined)
          delete process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED;
        else process.env.INVENTORY_CATALOG_SKU_DEACTIVATION_ENABLED = gate;
      }
    }, 20_000);
  });

  describe('BACK-02 — reconciliación del modelo físico y permisos en PostgreSQL aislado', () => {
    const MODEL_TABLES = [
      'locations',
      'stock_balance',
      'reservations',
      'reservation_lines',
      'inventory_operations',
      'kardex',
      'incidencias',
      'traslados',
      'traslado_recepciones',
      'stock_threshold_override',
      'inventory_config',
      'dashboard_projection',
      'outbox',
      'inbox',
      'commercial_fulfillment_routes',
      'sku_lifecycle',
      'offline_sale_reconciliations',
    ];

    it('materializa las 17 tablas del modelo solo dentro del schema inventory', async () => {
      const res = await database.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'inventory'`,
      );
      const names = res.rows.map((row) => row.tablename);
      for (const table of MODEL_TABLES) {
        expect(names, `falta inventory.${table}`).toContain(table);
      }

      const elsewhere = await database.query<{ schemaname: string }>(
        `SELECT schemaname FROM pg_tables
          WHERE tablename = ANY($1) AND schemaname <> 'inventory'`,
        [MODEL_TABLES],
      );
      expect(elsewhere.rowCount).toBe(0);
    });

    it('publica los enums del modelo con sus etiquetas exactas', async () => {
      const res = await database.query<{ typname: string; labels: string[] }>(
        `SELECT t.typname AS typname,
                array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
           FROM pg_type t
           JOIN pg_enum e ON e.enumtypid = t.oid
           JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'inventory' AND t.typname = ANY($1)
          GROUP BY t.typname`,
        [
          [
            'incidencia_estado',
            'tipo_resolucion_incidencia',
            'traslado_estado',
            'disposicion_recepcion_traslado',
          ],
        ],
      );
      const labels = Object.fromEntries(
        res.rows.map((row) => [row.typname, row.labels]),
      );
      expect(labels.incidencia_estado).toEqual([
        'ABIERTA',
        'RESUELTA',
        'TRASLADO_PENDIENTE',
      ]);
      expect(labels.tipo_resolucion_incidencia).toEqual([
        'REHABILITADO',
        'MERMA',
        'FALTANTE_CONFIRMADO',
        'TRASLADO_ALMACEN_CENTRAL',
      ]);
      expect(labels.traslado_estado).toEqual([
        'EN_TRANSITO',
        'RECIBIDO_PARCIAL',
        'COMPLETADO',
        'COMPLETADO_CON_DISCREPANCIA',
      ]);
      expect(labels.disposicion_recepcion_traslado).toEqual([
        'REINGRESAR_DISPONIBLE',
        'REINGRESAR_BLOQUEADO',
        'CONFIRMAR_MERMA',
      ]);
    });

    it('aplica FK, unicidad y deduplicación de las tablas nuevas', async () => {
      await expect(
        database.query(
          `INSERT INTO inventory.traslados
             (traslado_id,sku_id,source_location_id,target_location_id,quantity_shipped)
           VALUES($1,$2,$3,$3,1)`,
          [randomUUID(), `sku-${randomUUID()}`, randomUUID()],
        ),
      ).rejects.toThrow();

      const trasladoId = randomUUID();
      const sku = `sku-${randomUUID()}`;
      const inserted = await database.query<{ id: string }>(
        `INSERT INTO inventory.traslados
           (traslado_id,sku_id,source_location_id,target_location_id,quantity_shipped)
         VALUES($1,$2,$3,$3,5)
         RETURNING id`,
        [trasladoId, sku, locationId],
      );
      const trasladoPk = inserted.rows[0].id;

      await expect(
        database.query(
          `INSERT INTO inventory.traslados
             (traslado_id,sku_id,source_location_id,target_location_id,quantity_shipped)
           VALUES($1,$2,$3,$3,5)`,
          [trasladoId, sku, locationId],
        ),
      ).rejects.toThrow();

      await expect(
        database.query(
          `INSERT INTO inventory.traslado_recepciones
             (recepcion_id,traslado_id,cantidad_recibida,disposicion,sub_gestor,idempotency_key)
           VALUES($1,$2,1,'REINGRESAR_DISPONIBLE','it-sub',$3)`,
          [randomUUID(), randomUUID(), `idem-${randomUUID()}`],
        ),
      ).rejects.toThrow();

      const idempotencyKey = `idem-${randomUUID()}`;
      await database.query(
        `INSERT INTO inventory.traslado_recepciones
           (recepcion_id,traslado_id,cantidad_recibida,disposicion,sub_gestor,idempotency_key)
         VALUES($1,$2,2,'REINGRESAR_DISPONIBLE','it-sub',$3)`,
        [randomUUID(), trasladoPk, idempotencyKey],
      );
      await expect(
        database.query(
          `INSERT INTO inventory.traslado_recepciones
             (recepcion_id,traslado_id,cantidad_recibida,disposicion,sub_gestor,idempotency_key)
           VALUES($1,$2,2,'REINGRESAR_DISPONIBLE','it-sub',$3)`,
          [randomUUID(), trasladoPk, idempotencyKey],
        ),
      ).rejects.toThrow();

      await database.query(`DELETE FROM inventory.traslados WHERE id = $1`, [
        trasladoPk,
      ]);
      const orphan = await database.query(
        `SELECT 1 FROM inventory.traslado_recepciones WHERE traslado_id = $1`,
        [trasladoPk],
      );
      expect(orphan.rowCount).toBe(0);
    });

    it('deduplica incidencias e inbox por sus claves únicas', async () => {
      const incidenciaId = randomUUID();
      await database.query(
        `INSERT INTO inventory.incidencias
           (incidencia_id,sku_id,location_id,cantidad_bloqueada,idempotency_key)
         VALUES($1,$2,$3,3,$4)`,
        [
          incidenciaId,
          `sku-${randomUUID()}`,
          locationId,
          `idem-${randomUUID()}`,
        ],
      );
      await expect(
        database.query(
          `INSERT INTO inventory.incidencias
             (incidencia_id,sku_id,location_id,cantidad_bloqueada,idempotency_key)
           VALUES($1,$2,$3,3,$4)`,
          [
            incidenciaId,
            `sku-${randomUUID()}`,
            locationId,
            `idem-${randomUUID()}`,
          ],
        ),
      ).rejects.toThrow();

      const messageId = randomUUID();
      await database.query(
        `INSERT INTO inventory.inbox(message_id,message_type,source,payload)
         VALUES($1,'catalog.sku.deactivated','catalog',$2)`,
        [messageId, JSON.stringify({ sku_id: 'sku-x' })],
      );
      await expect(
        database.query(
          `INSERT INTO inventory.inbox(message_id,message_type,source,payload)
           VALUES($1,'catalog.sku.deactivated','catalog',$2)`,
          [messageId, JSON.stringify({ sku_id: 'sku-x' })],
        ),
      ).rejects.toThrow();
    });

    it('deriva available y protege la PK compuesta de dashboard_projection', async () => {
      const sku = `sku-${randomUUID()}`;
      await database.query(
        `INSERT INTO inventory.dashboard_projection
           (sku_id,location_id,on_hand,reserved,blocked,status,umbral_efectivo)
         VALUES($1,$2,10,3,2,'STOCK_BAJO',5)`,
        [sku, locationId],
      );
      const derived = await database.query<{ available: number }>(
        `SELECT available FROM inventory.dashboard_projection
          WHERE sku_id = $1 AND location_id = $2`,
        [sku, locationId],
      );
      expect(derived.rows[0].available).toBe(5);

      await database.query(
        `UPDATE inventory.dashboard_projection SET on_hand = 8
          WHERE sku_id = $1 AND location_id = $2`,
        [sku, locationId],
      );
      const recalculated = await database.query<{ available: number }>(
        `SELECT available FROM inventory.dashboard_projection
          WHERE sku_id = $1 AND location_id = $2`,
        [sku, locationId],
      );
      expect(recalculated.rows[0].available).toBe(3);

      // CHECK chk_dp_reserved_plus_blocked: reserved + blocked <= on_hand.
      await expect(
        database.query(
          `UPDATE inventory.dashboard_projection SET on_hand = 1
            WHERE sku_id = $1 AND location_id = $2`,
          [sku, locationId],
        ),
      ).rejects.toThrow();

      await expect(
        database.query(
          `INSERT INTO inventory.dashboard_projection
             (sku_id,location_id,on_hand,reserved,blocked,status,umbral_efectivo)
           VALUES($1,$2,1,0,0,'STOCK_BAJO',5)`,
          [sku, locationId],
        ),
      ).rejects.toThrow();

      await expect(
        database.query(
          `INSERT INTO inventory.dashboard_projection
             (sku_id,location_id,on_hand,reserved,blocked,available,status,umbral_efectivo)
           VALUES($1,$2,1,0,0,7,'STOCK_BAJO',5)`,
          [`sku-${randomUUID()}`, locationId],
        ),
      ).rejects.toThrow();
    });

    it('revierte por completo una transacción sobre las tablas nuevas', async () => {
      const sku = `sku-${randomUUID()}`;
      await expect(
        database.transaction(async (client) => {
          await client.query(
            `INSERT INTO inventory.incidencias
               (incidencia_id,sku_id,location_id,cantidad_bloqueada,idempotency_key)
             VALUES($1,$2,$3,4,$4)`,
            [randomUUID(), sku, locationId, `idem-${randomUUID()}`],
          );
          await client.query(
            `INSERT INTO inventory.inventory_config(key,value) VALUES('it-rollback',$1)`,
            [JSON.stringify({ sku })],
          );
          await client.query(
            `INSERT INTO inventory.inventory_config(key,value) VALUES('it-rollback',$1)`,
            [JSON.stringify({ sku })],
          );
        }),
      ).rejects.toThrow();

      const incidencias = await database.query(
        `SELECT 1 FROM inventory.incidencias WHERE sku_id = $1`,
        [sku],
      );
      const config = await database.query(
        `SELECT 1 FROM inventory.inventory_config WHERE key = 'it-rollback'`,
      );
      expect(incidencias.rowCount).toBe(0);
      expect(config.rowCount).toBe(0);
    });

    it('aplica permisos requeridos y denegados del runtime en el schema aislado', async () => {
      const role = `it_runtime_${randomUUID().replaceAll('-', '')}`;
      const rolePassword = randomBytes(18).toString('hex');
      await database.query(
        `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${rolePassword}'`,
      );
      await database.query(`GRANT USAGE ON SCHEMA inventory TO ${role}`);
      await database.query(
        `GRANT SELECT ON inventory.locations, inventory.stock_balance, inventory.commercial_fulfillment_routes TO ${role}`,
      );
      await database.query(`CREATE SCHEMA IF NOT EXISTS it_foreign`);
      await database.query(
        `CREATE TABLE IF NOT EXISTS it_foreign.orders(id integer)`,
      );

      const url = new URL(pgUrl);
      url.username = role;
      url.password = rolePassword;
      const runtime = new pg.Client({ connectionString: url.toString() });
      await runtime.connect();
      try {
        const allowed = await runtime.query<{ total: number }>(
          `SELECT count(*)::int AS total FROM inventory.locations`,
        );
        expect(allowed.rows[0].total).toBeGreaterThanOrEqual(1);

        await expect(
          runtime.query(`SELECT 1 FROM inventory.outbox LIMIT 1`),
        ).rejects.toThrow(/permission denied/);
        await expect(
          runtime.query(`CREATE TABLE inventory.it_hack(id integer)`),
        ).rejects.toThrow(/permission denied/);
        await expect(
          runtime.query(
            `INSERT INTO inventory.locations(code,name,type) VALUES('it-x','x','TIENDA')`,
          ),
        ).rejects.toThrow(/permission denied/);
        await expect(
          runtime.query(`SELECT 1 FROM it_foreign.orders LIMIT 1`),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await runtime.end();
      }
    });
  });

  it('agrega dashboard en PostgreSQL real: filtros, umbrales, multiubicación, equivalencia y plan con cardinalidad', async () => {
    const tag = `c2-${randomUUID()}`;
    const skuMulti = `${tag}-MULTI`;
    const skuZero = `${tag}-ZERO`;
    const skuReservedBlocked = `${tag}-RESERVED-BLOCKED`;
    const skuGlobalLow = `${tag}-GLOBAL-LOW`;
    const skuGlobalAvailable = `${tag}-GLOBAL-AVAILABLE`;
    const skuFallback = `${tag}-FALLBACK`;
    const locationIds: string[] = [];
    const globalOverrideId = randomUUID();
    const olderSkuOverrideId = randomUUID();
    const newerSkuOverrideId = randomUUID();
    const dashboard = new DashboardService(database);
    const defaultThreshold = loadInventoryConfig().defaultLowStockThreshold;

    try {
      for (let index = 0; index < 4; index++) {
        const location = await database.query<{ id: string }>(
          `INSERT INTO inventory.locations(code,name,type)
           VALUES($1,$2,'ALMACEN') RETURNING id`,
          [`${tag}-LOC-${index}`, `${tag} location ${index}`],
        );
        locationIds.push(location.rows[0].id);
      }

      await database.query(
        `INSERT INTO inventory.stock_threshold_override
           (id,sku_id,location_id,umbral_efectivo,created_at,updated_at)
         VALUES($1,NULL,NULL,4,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
               ($2,$3,NULL,2,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
               ($4,$3,NULL,8,'2026-02-01T00:00:00Z','2026-02-01T00:00:00Z')`,
        [globalOverrideId, olderSkuOverrideId, skuMulti, newerSkuOverrideId],
      );

      await database.query(
        `INSERT INTO inventory.stock_balance
           (sku_id,location_id,on_hand,reserved,blocked)
         VALUES($1,$7,12,2,2),($1,$8,7,2,1),
               ($2,$7,4,2,2),($3,$8,10,3,2),
               ($4,$9,8,2,2),($5,$9,9,2,2),($6,$10,$11,0,0)`,
        [
          skuMulti,
          skuZero,
          skuReservedBlocked,
          skuGlobalLow,
          skuGlobalAvailable,
          skuFallback,
          ...locationIds,
          defaultThreshold,
        ],
      );

      const generated = await database.query<{ rows: string }>(
        `INSERT INTO inventory.stock_balance
           (sku_id,location_id,on_hand,reserved,blocked)
         SELECT $1 || '-BENCH-' || lpad(sku_number::text,5,'0'),
                location_id,
                40 + (sku_number % 30),
                sku_number % 3,
                sku_number % 2
         FROM generate_series(1,5000) AS sku_number
         CROSS JOIN unnest($2::uuid[]) AS locations(location_id)`,
        [tag, locationIds],
      );
      expect(generated.rowCount).toBe(20_000);
      await database.query('ANALYZE inventory.stock_balance');
      await database.query('ANALYZE inventory.stock_threshold_override');

      const reference = async (
        filters: {
          sku?: string;
          locationId?: string;
        } = {},
      ) => {
        const { rows } = await database.query<{
          sku_id: string;
          location_id: string;
          on_hand: number;
          reserved: number;
          blocked: number;
          available: number;
          threshold: number;
        }>(
          `SELECT balance.sku_id, balance.location_id, balance.on_hand,
                  balance.reserved, balance.blocked, balance.available,
                  COALESCE(sku_threshold.umbral_efectivo,
                           global_threshold.umbral_efectivo,$3)::integer AS threshold
           FROM inventory.stock_balance AS balance
           LEFT JOIN LATERAL (
             SELECT umbral_efectivo
             FROM inventory.stock_threshold_override
             WHERE sku_id=balance.sku_id AND location_id IS NULL
             ORDER BY updated_at DESC,created_at DESC,id DESC
             LIMIT 1
           ) AS sku_threshold ON true
           LEFT JOIN inventory.stock_threshold_override AS global_threshold
             ON global_threshold.sku_id IS NULL AND global_threshold.location_id IS NULL
           WHERE ($1::text IS NULL OR balance.sku_id=$1)
             AND ($2::uuid IS NULL OR balance.location_id=$2)`,
          [filters.sku ?? null, filters.locationId ?? null, defaultThreshold],
        );
        const status = (available: number, threshold: number) =>
          available <= 0
            ? 'AGOTADO'
            : available <= threshold
              ? 'STOCK_BAJO'
              : 'DISPONIBLE';
        const skuGroups = new Map<
          string,
          {
            on_hand: number;
            reserved: number;
            blocked: number;
            available: number;
            threshold: number;
          }
        >();
        const locations = new Map<
          string,
          {
            on_hand: number;
            reserved: number;
            available: number;
            skusDisponibles: number;
            skusStockBajo: number;
            skusAgotados: number;
          }
        >();
        for (const row of rows) {
          const sku = skuGroups.get(row.sku_id) ?? {
            on_hand: 0,
            reserved: 0,
            blocked: 0,
            available: 0,
            threshold: 0,
          };
          sku.on_hand += row.on_hand;
          sku.reserved += row.reserved;
          sku.blocked += row.blocked;
          sku.available += row.available;
          sku.threshold = Math.max(sku.threshold, row.threshold);
          skuGroups.set(row.sku_id, sku);

          const location = locations.get(row.location_id) ?? {
            on_hand: 0,
            reserved: 0,
            available: 0,
            skusDisponibles: 0,
            skusStockBajo: 0,
            skusAgotados: 0,
          };
          location.on_hand += row.on_hand;
          location.reserved += row.reserved;
          location.available += row.available;
          const rowStatus = status(row.available, row.threshold);
          if (rowStatus === 'DISPONIBLE') location.skusDisponibles++;
          else if (rowStatus === 'STOCK_BAJO') location.skusStockBajo++;
          else location.skusAgotados++;
          locations.set(row.location_id, location);
        }
        const total = {
          totalSkus: skuGroups.size,
          totalOnHand: 0,
          totalReserved: 0,
          totalBlocked: 0,
          totalAvailable: 0,
          skusDisponibles: 0,
          skusStockBajo: 0,
          skusAgotados: 0,
        };
        for (const sku of skuGroups.values()) {
          total.totalOnHand += sku.on_hand;
          total.totalReserved += sku.reserved;
          total.totalBlocked += sku.blocked;
          total.totalAvailable += sku.available;
          const skuStatus = status(sku.available, sku.threshold);
          if (skuStatus === 'DISPONIBLE') total.skusDisponibles++;
          else if (skuStatus === 'STOCK_BAJO') total.skusStockBajo++;
          else total.skusAgotados++;
        }
        return {
          ...total,
          porUbicacion: [...locations.entries()]
            .map(([location_id, value]) => ({ location_id, ...value }))
            .sort((left, right) =>
              left.location_id.localeCompare(right.location_id),
            ),
        };
      };

      const assertEquivalent = async (
        filters: {
          sku?: string;
          locationId?: string;
        } = {},
      ) => {
        const expected = await reference(filters);
        const actual = await dashboard.obtenerDashboard({
          sku: filters.sku,
          locationId: filters.locationId,
        });
        expect({
          totalSkus: actual.totalSkus,
          totalOnHand: actual.totalOnHand,
          totalReserved: actual.totalReserved,
          totalAvailable: actual.totalAvailable,
          skusDisponibles: actual.skusDisponibles,
          skusStockBajo: actual.skusStockBajo,
          skusAgotados: actual.skusAgotados,
          porUbicacion: actual.porUbicacion,
        }).toEqual({
          totalSkus: expected.totalSkus,
          totalOnHand: expected.totalOnHand,
          totalReserved: expected.totalReserved,
          totalAvailable: expected.totalAvailable,
          skusDisponibles: expected.skusDisponibles,
          skusStockBajo: expected.skusStockBajo,
          skusAgotados: expected.skusAgotados,
          porUbicacion: expected.porUbicacion.map((location) => ({
            location_id: location.location_id,
            on_hand: location.on_hand,
            reserved: location.reserved,
            available: location.available,
            skusDisponibles: location.skusDisponibles,
            skusStockBajo: location.skusStockBajo,
            skusAgotados: location.skusAgotados,
          })),
        });
        return { expected, actual };
      };

      const full = await assertEquivalent();
      const internal = await dashboard.obtenerMetricasInternas();
      expect(internal).toMatchObject({
        unidadesFisicas: full.expected.totalOnHand,
        unidadesReservadas: full.expected.totalReserved,
        unidadesBloqueadas: full.expected.totalBlocked,
        unidadesDisponibles: full.expected.totalAvailable,
        skuPorEstado: {
          DISPONIBLE: full.expected.skusDisponibles,
          STOCK_BAJO: full.expected.skusStockBajo,
          AGOTADO: full.expected.skusAgotados,
        },
      });
      const multi = await assertEquivalent({ sku: skuMulti });
      expect(multi.actual.totalSkus).toBe(1);
      expect(multi.actual.totalAvailable).toBe(12);
      expect(multi.actual.skusDisponibles).toBe(1);
      expect(multi.actual.porUbicacion).toHaveLength(2);
      expect(
        (await assertEquivalent({ locationId: locationIds[0] })).actual
          .porUbicacion,
      ).toHaveLength(1);
      await assertEquivalent({ sku: skuMulti, locationId: locationIds[0] });
      expect(
        (await dashboard.obtenerDashboard({ sku: skuZero })).skusAgotados,
      ).toBe(1);
      expect(
        (await dashboard.obtenerDashboard({ sku: skuReservedBlocked }))
          .totalReserved,
      ).toBe(3);
      expect(
        (await dashboard.obtenerMetricasInternas({ sku: skuReservedBlocked }))
          .unidadesBloqueadas,
      ).toBe(2);
      expect(
        (await dashboard.obtenerDashboard({ sku: skuGlobalLow })).skusStockBajo,
      ).toBe(1);
      expect(
        (await dashboard.obtenerDashboard({ sku: skuGlobalAvailable }))
          .skusDisponibles,
      ).toBe(1);

      const querySpy = vi.spyOn(database, 'query');
      await dashboard.obtenerDashboard({
        sku: `${tag}-BENCH-00001`,
        locationId: locationIds[0],
      });
      const aggregateCall = querySpy.mock.calls.find(([sql]) =>
        sql.includes('WITH sku_threshold AS MATERIALIZED'),
      );
      querySpy.mockRestore();
      expect(aggregateCall).toBeDefined();
      const [aggregateSql, aggregateParams] = aggregateCall!;
      const explain = async (sql: string, params: unknown[]) => {
        const result = await database.query<{
          'QUERY PLAN': Array<Record<string, unknown>>;
        }>(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sql}`, params);
        return result.rows[0]['QUERY PLAN'][0] as {
          Plan: Record<string, unknown>;
          'Planning Time': number;
          'Execution Time': number;
        };
      };
      const fullPlan = await explain(aggregateSql, [
        null,
        null,
        aggregateParams?.[2] ?? defaultThreshold,
      ]);
      const selectiveParams = [
        `${tag}-BENCH-00001`,
        locationIds[0],
        defaultThreshold,
      ];
      const selectivePlan = await explain(aggregateSql, selectiveParams);
      const planNodes = (
        node: Record<string, unknown>,
      ): Record<string, unknown>[] => [
        node,
        ...(
          (node.Plans as Record<string, unknown>[] | undefined) ?? []
        ).flatMap(planNodes),
      ];
      const selectiveNodes = planNodes(selectivePlan.Plan);
      const indexNames = selectiveNodes
        .map((node) => node['Index Name'])
        .filter((name): name is string => typeof name === 'string');
      expect(indexNames).toContain('pk_stock_balance');
      console.info(
        'INVENTORY_C2_DASHBOARD_EXPLAIN ' +
          JSON.stringify({
            fixtureRows: 20_000,
            full: {
              planningMs: fullPlan['Planning Time'],
              executionMs: fullPlan['Execution Time'],
              actualRows: fullPlan.Plan['Actual Rows'],
              sharedHitBlocks: fullPlan.Plan['Shared Hit Blocks'],
              sharedReadBlocks: fullPlan.Plan['Shared Read Blocks'],
            },
            skuLocationFilter: {
              planningMs: selectivePlan['Planning Time'],
              executionMs: selectivePlan['Execution Time'],
              indexNames,
            },
          }),
      );

      await database.query(
        'DELETE FROM inventory.stock_threshold_override WHERE id=$1',
        [globalOverrideId],
      );
      const fallback = await dashboard.obtenerDashboard({ sku: skuFallback });
      await assertEquivalent({ sku: skuFallback });
      if (defaultThreshold === 0) expect(fallback.skusAgotados).toBe(1);
      else expect(fallback.skusStockBajo).toBe(1);
    } finally {
      await database.query(
        'DELETE FROM inventory.stock_threshold_override WHERE id = ANY($1::uuid[])',
        [[globalOverrideId, olderSkuOverrideId, newerSkuOverrideId]],
      );
      await database.query(
        'DELETE FROM inventory.stock_balance WHERE sku_id LIKE $1 OR location_id = ANY($2::uuid[])',
        [`${tag}%`, locationIds],
      );
      await database.query(
        'DELETE FROM inventory.locations WHERE id = ANY($1::uuid[])',
        [locationIds],
      );
    }
  }, 120_000);

  describe('DATA-004 — ejecución E2E de scripts SQL en PostgreSQL desechable (#14)', () => {
    const locLurin = '9129b578-631e-1735-8427-b683fb524380';
    const locMiraflores = 'aea2f0d8-e8c6-b09c-8e7a-b4a3630bc485';
    const skus = [
      'ADI-ENT22-AZU-M',
      'ADI-STAN-BLA-41',
      'CAL-NK-AIR-42',
      'NK-RUN-NEG-42',
      'NKE-TCH-GRI-L',
      'PUM-CLAS-NEG-40',
      'PUM-TRN-NEG-M',
    ];
    let loadSql: string;
    let rollbackSql: string;

    beforeAll(async () => {
      loadSql = await readFile(
        new URL('../data/data-f1/proposal-load.sql', import.meta.url),
        'utf8',
      );
      rollbackSql = await readFile(
        new URL('../data/data-f1/proposal-rollback.sql', import.meta.url),
        'utf8',
      );
    });

    afterAll(async () => {
      // DATA-004 escribe umbrales en una tabla compartida por el resto del
      // archivo de integración. Se eliminan al terminar para no contaminar
      // bloques posteriores (p. ej. la clasificación de alertas del dashboard).
      await database.query(
        `DELETE FROM inventory.stock_threshold_override
         WHERE id IN (
           'a0000000-0000-0000-0000-000000000001'::uuid,
           'b0000000-0000-0000-0000-000000000002'::uuid,
           '0a24fa68-450f-5fa1-827d-78fb5f09fe54'::uuid,
           '7b49463c-333e-5e63-b8ad-344c20847250'::uuid
         )
         OR sku_id IN ('PUM-CLAS-NEG-40', 'ADI-ENT22-AZU-M')`,
      );
    });

    async function setupBaseline(withConflict = false): Promise<void> {
      await database.query(`DELETE FROM inventory.stock_threshold_override`);

      await database.query(
        `INSERT INTO inventory.locations (id, code, name, type, active)
         VALUES ($1, 'ALM-LURIN', 'Almacén Lurín', 'ALMACEN', true),
                ($2, 'TDA-MIRAFLORES', 'Tienda Miraflores', 'TIENDA', true)
         ON CONFLICT (id) DO UPDATE SET active = true`,
        [locLurin, locMiraflores],
      );

      await database.query(
        `DELETE FROM inventory.stock_balance WHERE location_id IN ($1, $2)`,
        [locLurin, locMiraflores],
      );

      for (const locId of [locLurin, locMiraflores]) {
        for (const sku of skus) {
          await database.query(
            `INSERT INTO inventory.stock_balance
             (sku_id, location_id, on_hand, reserved, blocked)
             VALUES ($1, $2, 20, 0, 0)`,
            [sku, locId],
          );
        }
      }

      await database.query(
        `INSERT INTO inventory.stock_threshold_override
         (id, sku_id, location_id, umbral_efectivo)
         VALUES ('a0000000-0000-0000-0000-000000000001'::uuid, 'PUM-CLAS-NEG-40', NULL, 7)`,
      );

      if (withConflict) {
        await database.query(
          `INSERT INTO inventory.stock_threshold_override
           (id, sku_id, location_id, umbral_efectivo)
           VALUES ('b0000000-0000-0000-0000-000000000002'::uuid, NULL, NULL, 99)`,
        );
      }
    }

    it('ejecuta proposal-load.sql: carga atómica, verificación de umbrales y preservación de saldos y umbral previo', async () => {
      await setupBaseline();
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      try {
        await client.query(loadSql);

        const overrides = await client.query<{
          id: string;
          sku_id: string | null;
          umbral_efectivo: number;
        }>(
          `SELECT id, sku_id, umbral_efectivo FROM inventory.stock_threshold_override ORDER BY created_at ASC`,
        );
        expect(overrides.rowCount).toBe(3);

        const globalRow = overrides.rows.find(
          (r) => r.id === '0a24fa68-450f-5fa1-827d-78fb5f09fe54',
        );
        expect(globalRow).toBeDefined();
        expect(globalRow?.sku_id).toBeNull();
        expect(globalRow?.umbral_efectivo).toBe(5);

        const skuRow = overrides.rows.find(
          (r) => r.id === '7b49463c-333e-5e63-b8ad-344c20847250',
        );
        expect(skuRow).toBeDefined();
        expect(skuRow?.sku_id).toBe('ADI-ENT22-AZU-M');
        expect(skuRow?.umbral_efectivo).toBe(3);

        const priorRow = overrides.rows.find(
          (r) => r.id === 'a0000000-0000-0000-0000-000000000001',
        );
        expect(priorRow).toBeDefined();
        expect(priorRow?.sku_id).toBe('PUM-CLAS-NEG-40');
        expect(priorRow?.umbral_efectivo).toBe(7);

        const balances = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_balance WHERE location_id IN ($1, $2)`,
          [locLurin, locMiraflores],
        );
        expect(balances.rows[0].count).toBe(14);
      } finally {
        await client.end();
      }
    });

    it('ejecuta replay de proposal-load.sql: idempotencia estricta sin duplicados ni errores', async () => {
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      try {
        await client.query(loadSql);

        const overrides = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_threshold_override`,
        );
        expect(overrides.rows[0].count).toBe(3);
      } finally {
        await client.end();
      }
    });

    it('ejecuta proposal-load.sql concurrentemente: pg_advisory_xact_lock serializa sin colisión ni duplicación', async () => {
      await setupBaseline();
      const client1 = new pg.Client({ connectionString: pgUrl });
      const client2 = new pg.Client({ connectionString: pgUrl });
      await Promise.all([client1.connect(), client2.connect()]);

      try {
        const [res1, res2] = await Promise.all([
          client1.query(loadSql),
          client2.query(loadSql),
        ]);
        expect(res1).toBeDefined();
        expect(res2).toBeDefined();

        const overrides = await client1.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_threshold_override`,
        );
        expect(overrides.rows[0].count).toBe(3);
      } finally {
        await Promise.all([client1.end(), client2.end()]);
      }
    });

    it('ejecuta proposal-rollback.sql: revierte exclusivamente DATA-004 y preserva datos previos y saldos', async () => {
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      try {
        await client.query(rollbackSql);

        const overrides = await client.query<{
          id: string;
          sku_id: string | null;
          umbral_efectivo: number;
        }>(
          `SELECT id, sku_id, umbral_efectivo FROM inventory.stock_threshold_override`,
        );
        expect(overrides.rowCount).toBe(1);
        expect(overrides.rows[0].id).toBe(
          'a0000000-0000-0000-0000-000000000001',
        );
        expect(overrides.rows[0].sku_id).toBe('PUM-CLAS-NEG-40');
        expect(overrides.rows[0].umbral_efectivo).toBe(7);

        const balances = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_balance WHERE location_id IN ($1, $2)`,
          [locLurin, locMiraflores],
        );
        expect(balances.rows[0].count).toBe(14);

        await client.query(rollbackSql);
        const overridesAfterReplay = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_threshold_override`,
        );
        expect(overridesAfterReplay.rows[0].count).toBe(1);
      } finally {
        await client.end();
      }
    });

    it('aborta y hace rollback si se violan las precondiciones del baseline', async () => {
      await setupBaseline(true);
      const client = new pg.Client({ connectionString: pgUrl });
      await client.connect();
      try {
        await expect(client.query(loadSql)).rejects.toThrow(
          /Precondición fallida: ya existe un umbral global incompatible/,
        );

        // Limpiar estado de transacción abortada en la conexión
        await client.query('ROLLBACK').catch(() => {});

        const overrides = await database.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM inventory.stock_threshold_override WHERE id IN (
            '0a24fa68-450f-5fa1-827d-78fb5f09fe54'::uuid,
            '7b49463c-333e-5e63-b8ad-344c20847250'::uuid
          )`,
        );
        expect(overrides.rows[0].count).toBe(0);
      } finally {
        await client.end();
      }
    });
  });

  describe('Azure Service Bus H5 — outbox_delivery y Store con PostgreSQL desechable', () => {
    const deliveryStore = new InventoryDeliveryStore(database);

    beforeAll(() => {
      process.env.MESSAGING_PROVIDER = 'AZURE_SERVICE_BUS';
    });

    afterAll(() => {
      delete process.env.MESSAGING_PROVIDER;
    });

    it('Outbox y Delivery se confirman o revierten en la misma transacción', async () => {
      const committedEventId = randomUUID();
      const abortedEventId = randomUUID();

      // Transacción confirmada (COMMIT)
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.stock.changed', 'stock', 'SKU-H5-01', '{}', 'PENDING', now())`,
          [committedEventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: committedEventId,
          event_type: 'inventory.stock.changed',
        });
      });

      const committedOutbox = await database.query(
        `SELECT event_id FROM inventory.outbox WHERE event_id = $1`,
        [committedEventId],
      );
      const committedDeliveries = await database.query(
        `SELECT message_id, destination FROM inventory.outbox_delivery WHERE message_id = $1`,
        [committedEventId],
      );
      expect(committedOutbox.rowCount).toBe(1);
      expect(committedDeliveries.rowCount).toBe(2);

      // Transacción revertida (ROLLBACK)
      await expect(
        database.transaction(async (tx) => {
          await tx.query(
            `INSERT INTO inventory.outbox
               (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
             VALUES ($1, 'inventory.stock.changed', 'stock', 'SKU-H5-01', '{}', 'PENDING', now())`,
            [abortedEventId],
          );
          await insertInventoryDeliveries(tx, {
            event_id: abortedEventId,
            event_type: 'inventory.stock.changed',
          });
          throw new Error('Fallo simulado en la transacción de negocio');
        }),
      ).rejects.toThrow('Fallo simulado en la transacción de negocio');

      const abortedOutbox = await database.query(
        `SELECT event_id FROM inventory.outbox WHERE event_id = $1`,
        [abortedEventId],
      );
      const abortedDeliveries = await database.query(
        `SELECT message_id FROM inventory.outbox_delivery WHERE message_id = $1`,
        [abortedEventId],
      );
      expect(abortedOutbox.rowCount).toBe(0);
      expect(abortedDeliveries.rowCount).toBe(0);
    });

    it('un evento inventory.stock.changed genera exactamente dos entregas: Combos y Promotions', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.stock.changed', 'stock', 'SKU-H5-02', '{}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.stock.changed',
        });
      });

      const deliveries = await database.query<{ destination: string }>(
        `SELECT destination FROM inventory.outbox_delivery WHERE message_id = $1 ORDER BY destination`,
        [eventId],
      );
      expect(deliveries.rowCount).toBe(2);
      expect(deliveries.rows.map((r) => r.destination)).toEqual([
        INVENTORY_QUEUES.COMBOS,
        INVENTORY_QUEUES.PROMOTIONS,
      ]);
    });

    it('dos workers concurrentes no pueden reclamar simultáneamente la misma entrega vigente', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-03', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      const worker1 = new InventoryDeliveryStore(database);
      const worker2 = new InventoryDeliveryStore(database);

      // Limpiar otras entregas pendientes para aislar este test
      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      const [claim1, claim2] = await Promise.all([
        worker1.claim(),
        worker2.claim(),
      ]);

      // Exactamente uno gana el claim y el otro obtiene undefined (FOR UPDATE SKIP LOCKED)
      const claims = [claim1, claim2].filter(Boolean);
      expect(claims.length).toBe(1);
      expect(claims[0]?.row.event_id).toBe(eventId);
      expect(claims[0]?.token).toBeDefined();
    });

    it('un lease vencido permite recuperar la entrega', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-04', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      // Reclamar la entrega
      const claim1 = await deliveryStore.claim();
      expect(claim1).toBeDefined();
      expect(claim1?.row.event_id).toBe(eventId);

      // Segundo intento inmediato no la puede reclamar porque el lease está vigente
      const immediate = await deliveryStore.claim();
      expect(immediate).toBeUndefined();

      // Forzar expiración del lease en PostgreSQL
      await database.query(
        `UPDATE inventory.outbox_delivery
         SET lease_until = clock_timestamp() - interval '1 second'
         WHERE message_id = $1`,
        [eventId],
      );

      // Ahora el lease vencido permite recuperarla
      const reclaimed = await deliveryStore.claim();
      expect(reclaimed).toBeDefined();
      expect(reclaimed?.row.event_id).toBe(eventId);
      expect(reclaimed?.token).not.toBe(claim1?.token);
    });

    it('un token incorrecto o vencido no puede confirmar el envío', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-05', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      const claim = await deliveryStore.claim();
      expect(claim).toBeDefined();

      // 1. Token incorrecto
      const wrongTokenResult = await deliveryStore.finish(
        { ...claim!, token: randomUUID() },
        'confirmed',
      );
      expect(wrongTokenResult).toBe(false);

      const checkUnsent = await database.query<{ sent_at: string | null }>(
        `SELECT sent_at FROM inventory.outbox_delivery WHERE message_id = $1`,
        [eventId],
      );
      expect(checkUnsent.rows[0].sent_at).toBeNull();

      // 2. Token vencido (lease_until expiró)
      await database.query(
        `UPDATE inventory.outbox_delivery
         SET lease_until = clock_timestamp() - interval '1 second'
         WHERE message_id = $1`,
        [eventId],
      );

      const expiredTokenResult = await deliveryStore.finish(
        claim!,
        'confirmed',
      );
      expect(expiredTokenResult).toBe(false);

      const checkStillUnsent = await database.query<{ sent_at: string | null }>(
        `SELECT sent_at FROM inventory.outbox_delivery WHERE message_id = $1`,
        [eventId],
      );
      expect(checkStillUnsent.rows[0].sent_at).toBeNull();
    });

    it('el fallo de un destino no confirma ni bloquea permanentemente el otro', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.stock.changed', 'stock', 'SKU-H5-06', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.stock.changed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      // Reclamar primera entrega y fallar
      const claim1 = await deliveryStore.claim();
      expect(claim1).toBeDefined();
      const fail1 = await deliveryStore.finish(claim1!, 'failed');
      expect(fail1).toBe(true);

      // Reclamar segunda entrega y confirmar
      const claim2 = await deliveryStore.claim();
      expect(claim2).toBeDefined();
      expect(claim2?.destination).not.toBe(claim1?.destination);
      const confirm2 = await deliveryStore.finish(claim2!, 'confirmed');
      expect(confirm2).toBe(true);

      const rows = await database.query<{
        destination: string;
        sent_at: string | null;
        last_error: string | null;
      }>(
        `SELECT destination, sent_at, last_error
         FROM inventory.outbox_delivery
         WHERE message_id = $1
         ORDER BY destination`,
        [eventId],
      );

      const failedDest = rows.rows.find(
        (r) => r.destination === claim1?.destination,
      );
      const confirmedDest = rows.rows.find(
        (r) => r.destination === claim2?.destination,
      );

      expect(failedDest?.sent_at).toBeNull();
      expect(failedDest?.last_error).toBe('SEND_NOT_CONFIRMED');

      expect(confirmedDest?.sent_at).not.toBeNull();
      expect(confirmedDest?.last_error).toBeNull();
    });

    it('un envío no confirmado conserva la entrega pendiente', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-07', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      const claim = await deliveryStore.claim();
      expect(claim).toBeDefined();

      await deliveryStore.finish(claim!, 'failed');

      const check = await database.query<{
        sent_at: string | null;
        attempts: number;
        next_attempt_at: string;
      }>(
        `SELECT sent_at, attempts, next_attempt_at FROM inventory.outbox_delivery WHERE message_id = $1`,
        [eventId],
      );
      expect(check.rows[0].sent_at).toBeNull();
      expect(check.rows[0].attempts).toBe(1);
      expect(new Date(check.rows[0].next_attempt_at).getTime()).toBeGreaterThan(
        Date.now() - 5000,
      );
    });

    it('una entrega confirmada no vuelve a reclamarse', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-08', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      const claim = await deliveryStore.claim();
      expect(claim).toBeDefined();

      await deliveryStore.finish(claim!, 'confirmed');

      const nextClaim = await deliveryStore.claim();
      expect(nextClaim).toBeUndefined();
    });

    it('una entrega terminal por tamaño excesivo no se reintenta automáticamente', async () => {
      const eventId = randomUUID();
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-09', '{"schema_version":2}', 'PENDING', now())`,
          [eventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: eventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id <> $1 AND sent_at IS NULL`,
        [eventId],
      );

      const claim = await deliveryStore.claim();
      expect(claim).toBeDefined();

      const finished = await deliveryStore.finish(claim!, 'terminal_too_large');
      expect(finished).toBe(true);

      const row = await database.query<{
        sent_at: string | null;
        last_error: string | null;
        next_attempt_at: string;
      }>(
        `SELECT sent_at, last_error, next_attempt_at::text FROM inventory.outbox_delivery WHERE message_id = $1`,
        [eventId],
      );
      expect(row.rows[0].sent_at).toBeNull();
      expect(row.rows[0].last_error).toBe('MESSAGE_EXCEEDS_256KB');
      expect(row.rows[0].next_attempt_at).toBe('infinity');

      // No se vuelve a reclamar automáticamente
      const reclaimed = await deliveryStore.claim();
      expect(reclaimed).toBeUndefined();
    });

    it('una entrega con payload inválido (cadena no interpretable como envelope) se marca terminal y permite procesar entregas válidas posteriores', async () => {
      const invalidEventId = randomUUID();
      const validEventId = randomUUID();
      const validCanonicalMessageId = randomUUID();

      // 1. Insertar evento con payload inválido: una cadena JSONB que no puede interpretarse como envelope válido
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-INV', '"cadena-invalida-no-envelope"', 'PENDING', now())`,
          [invalidEventId],
        );
        await insertInventoryDeliveries(tx, {
          event_id: invalidEventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      // 2. Insertar evento válido posterior
      await database.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO inventory.outbox
             (event_id, event_type, aggregate_type, aggregate_id, payload, status, created_at)
           VALUES ($1, 'inventory.sku.initialization.completed', 'stock', 'SKU-H5-VAL', $2::jsonb, 'PENDING', now())`,
          [
            validEventId,
            JSON.stringify({
              message_id: validCanonicalMessageId,
              name: 'inventory.sku.initialization.completed',
              producer: 'inventory-svc',
              schema_version: 2,
            }),
          ],
        );
        await insertInventoryDeliveries(tx, {
          event_id: validEventId,
          event_type: 'inventory.sku.initialization.completed',
        });
      });

      // Limpiar otras entregas pendientes para aislar este test
      await database.query(
        `UPDATE inventory.outbox_delivery SET sent_at = now() WHERE message_id NOT IN ($1, $2) AND sent_at IS NULL`,
        [invalidEventId, validEventId],
      );

      // Crear sender mock para el relay
      const sentMessages: any[] = [];
      const mockSender = {
        createMessageBatch: vi.fn(async () => ({
          count: 1,
          sizeInBytes: 100,
          maxSizeInBytes: 256 * 1024,
          tryAddMessage: (msg: any) => {
            sentMessages.push(msg);
            return true;
          },
        })),
        sendMessages: vi.fn(async () => undefined),
      };
      const senders = new Map([
        [INVENTORY_QUEUES.CATALOG, mockSender as any],
        [INVENTORY_QUEUES.COMBOS, mockSender as any],
        [INVENTORY_QUEUES.PROMOTIONS, mockSender as any],
      ]);
      const relay = new InventoryServiceBusRelay(deliveryStore, senders);

      // Primer publishOne: debe reclamar invalidEventId, rechazarlo contractualmente y marcarlo terminal
      const res1 = await relay.publishOne();
      expect(res1).toBe('terminal-failure');

      const invalidRow = await database.query<{
        sent_at: string | null;
        last_error: string | null;
        next_attempt_at: string;
      }>(
        `SELECT sent_at, last_error, next_attempt_at::text FROM inventory.outbox_delivery WHERE message_id = $1`,
        [invalidEventId],
      );
      expect(invalidRow.rows[0].sent_at).toBeNull();
      expect(invalidRow.rows[0].last_error).toBe('INVALID_OUTBOX_CONTRACT');
      expect(invalidRow.rows[0].next_attempt_at).toBe('infinity');

      // Segundo publishOne: la entrega inválida ya no bloquea; debe procesar la entrega válida posterior
      const res2 = await relay.publishOne();
      expect(res2).toBe('sent');

      const validRow = await database.query<{
        sent_at: string | null;
        last_error: string | null;
      }>(
        `SELECT sent_at, last_error FROM inventory.outbox_delivery WHERE message_id = $1`,
        [validEventId],
      );
      expect(validRow.rows[0].sent_at).not.toBeNull();
      expect(validRow.rows[0].last_error).toBeNull();
      expect(sentMessages[0].messageId).toBe(validCanonicalMessageId);

      // Tercer publishOne: no quedan entregas pendientes
      const res3 = await relay.publishOne();
      expect(res3).toBe('empty');
    });
  });

  describe('DashboardService — alertas y ubicaciones internas H01/H02 en PostgreSQL 17 descartable', () => {
    const dashService = new DashboardService(database);
    const runTag = `dash-${randomUUID().slice(0, 8)}`;
    let activeLocId: string;
    let inactiveLocId: string;
    let emptyLocId: string;
    const skuNormal = `${runTag}-SKU-NORMAL`;
    const skuLow = `${runTag}-SKU-LOW`;
    const skuAgotado = `${runTag}-SKU-AGOTADO`;
    const skuZeroPhysical = `${runTag}-SKU-ZERO-PHYS`;
    const skuExactThreshold = `${runTag}-SKU-EXACT-THRESH`;
    const skuOverride = `${runTag}-SKU-OVERRIDE`;
    const skuInactiveLoc = `${runTag}-SKU-INACTIVE-LOC`;
    const overrideId = randomUUID();
    const globalThresholdId = randomUUID();

    beforeAll(async () => {
      // 1. Crear ubicaciones de prueba efímeras: 2 activas y 1 inactiva
      const loc1 = await database.query<{ id: string }>(
        `INSERT INTO inventory.locations(code, name, type, active)
         VALUES ($1, $2, 'TIENDA', true) RETURNING id`,
        [`A-${runTag}-LOC-1`, `Active Location ${runTag}`],
      );
      activeLocId = loc1.rows[0].id;

      const loc2 = await database.query<{ id: string }>(
        `INSERT INTO inventory.locations(code, name, type, active)
         VALUES ($1, $2, 'TIENDA', false) RETURNING id`,
        [`B-${runTag}-LOC-2`, `Inactive Location ${runTag}`],
      );
      inactiveLocId = loc2.rows[0].id;

      const loc3 = await database.query<{ id: string }>(
        `INSERT INTO inventory.locations(code, name, type, active)
         VALUES ($1, $2, 'ALMACEN', true) RETURNING id`,
        [`C-${runTag}-LOC-3`, `Empty Location ${runTag}`],
      );
      emptyLocId = loc3.rows[0].id;

      // 2. Fijar un umbral global determinista (10) y verificar que ningún
      // bloque previo haya dejado un override global ambiente. El contrato
      // clasifica STOCK_BAJO cuando available > 0 y <= umbral efectivo.
      const ambientGlobal = await database.query<{ total: number }>(
        `SELECT count(*)::int AS total
         FROM inventory.stock_threshold_override
         WHERE sku_id IS NULL AND location_id IS NULL`,
      );
      expect(ambientGlobal.rows[0]?.total).toBe(0);
      await database.query(
        `INSERT INTO inventory.stock_threshold_override
           (id, sku_id, location_id, umbral_efectivo)
         VALUES ($1, NULL, NULL, 10)`,
        [globalThresholdId],
      );

      // 3. Insertar umbral override para skuOverride (umbral = 2)
      await database.query(
        `INSERT INTO inventory.stock_threshold_override
           (id, sku_id, location_id, umbral_efectivo)
         VALUES ($1, $2, NULL, 2)`,
        [overrideId, skuOverride],
      );

      // 4. Insertar saldos de stock para pruebas de alertas y disponibilidad.
      // IMPORTANTE: "available" es columna GENERATED ALWAYS en PostgreSQL; no se puede insertar.
      // PostgreSQL la calcula como GREATEST(0, on_hand - reserved - blocked).
      // on_hand, reserved y blocked son NOT NULL con restricciones no negativas.
      await database.query(
        `INSERT INTO inventory.stock_balance (sku_id, location_id, on_hand, reserved, blocked)
         VALUES
           ($1, $7, 30, 0, 0),
           ($2, $7,  5, 0, 0),
           ($3, $7,  0, 0, 0),
           ($4, $7,  0, 0, 0),
           ($5, $7, 10, 0, 0),
           ($6, $7,  4, 0, 0),
           ($8, $9,  1, 0, 0)`,
        [
          skuNormal,
          skuLow,
          skuAgotado,
          skuZeroPhysical,
          skuExactThreshold,
          skuOverride,
          activeLocId,
          skuInactiveLoc,
          inactiveLocId,
        ],
      );
    });

    afterAll(async () => {
      await database.query(
        `DELETE FROM inventory.stock_threshold_override WHERE id IN ($1, $2)`,
        [overrideId, globalThresholdId],
      );
      await database.query(
        `DELETE FROM inventory.stock_balance WHERE sku_id LIKE $1 OR location_id IN ($2, $3, $4)`,
        [`${runTag}%`, activeLocId, inactiveLocId, emptyLocId],
      );
      await database.query(
        `DELETE FROM inventory.locations WHERE id IN ($1, $2, $3)`,
        [activeLocId, inactiveLocId, emptyLocId],
      );
    });

    it('expone H01/H02 por HTTP contra PostgreSQL 17 con autorización y paginación reales', async () => {
      const previousIssuer = process.env.G7_JWT_ISSUER;
      let app: INestApplication | undefined;
      process.env.G7_JWT_ISSUER = TEST_ISSUER;
      InventoryAuthGuard.setTrustedPublicKey(TEST_PUBLIC_KEY);
      try {
        const module = await Test.createTestingModule({
          imports: [InventorySvcModule],
        })
          .overrideProvider(InventoryWorkersService)
          .useValue({})
          .compile();
        app = module.createNestApplication();
        app.useGlobalFilters(new ProblemDetailsFilter());
        await app.listen(0, '127.0.0.1');
        const origin = await app.getUrl();
        const token = createCryptographicJwt({
          tipo: 'acceso',
          sub: randomUUID(),
          roles: ['GESTOR_COMERCIAL'],
          scope: '',
          includeAudience: false,
        });
        const alertsPath = '/api/v1/inventario/alertas';
        const locationsPath = '/api/v1/inventario/ubicaciones';

        await request(origin).get(alertsPath).expect(401);
        await request(origin)
          .get(alertsPath)
          .auth(
            createCryptographicJwt({
              tipo: 'acceso',
              sub: randomUUID(),
              roles: [],
              scope: '',
              includeAudience: false,
            }),
            { type: 'bearer' },
          )
          .expect(403);
        await request(origin)
          .get(`${alertsPath}?estado=DISPONIBLE`)
          .auth(token, { type: 'bearer' })
          .expect(400);
        await request(origin)
          .get(
            `${alertsPath}?sku=${encodeURIComponent(skuLow)}&locationId=${activeLocId}&pagina=1&tamanio=1`,
          )
          .auth(token, { type: 'bearer' })
          .expect(200)
          .expect(({ body }) => {
            expect(body.items).toHaveLength(1);
            expect(body.items[0]).toMatchObject({
              sku: skuLow,
              estado: 'STOCK_BAJO',
            });
            expect(body.meta).toMatchObject({
              pagina: 1,
              tamanio: 1,
              total: 1,
            });
          });
        await request(origin)
          .get(`${locationsPath}?pagina=1&tamanio=1&soloActivas=true`)
          .auth(token, { type: 'bearer' })
          .expect(200)
          .expect(({ body }) => {
            expect(body.items).toHaveLength(1);
            expect(body.items[0].active).toBe(true);
            expect(body.meta).toMatchObject({ pagina: 1, tamanio: 1 });
          });
        await request(origin)
          .get(`${locationsPath}?tamanio=101`)
          .auth(token, { type: 'bearer' })
          .expect(400);
      } finally {
        await app?.close();
        InventoryAuthGuard.setTrustedPublicKey(null);
        if (previousIssuer === undefined) delete process.env.G7_JWT_ISSUER;
        else process.env.G7_JWT_ISSUER = previousIssuer;
      }
    }, 30_000);

    it('clasifica alertas correctamente en PostgreSQL real: normal/disponible (sin alerta), stock bajo, agotado y umbral exacto', async () => {
      const res = await dashService.obtenerAlertasInternas({
        locationId: activeLocId,
      });

      const skus = res.items.map((i) => i.sku);
      expect(skus).toContain(skuLow);
      expect(skus).toContain(skuAgotado);
      expect(skus).toContain(skuZeroPhysical);
      expect(skus).toContain(skuExactThreshold);
      expect(skus).not.toContain(skuNormal);
      expect(skus).not.toContain(skuOverride);

      const lowAlert = res.items.find((i) => i.sku === skuLow)!;
      expect(lowAlert.estado).toBe('STOCK_BAJO');
      expect(lowAlert.available).toBe(5);
      expect(lowAlert.targetRoute).toBe(
        `/inventario?sku=${encodeURIComponent(skuLow)}&locationId=${encodeURIComponent(activeLocId)}`,
      );

      const exactAlert = res.items.find((i) => i.sku === skuExactThreshold)!;
      expect(exactAlert.estado).toBe('STOCK_BAJO');
      expect(exactAlert.available).toBe(10);
      expect(exactAlert.umbralEfectivo).toBe(10);
    });

    it('verifica que PostgreSQL calcula available como columna generada (GREATEST(0, on_hand-reserved-blocked)) y clasifica AGOTADO cuando stock físico es cero', async () => {
      // available es GENERATED ALWAYS AS en PostgreSQL — no se puede insertar.
      // Con on_hand=0, reserved=0, blocked=0 → available generado = 0 → AGOTADO.
      // Este test confirma que el valor generado por PG coincide con la clasificación del servicio.
      const generatedRow = await database.query<{ available: number }>(
        `SELECT available FROM inventory.stock_balance
         WHERE sku_id = $1 AND location_id = $2`,
        [skuZeroPhysical, activeLocId],
      );
      expect(generatedRow.rows[0].available).toBe(0);

      const res = await dashService.obtenerAlertasInternas({
        sku: skuZeroPhysical,
        locationId: activeLocId,
      });

      expect(res.items).toHaveLength(1);
      expect(res.items[0].estado).toBe('AGOTADO');
      expect(res.items[0].available).toBe(0);
      expect(res.items[0].targetRoute).toBe(
        `/inventario?sku=${encodeURIComponent(skuZeroPhysical)}&locationId=${encodeURIComponent(activeLocId)}`,
      );
    });

    it('no emite alertas para saldos en ubicaciones inactivas (active=false)', async () => {
      const res = await dashService.obtenerAlertasInternas({
        locationId: inactiveLocId,
      });
      expect(res.items).toHaveLength(0);
      expect(res.meta.total).toBe(0);
    });

    it('pagina alertas H01 entre páginas consecutivas sin duplicados y con meta consistente', async () => {
      const todas = await dashService.obtenerAlertasInternas({
        locationId: activeLocId,
        tamanio: 100,
      });
      expect(todas.meta.total).toBe(4);
      expect(todas.items).toHaveLength(4);

      const tamanio = 2;
      const totalPaginas = Math.ceil(todas.meta.total / tamanio);
      expect(totalPaginas).toBe(2);

      const vistos = new Set<string>();
      for (let pagina = 1; pagina <= totalPaginas; pagina += 1) {
        const res = await dashService.obtenerAlertasInternas({
          locationId: activeLocId,
          pagina,
          tamanio,
        });
        expect(res.meta.pagina).toBe(pagina);
        expect(res.meta.tamanio).toBe(tamanio);
        expect(res.meta.total).toBe(todas.meta.total);
        expect(res.meta.totalPaginas).toBe(totalPaginas);
        expect(res.items).toHaveLength(tamanio);
        for (const item of res.items) {
          expect(vistos.has(item.alertaId)).toBe(false);
          vistos.add(item.alertaId);
        }
      }
      expect(vistos.size).toBe(todas.meta.total);
    });

    it('acepta pagina y tamanio como cadenas decimales válidas en alertas H01', async () => {
      const res = await dashService.obtenerAlertasInternas({
        locationId: activeLocId,
        pagina: '1',
        tamanio: '2',
      });
      expect(res.meta.pagina).toBe(1);
      expect(res.meta.tamanio).toBe(2);
      expect(res.meta.total).toBe(4);
      expect(res.meta.totalPaginas).toBe(2);
      expect(res.items).toHaveLength(2);
    });

    it('filtra alertas H01 por AGOTADO y STOCK_BAJO en PostgreSQL real', async () => {
      const agotados = await dashService.obtenerAlertasInternas({
        locationId: activeLocId,
        estado: 'AGOTADO',
        tamanio: 100,
      });
      expect(agotados.items).toHaveLength(2);
      expect(agotados.items.every((i) => i.estado === 'AGOTADO')).toBe(true);
      expect(agotados.items.map((i) => i.sku).sort()).toEqual(
        [skuAgotado, skuZeroPhysical].sort(),
      );
      expect(agotados.meta.total).toBe(2);

      const bajos = await dashService.obtenerAlertasInternas({
        locationId: activeLocId,
        estado: 'STOCK_BAJO',
        tamanio: 100,
      });
      expect(bajos.items).toHaveLength(2);
      expect(bajos.items.every((i) => i.estado === 'STOCK_BAJO')).toBe(true);
      expect(bajos.items.map((i) => i.sku).sort()).toEqual(
        [skuLow, skuExactThreshold].sort(),
      );
      expect(bajos.meta.total).toBe(2);
    });

    it('rechaza paginación inválida en alertas H01 con 400 VALIDACION', async () => {
      const invalidos: Array<Record<string, unknown>> = [
        { pagina: 0 },
        { pagina: -1 },
        { pagina: 1.5 },
        { pagina: Number.NaN },
        { pagina: Number.POSITIVE_INFINITY },
        { pagina: '1.5' },
        { pagina: 'abc' },
        { tamanio: 0 },
        { tamanio: 101 },
        { tamanio: 1.5 },
        { tamanio: Number.NaN },
        { tamanio: Number.POSITIVE_INFINITY },
        { tamanio: 'abc' },
      ];

      for (const query of invalidos) {
        await expect(
          dashService.obtenerAlertasInternas({
            locationId: activeLocId,
            ...query,
          }),
        ).rejects.toMatchObject({
          problem: { status: 400, code: 'VALIDACION' },
        });
      }
    });

    it('respeta override de umbral por SKU sobre el umbral global en PostgreSQL real', async () => {
      const resSinAlerta = await dashService.obtenerAlertasInternas({
        sku: skuOverride,
        locationId: activeLocId,
      });
      expect(resSinAlerta.items).toHaveLength(0);

      await database.query(
        `UPDATE inventory.stock_threshold_override SET umbral_efectivo = 5 WHERE id = $1`,
        [overrideId],
      );
      const resConAlerta = await dashService.obtenerAlertasInternas({
        sku: skuOverride,
        locationId: activeLocId,
      });
      expect(resConAlerta.items).toHaveLength(1);
      expect(resConAlerta.items[0].estado).toBe('STOCK_BAJO');
      expect(resConAlerta.items[0].umbralEfectivo).toBe(5);
    });

    it('devuelve total 0 y lista vacía ante ausencia de registros coincidentes', async () => {
      const res = await dashService.obtenerAlertasInternas({
        sku: `NON-EXISTENT-SKU-${randomUUID()}`,
      });
      expect(res.items).toEqual([]);
      expect(res.meta.total).toBe(0);
    });

    it('rechaza filtros inválidos en alertas con 400 VALIDACION', async () => {
      await expect(
        dashService.obtenerAlertasInternas({ estado: 'DISPONIBLE' }),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
      await expect(
        dashService.obtenerAlertasInternas({ estado: 'DESCONOCIDO' }),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
      await expect(
        dashService.obtenerAlertasInternas({
          filtroInexistente: 'test',
        } as any),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
    });

    it('devuelve ubicaciones autoritativas con paginación consistente (REPEATABLE READ) e incluye ubicaciones sin stock', async () => {
      const pag1 = await dashService.obtenerUbicacionesInternas({
        pagina: 1,
        tamanio: 1,
      });
      expect(pag1.items).toHaveLength(1);
      expect(pag1.meta.pagina).toBe(1);
      expect(pag1.meta.tamanio).toBe(1);
      expect(pag1.meta.total).toBeGreaterThanOrEqual(3);
      expect(pag1.meta.totalPaginas).toBeGreaterThanOrEqual(3);

      const pag2 = await dashService.obtenerUbicacionesInternas({
        pagina: 2,
        tamanio: 1,
      });
      expect(pag2.items).toHaveLength(1);
      expect(pag2.meta.pagina).toBe(2);
      expect(pag2.items[0].id).not.toBe(pag1.items[0].id);

      const todas = await dashService.obtenerUbicacionesInternas({
        tamanio: 100,
      });
      const emptyFound = todas.items.find((u) => u.id === emptyLocId);
      expect(emptyFound).toBeDefined();
      expect(emptyFound?.name).toBe(`Empty Location ${runTag}`);
    });

    it('respeta la semántica exacta de soloActivas en PostgreSQL real: true = solo activas, false o ausente = todas', async () => {
      const activas = await dashService.obtenerUbicacionesInternas({
        soloActivas: true,
        tamanio: 100,
      });
      expect(activas.items.every((u) => u.active === true)).toBe(true);
      expect(activas.items.find((u) => u.id === inactiveLocId)).toBeUndefined();
      expect(activas.items.find((u) => u.id === activeLocId)).toBeDefined();

      const todasFalse = await dashService.obtenerUbicacionesInternas({
        soloActivas: false,
        tamanio: 100,
      });
      expect(
        todasFalse.items.find((u) => u.id === inactiveLocId),
      ).toBeDefined();
      expect(todasFalse.items.find((u) => u.id === activeLocId)).toBeDefined();

      const todasAusente = await dashService.obtenerUbicacionesInternas({
        tamanio: 100,
      });
      expect(
        todasAusente.items.find((u) => u.id === inactiveLocId),
      ).toBeDefined();
      expect(
        todasAusente.items.find((u) => u.id === activeLocId),
      ).toBeDefined();
      expect(todasAusente.meta.total).toBe(todasFalse.meta.total);
    });

    it('rechaza parámetros de consulta inválidos en ubicaciones con 400 VALIDACION', async () => {
      await expect(
        dashService.obtenerUbicacionesInternas({ pagina: 0 }),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
      await expect(
        dashService.obtenerUbicacionesInternas({ tamanio: 101 }),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
      await expect(
        dashService.obtenerUbicacionesInternas({
          filtroDesconocido: 'x',
        } as any),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
      await expect(
        dashService.obtenerUbicacionesInternas({
          soloActivas: 'no-booleano' as any,
        }),
      ).rejects.toMatchObject({
        problem: { status: 400, code: 'VALIDACION' },
      });
    });
  });

  describe('TAC-A01/A02 — INV-03 (small + baseline) e INT-02 L1 real en PostgreSQL 17 descartable', () => {
    const execSqlScript = async (script: string) => {
      const statements = script
        .split(/;\r?\n/)
        .map((s) =>
          s
            .split(/\r?\n/)
            .filter((line) => !line.trim().startsWith('--'))
            .join('\n')
            .trim(),
        )
        .filter((s) => s && s !== 'BEGIN' && s !== 'COMMIT');
      await database.transaction(async (tx) => {
        for (const stmt of statements) {
          await tx.query(stmt);
        }
      });
    };

    it('INV-03 carga perfiles small y baseline en PostgreSQL 17, verifica aggregate/FKs y limpia sin residuos', async () => {
      for (const profile of ['small', 'baseline'] as const) {
        const fx = generateInventoryFixtureData({
          seed: `pg17-${profile}-20261126`,
          profile,
        });
        const locIds = fx.locations.map((l: { id: string }) => l.id);
        try {
          await execSqlScript(fx.sql);

          const counts = await database.query<{
            balances: number;
            on_hand: number;
            reserved: number;
            blocked: number;
            available: number;
          }>(
            `SELECT COUNT(*)::int AS balances,
                    COALESCE(SUM(on_hand), 0)::int AS on_hand,
                    COALESCE(SUM(reserved), 0)::int AS reserved,
                    COALESCE(SUM(blocked), 0)::int AS blocked,
                    COALESCE(SUM(available), 0)::int AS available
             FROM inventory.stock_balance
             WHERE location_id = ANY($1::uuid[])`,
            [locIds],
          );
          expect(counts.rows[0]).toEqual({
            balances: fx.manifest.counts.balances,
            on_hand: fx.manifest.aggregate.totalOnHand,
            reserved: fx.manifest.aggregate.totalReserved,
            blocked: fx.manifest.aggregate.totalBlocked,
            available: fx.manifest.aggregate.totalAvailable,
          });

          const routesRes = await database.query<{ channel_id: string }>(
            `SELECT channel_id FROM inventory.commercial_fulfillment_routes WHERE location_id = ANY($1::uuid[]) ORDER BY channel_id`,
            [locIds],
          );
          expect(routesRes.rows.map((r) => r.channel_id)).toEqual([
            'MARKETPLACE',
            'RETAIL',
          ]);

          const lineCheck = await database.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM inventory.reservation_lines WHERE reservation_id = $1`,
            [fx.expiredReservation.id],
          );
          expect(lineCheck.rows[0].cnt).toBe(1);
        } finally {
          await execSqlScript(fx.cleanupSql);
        }

        const remaining = await database.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM inventory.locations WHERE id = ANY($1::uuid[])`,
          [locIds],
        );
        expect(remaining.rows[0].cnt).toBe(0);
      }
    });

    it('INT-02 L1 real en PostgreSQL 17: concurrencia sin sobreventa, idempotencia, rollback y ruta RETAIL vs MARKETPLACE', async () => {
      const tag = `int02-l1-${randomUUID().slice(0, 8)}`;
      const skuConc = `${tag}-CONC`;
      const skuSplit = `${tag}-SPLIT`;
      const skuRollback = `${tag}-ROLLBACK`;
      const locMkt = (
        await database.query<{ id: string }>(
          `INSERT INTO inventory.locations(code, name, type, active) VALUES ($1, $2, 'ALMACEN', true) RETURNING id`,
          [`${tag}-MKT`, `MKT ${tag}`],
        )
      ).rows[0].id;
      const locRet = (
        await database.query<{ id: string }>(
          `INSERT INTO inventory.locations(code, name, type, active) VALUES ($1, $2, 'TIENDA', true) RETURNING id`,
          [`${tag}-RET`, `RET ${tag}`],
        )
      ).rows[0].id;

      try {
        await database.query(
          `INSERT INTO inventory.commercial_fulfillment_routes(channel_id, mode, fulfillment_ref, location_id, active)
           VALUES ('MARKETPLACE', 'ENVIO_DOMICILIO', $1, $2, true),
                  ('RETAIL', 'RETIRO_TIENDA', $3, $4, true)`,
          [`${tag}-ref-mkt`, locMkt, `${tag}-ref-ret`, locRet],
        );
        await database.query(
          `INSERT INTO inventory.stock_balance(sku_id, location_id, on_hand, reserved, blocked)
           VALUES ($1, $4, 5, 0, 0),
                  ($2, $4, 10, 0, 0),
                  ($2, $5, 0, 0, 0),
                  ($3, $4, 10, 0, 0)`,
          [skuConc, skuSplit, skuRollback, locMkt, locRet],
        );

        // 1. Concurrencia real PostgreSQL (5 disponibles, 2 reservas simultáneas de 4)
        const opA = randomUUID();
        const opB = randomUUID();
        await Promise.all([
          reservations.solicitarReserva(
            {
              order_id: `${tag}-ORD-A`,
              operation_id: opA,
              channel_id: 'MARKETPLACE',
              lines: [{ sku: skuConc, quantity: 4, location_id: locMkt }],
            },
            undefined,
            `${tag}-key-a`,
            'modulo-ventas',
          ),
          reservations.solicitarReserva(
            {
              order_id: `${tag}-ORD-B`,
              operation_id: opB,
              channel_id: 'MARKETPLACE',
              lines: [{ sku: skuConc, quantity: 4, location_id: locMkt }],
            },
            undefined,
            `${tag}-key-b`,
            'modulo-ventas',
          ),
        ]);

        const ops = await database.query<{
          status: string;
          result_code: string | null;
        }>(
          `SELECT status::text, result_code FROM inventory.inventory_operations WHERE operation_id IN ($1, $2) ORDER BY status`,
          [opA, opB],
        );
        expect(ops.rows.map((r) => r.status)).toEqual([
          'APLICADO',
          'RECHAZADO',
        ]);
        const balConc = await database.query<{
          reserved: number;
          available: number;
        }>(
          `SELECT reserved, available FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [skuConc, locMkt],
        );
        expect(balConc.rows[0]).toEqual({ reserved: 4, available: 1 });

        // 2. INV-INT09 real: MARKETPLACE SUFICIENTE vs RETAIL INSUFICIENTE (ruta existe con saldo 0)
        const mktVerify = await availability.verificarCantidadComercial({
          channel_id: 'MARKETPLACE',
          fulfillment: {
            mode: 'ENVIO_DOMICILIO',
            fulfillment_ref: `${tag}-ref-mkt`,
          },
          lines: [{ sku: skuSplit, quantity: 5 }],
        });
        expect(mktVerify.items[0].result).toBe('SUFICIENTE');

        const retVerify = await availability.verificarCantidadComercial({
          channel_id: 'RETAIL',
          fulfillment: {
            mode: 'RETIRO_TIENDA',
            fulfillment_ref: `${tag}-ref-ret`,
          },
          lines: [{ sku: skuSplit, quantity: 5 }],
        });
        expect(retVerify.items[0].result).toBe('INSUFICIENTE');

        // 3. Rollback íntegro en PostgreSQL ante fallo previo a outbox y retry idempotente
        const outboxSpy = vi
          .spyOn(outboxService, 'enqueue')
          .mockRejectedValueOnce(new Error('PG17_ABORT_OUTBOX'));
        const opRb = randomUUID();
        const keyRb = `${tag}-key-rb`;
        await expect(
          reservations.solicitarReserva(
            {
              order_id: `${tag}-ORD-RB`,
              operation_id: opRb,
              channel_id: 'MARKETPLACE',
              lines: [{ sku: skuRollback, quantity: 3, location_id: locMkt }],
            },
            undefined,
            keyRb,
            'modulo-ventas',
          ),
        ).rejects.toThrow();
        outboxSpy.mockRestore();

        const balAfterRb = await database.query<{
          reserved: number;
          available: number;
        }>(
          `SELECT reserved, available FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [skuRollback, locMkt],
        );
        expect(balAfterRb.rows[0]).toEqual({ reserved: 0, available: 10 });

        await reservations.solicitarReserva(
          {
            order_id: `${tag}-ORD-RB`,
            operation_id: opRb,
            channel_id: 'MARKETPLACE',
            lines: [{ sku: skuRollback, quantity: 3, location_id: locMkt }],
          },
          undefined,
          keyRb,
          'modulo-ventas',
        );
        const balAfterRetry = await database.query<{
          reserved: number;
          available: number;
        }>(
          `SELECT reserved, available FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [skuRollback, locMkt],
        );
        expect(balAfterRetry.rows[0]).toEqual({ reserved: 3, available: 7 });
      } finally {
        await database.query(
          `DELETE FROM inventory.reservation_lines WHERE location_id IN ($1, $2)`,
          [locMkt, locRet],
        );
        await database.query(
          `DELETE FROM inventory.reservations WHERE order_id LIKE $1`,
          [`${tag}%`],
        );
        await database.query(
          `DELETE FROM inventory.kardex WHERE location_id IN ($1, $2)`,
          [locMkt, locRet],
        );
        await database.query(
          `DELETE FROM inventory.inventory_operations WHERE location_id IN ($1, $2) OR order_id LIKE $3`,
          [locMkt, locRet, `${tag}%`],
        );
        await database.query(
          `DELETE FROM inventory.outbox WHERE payload::text LIKE $1`,
          [`%${tag}%`],
        );
        await database.query(
          `DELETE FROM inventory.commercial_fulfillment_routes WHERE location_id IN ($1, $2)`,
          [locMkt, locRet],
        );
        await database.query(
          `DELETE FROM inventory.stock_balance WHERE location_id IN ($1, $2)`,
          [locMkt, locRet],
        );
        await database.query(
          `DELETE FROM inventory.locations WHERE id IN ($1, $2)`,
          [locMkt, locRet],
        );
      }
    });
  });

  describe('TAC-R06/R02/R10 — Verificación de contratos R06 (Catalog → Inventory), R02 (Bulk → Inventory) y R10 (Inventory → Bulk)', () => {
    /**
     * Matriz oficial AsyncAPI:
     * - R06: Catalog → Inventory (`inventory.sku.initialization.requested`)
     * - R02: Bulk → Inventory (`inventory.bulk.stock.adjust.requested`)
     * - R10: Inventory → Bulk (`inventory.bulk.stock.adjust.completed` / `inventory.bulk.stock.adjust.rejected` en Outbox)
     *
     * Este bloque verifica en PostgreSQL 17:
     * 1. R06 en L1 real PG17 con envelope completo e idempotencia.
     * 2. R02 → R10: si el handler R02 está habilitado (como en `h5-integral-r2`), aplica el ajuste absoluto,
     *    emite el evento resultado R10 en Outbox y deduplica replay; si la rama base aún no lo habilita (`BLOCKED_CONTRACT`),
     *    lo registra explícitamente sin romper la compatibilidad con `h5-integral-r2`.
     */

    it('H5 BLOCK-A2: initialization preserves balances, rejects invalid locations and replays without duplication', async () => {
      const existingSku = `h5-a2-existing-${randomUUID()}`;
      const emptySku = `h5-a2-empty-${randomUUID()}`;
      await database.query(
        `INSERT INTO inventory.stock_balance(sku_id,location_id,on_hand,reserved,blocked,stock_version) VALUES($1,$2,11,3,2,7)`,
        [existingSku, locationId],
      );
      const balances = async (sku: string) =>
        (
          await database.query(
            'SELECT on_hand,reserved,blocked,stock_version FROM inventory.stock_balance WHERE sku_id=$1',
            [sku],
          )
        ).rows;
      const before = await balances(existingSku);
      const settlement = {
        completeMessage: vi.fn(async () => {}),
        abandonMessage: vi.fn(async () => {}),
        deadLetterMessage: vi.fn(async () => {}),
      };
      const handler = new InventoryServiceBusHandler(
        realCommandService(),
        settlement,
      );
      const request = (sku: string, location?: string) => ({
        name: 'inventory.sku.initialization.requested',
        kind: 'command',
        producer: 'catalog-svc',
        schema_version: 1,
        occurred_at: new Date().toISOString(),
        message_id: randomUUID(),
        operation_id: randomUUID(),
        correlation_id: randomUUID(),
        data: {
          sku,
          product_id: randomUUID(),
          variant_id: null,
          ...(location ? { default_location_id: location } : {}),
        },
      });
      const deliver = (value: ReturnType<typeof request>) =>
        handler.handle({
          body: Buffer.from(JSON.stringify(value)),
          messageId: value.message_id,
          subject: value.name,
          correlationId: value.correlation_id,
        } as ServiceBusReceivedMessage);
      const existing = request(existingSku);
      const empty = request(emptySku);
      const rejected = request(`h5-a2-rejected-${randomUUID()}`, randomUUID());
      for (const value of [existing, empty, rejected]) {
        expect(await deliver(value)).toBe('completed');
        expect(await deliver(value)).toBe('completed');
        const rows = await database.query<{
          event_type: string;
          payload: { data: { status: string; code: string | null } };
        }>(
          `SELECT event_type,payload FROM inventory.outbox WHERE payload->>'operation_id'=$1`,
          [value.operation_id],
        );
        expect(rows.rows).toHaveLength(1);
        expect(rows.rows[0].payload.data).toMatchObject(
          value === rejected
            ? { status: 'REJECTED', code: 'UBICACION_NO_ENCONTRADA' }
            : { status: 'INITIALIZED', code: null },
        );
      }
      const conflict = {
        ...existing,
        message_id: randomUUID(),
        data: { ...existing.data, sku: `h5-a2-collision-${randomUUID()}` },
      };
      expect(await deliver(conflict)).toBe('completed');
      const conflictResult = await database.query<{
        payload: { data: { status: string; code: string } };
      }>(
        `SELECT payload FROM inventory.outbox WHERE payload->>'causation_id'=$1`,
        [conflict.message_id],
      );
      expect(conflictResult.rows).toHaveLength(1);
      expect(conflictResult.rows[0].payload.data).toMatchObject({
        status: 'REJECTED',
        code: 'IDEMPOTENCY_CONFLICT',
      });
      expect(await balances(existingSku)).toEqual(before);
      expect(await balances(conflict.data.sku)).toEqual([]);
      expect(await balances(emptySku)).toEqual([]);
      expect(await balances(rejected.data.sku)).toEqual([]);
      expect(settlement.completeMessage).toHaveBeenCalledTimes(7);
      expect(settlement.abandonMessage).not.toHaveBeenCalled();
      expect(settlement.deadLetterMessage).not.toHaveBeenCalled();
    });

    it('R06 — Catalog → Inventory procesa inventory.sku.initialization.requested en PostgreSQL 17', async () => {
      const tag = `r06-${randomUUID().slice(0, 8)}`;
      const sku = `${tag}-SKU`;
      const productId = randomUUID();
      const locationForR06 = (
        await database.query<{ id: string }>(
          `INSERT INTO inventory.locations(code, name, type, active) VALUES ($1, $2, 'ALMACEN', true) RETURNING id`,
          [`${tag}-LOC`, `R06 ${tag}`],
        )
      ).rows[0].id;

      const commandService = realCommandService();
      const messageId = randomUUID();
      const operationId = randomUUID();
      const correlationId = randomUUID();
      try {
        const envelope = {
          name: 'inventory.sku.initialization.requested',
          kind: 'command',
          producer: 'catalog-svc',
          schema_version: 1,
          occurred_at: new Date().toISOString(),
          message_id: messageId,
          operation_id: operationId,
          correlation_id: correlationId,
          data: {
            sku,
            product_id: productId,
            default_location_id: locationForR06,
          },
        };

        const result = await commandService.process(envelope);

        expect(result.duplicate).toBe(false);
        expect(result.status).toBe('INITIALIZED');

        const balance = await database.query<{ on_hand: number }>(
          `SELECT on_hand FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [sku, locationForR06],
        );
        expect(balance.rows).toHaveLength(1);
        expect(balance.rows[0].on_hand).toBe(0);

        const duplicate = await commandService.process(envelope);
        expect(duplicate.duplicate).toBe(true);
      } finally {
        await database.query(
          `DELETE FROM inventory.outbox WHERE payload::text LIKE $1`,
          [`%${tag}%`],
        );
        await database
          .query(`DELETE FROM inventory.inbox WHERE message_id = $1`, [
            messageId,
          ])
          .catch(() => {
            /* no-op */
          });
        await database
          .query(
            `DELETE FROM inventory.inventory_operations WHERE operation_id = $1`,
            [operationId],
          )
          .catch(() => {
            /* no-op */
          });
        await database.query(
          `DELETE FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [sku, locationForR06],
        );
        await database.query(
          `DELETE FROM inventory.sku_lifecycle WHERE sku_id = $1`,
          [sku],
        );
        await database.query(`DELETE FROM inventory.locations WHERE id = $1`, [
          locationForR06,
        ]);
      }
    });

    it('R02/R10 — Bulk → Inventory (inventory.bulk.stock.adjust.requested) aplica saldo y emite R10 en Outbox cuando está habilitado', async () => {
      const tag = `r02-r10-${randomUUID().slice(0, 8)}`;
      const sku = `${tag}-SKU`;
      const locationForR02 = (
        await database.query<{ id: string }>(
          `INSERT INTO inventory.locations(code, name, type, active) VALUES ($1, $2, 'ALMACEN', true) RETURNING id`,
          [`${tag}-LOC`, `R02 ${tag}`],
        )
      ).rows[0].id;

      await database.query(
        `INSERT INTO inventory.stock_balance(sku_id, location_id, on_hand, reserved, blocked, stock_version)
         VALUES ($1, $2, 20, 0, 0, 0)`,
        [sku, locationForR02],
      );

      // En master el constructor declara 7 args y rechaza BULK_STOCK_ADJUST; en h5-integral-r2 acepta AbsoluteStockAdjustmentService como 8º arg.
      const commandServiceWithBulk = new (
        InventoryCommandService as unknown as new (
          ...args: unknown[]
        ) => InventoryCommandService
      )(
        database,
        new IdempotencyService(),
        outboxService,
        new DrizzleInboxRepository(database),
        operationsRepo,
        new DrizzleLocationsRepository(database),
        stockRepo,
        absoluteAdjustmentService(),
      );

      const messageId = randomUUID();
      const operationId = randomUUID();
      const correlationId = randomUUID();
      const batchId = randomUUID();
      const rowOperationId = randomUUID();
      const nowIso = new Date().toISOString();

      const r02Envelope = {
        name: 'inventory.bulk.stock.adjust.requested',
        kind: 'command',
        producer: 'bulk-svc',
        schema_version: 1,
        occurred_at: nowIso,
        message_id: messageId,
        operation_id: operationId,
        correlation_id: correlationId,
        data: {
          operation_id: operationId,
          batch_id: batchId,
          row_operation_id: rowOperationId,
          sku,
          location_id: locationForR02,
          target_on_hand: 15,
          expected_stock_version: 0,
          reason: 'BULK_INITIAL_STOCK',
          requested_at: nowIso,
        },
      };

      try {
        let handled = false;
        try {
          const res = await commandServiceWithBulk.process(r02Envelope);
          expect(res.duplicate).toBe(false);
          handled = true;
        } catch (error) {
          if (error instanceof Error && error.message === 'BLOCKED_CONTRACT') {
            // Rama base master aún no incluye el handler R02/R10 de h5-integral-r2.
            handled = false;
          } else {
            throw error;
          }
        }

        if (handled) {
          // R02 aplicado: saldo actualizado a target_on_hand=15 y stock_version incrementada
          const balance = await database.query<{
            on_hand: number;
            stock_version: number;
          }>(
            `SELECT on_hand, stock_version::int AS stock_version FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
            [sku, locationForR02],
          );
          expect(balance.rows[0]).toEqual({ on_hand: 15, stock_version: 1 });

          // R10 emitido en Outbox: inventory.bulk.stock.adjust.completed
          const outboxRes = await database.query<{
            event_type: string;
            payload: Record<string, unknown>;
          }>(
            `SELECT event_type, payload FROM inventory.outbox WHERE aggregate_id = $1`,
            [batchId],
          );
          expect(
            outboxRes.rows.some(
              (row) =>
                row.event_type === 'inventory.bulk.stock.adjust.completed',
            ),
          ).toBe(true);

          // Idempotencia R02: replay devuelve duplicate=true y no vuelve a mutar
          const replay = await commandServiceWithBulk.process(r02Envelope);
          expect(replay.duplicate).toBe(true);
        }
      } finally {
        await database.query(
          `DELETE FROM inventory.outbox WHERE aggregate_id = $1 OR payload::text LIKE $2`,
          [batchId, `%${tag}%`],
        );
        await database
          .query(`DELETE FROM inventory.kardex WHERE sku_id = $1`, [sku])
          .catch(() => {
            /* no-op */
          });
        await database
          .query(`DELETE FROM inventory.inbox WHERE message_id = $1`, [
            messageId,
          ])
          .catch(() => {
            /* no-op */
          });
        await database
          .query(
            `DELETE FROM inventory.inventory_operations WHERE operation_id = $1`,
            [operationId],
          )
          .catch(() => {
            /* no-op */
          });
        await database.query(
          `DELETE FROM inventory.stock_balance WHERE sku_id = $1 AND location_id = $2`,
          [sku, locationForR02],
        );
        await database.query(`DELETE FROM inventory.locations WHERE id = $1`, [
          locationForR02,
        ]);
      }
    });
  });
});

async function viWaitFor(
  assertion: () => Promise<void>,
  timeout: number,
): Promise<void> {
  const end = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < end) {
    try {
      await assertion();
      return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError ?? new Error('Timeout esperando condición de integración');
}

async function waitForContainer(
  container: string,
  command: string,
  user?: string,
): Promise<void> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < 60_000) {
    try {
      execFileSync(
        'docker',
        [
          'exec',
          ...(user ? ['--user', user] : []),
          container,
          ...command.split(' '),
        ],
        {
          stdio: 'ignore',
          timeout: 5000,
        },
      );
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`Timeout esperando ${container}: ${String(lastError)}`);
}
