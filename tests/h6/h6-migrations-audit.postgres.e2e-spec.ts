import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const container = `h6-migrations-audit-${randomUUID().slice(0, 8)}`;
const postgresPassword = 'disposable-only';

const docker = (args: string[], input?: string, timeout = 60_000) => {
  const result = spawnSync('docker', args, {
    input,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const details = result.error?.message ?? result.stderr ?? 'unknown error';
    throw new Error(
      `Disposable PostgreSQL command failed: ${details
        .replaceAll(postgresPassword, '[redacted]')
        .replace(/PGPASSWORD=\S+/g, 'PGPASSWORD=[redacted]')
        .slice(-1500)}`,
    );
  }
  return result.stdout.trim();
};

const psql = (sql: string, timeout = 60_000) =>
  docker(
    [
      'exec',
      '-i',
      '--env',
      `PGPASSWORD=${postgresPassword}`,
      container,
      'psql',
      '-h',
      '127.0.0.1',
      '-p',
      '5432',
      '-U',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-At',
    ],
    sql,
    timeout,
  );

const removeContainer = () => {
  const inspection = spawnSync(
    'docker',
    [
      'container',
      'ls',
      '--all',
      '--filter',
      `name=^/${container}$`,
      '--format',
      '{{.Names}}',
    ],
    { encoding: 'utf8', timeout: 5_000, windowsHide: true },
  );
  if (inspection.status === 0 && inspection.stdout.trim()) {
    docker(['rm', '--force', container], undefined, 10_000);
  }
};

const sanitizedContainerLogs = () => {
  const result = spawnSync('docker', ['logs', container], {
    encoding: 'utf8',
    timeout: 5_000,
    windowsHide: true,
  });
  return `${result.stdout ?? ''}${result.stderr ?? ''}`
    .replaceAll(postgresPassword, '[redacted]')
    .slice(-4_000);
};

const TARGET_FUNCTIONS = [
  'taxonomy.fn_bump_product_type_schema_version()',
  'taxonomy.fn_enforce_category_parent_rules()',
  'taxonomy.fn_enforce_characteristic_value_rules()',
  'taxonomy.fn_enforce_product_type_attribute_limit()',
  'taxonomy.fn_prevent_characteristic_type_change()',
  'taxonomy.fn_prevent_slug_history_mutation()',
  'taxonomy.fn_set_updated_at()',
  'taxonomy.fn_track_slug_history()',
  'inventory.fn_no_double_terminal()',
  'inventory.fn_touch_updated_at()',
  'inventory.fn_traslado_terminal()',
  'bulk.fn_protect_file_manifest_usage()',
  'bulk.fn_set_updated_at()',
  'bulk.fn_validate_batch_job_files()',
  'bulk.fn_validate_export_job_file()',
] as const;

const TARGET_SQL_ARRAY = `ARRAY[${TARGET_FUNCTIONS.map((fn) => `'${fn}'::regprocedure`).join(',')}]`;

interface FunctionSnapshot {
  signature: string;
  schema: string;
  owner: string;
  acl: string[] | null;
  source: string;
  triggers: number;
  config: string[] | null;
}

const snapshotFunctions = (): FunctionSnapshot[] =>
  JSON.parse(
    psql(`SELECT jsonb_agg(jsonb_build_object(
      'signature', p.oid::regprocedure::text,
      'schema', n.nspname,
      'owner', pg_get_userbyid(p.proowner),
      'acl', p.proacl,
      'source', p.prosrc,
      'triggers', (SELECT count(*) FROM pg_trigger t WHERE t.tgfoid = p.oid AND NOT t.tgisinternal),
      'config', p.proconfig
    ) ORDER BY p.oid)::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.oid = ANY(${TARGET_SQL_ARRAY});`),
  );

const EXPECTED_INDEXES = [
  {
    schema: 'inventory',
    table: 'stock_threshold_override',
    index: 'ix_stock_threshold_override_location_id',
    cols: 'location_id',
  },
  {
    schema: 'bulk',
    table: 'domain_attempts',
    index: 'ix_domain_attempts_command_attempt_id',
    cols: 'command_attempt_id',
  },
  {
    schema: 'catalog',
    table: 'bulk_retry_attempt_receipts',
    index: 'ix_catalog_bulk_retry_attempt_original',
    cols: 'original_attempt_id, row_operation_id',
  },
  {
    schema: 'catalog',
    table: 'bulk_retry_attempt_receipts',
    index: 'ix_catalog_bulk_retry_attempt_previous',
    cols: 'previous_attempt_id, row_operation_id',
  },
] as const;

const snapshotIndexes = (): Array<{
  schemaname: string;
  tablename: string;
  indexname: string;
  indexdef: string;
}> =>
  JSON.parse(
    psql(`SELECT coalesce(jsonb_agg(jsonb_build_object(
      'schemaname', schemaname,
      'tablename', tablename,
      'indexname', indexname,
      'indexdef', indexdef
    ) ORDER BY indexname), '[]'::jsonb)::text
    FROM pg_indexes
    WHERE indexname IN (${EXPECTED_INDEXES.map((i) => `'${i.index}'`).join(',')});`),
  );

const runAsOwner = (
  owner: string,
  filePath: string,
  forceTransaction = false,
) => {
  const sql = readFileSync(resolve(filePath), 'utf8');
  const hasOwnTx = !forceTransaction && /^\s*BEGIN\s*;/im.test(sql);
  psql(
    hasOwnTx
      ? `SET ROLE ${owner};\n${sql}\nRESET ROLE;`
      : `BEGIN;\nSET LOCAL ROLE ${owner};\n${sql}\nCOMMIT;`,
  );
};

describe('H6: ejecución real de migraciones y rollbacks en PostgreSQL 17 descartable', () => {
  beforeAll(() => {
    try {
      docker(
        [
          'run',
          '--detach',
          '--name',
          container,
          '--env',
          `POSTGRES_PASSWORD=${postgresPassword}`,
          'postgres:17-alpine',
        ],
        undefined,
        30_000,
      );
      const deadline = Date.now() + 60_000;
      let ready = false;
      while (Date.now() < deadline) {
        const probeTimeout = Math.min(
          3_000,
          Math.max(500, deadline - Date.now()),
        );
        const pgReady = spawnSync(
          'docker',
          [
            'exec',
            container,
            'pg_isready',
            '-h',
            '127.0.0.1',
            '-p',
            '5432',
            '-U',
            'postgres',
            '-t',
            '2',
          ],
          { windowsHide: true, stdio: 'ignore', timeout: probeTimeout },
        );
        const selectOne = spawnSync(
          'docker',
          [
            'exec',
            '--env',
            `PGPASSWORD=${postgresPassword}`,
            container,
            'psql',
            '-h',
            '127.0.0.1',
            '-p',
            '5432',
            '-U',
            'postgres',
            '-v',
            'ON_ERROR_STOP=1',
            '-At',
            '-c',
            'SELECT 1',
          ],
          { encoding: 'utf8', windowsHide: true, timeout: probeTimeout },
        );
        if (
          pgReady.status === 0 &&
          selectOne.status === 0 &&
          selectOne.stdout.trim() === '1'
        ) {
          ready = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
      if (!ready) throw new Error('PostgreSQL 17 readiness deadline exceeded.');

      psql(`
        CREATE ROLE po_taxonomy_owner NOLOGIN;
        CREATE ROLE taxonomy_app LOGIN PASSWORD 'runtime-only';
        CREATE SCHEMA taxonomy AUTHORIZATION po_taxonomy_owner;

        CREATE ROLE po_inventory_owner NOLOGIN;
        CREATE ROLE inventory_app LOGIN PASSWORD 'runtime-only';
        CREATE SCHEMA inventory AUTHORIZATION po_inventory_owner;

        CREATE ROLE po_bulk_owner NOLOGIN;
        CREATE ROLE bulk_app LOGIN PASSWORD 'runtime-only';
        CREATE SCHEMA bulk AUTHORIZATION po_bulk_owner;

        CREATE ROLE po_catalog_owner NOLOGIN;
        CREATE ROLE catalog_app LOGIN PASSWORD 'runtime-only';
        CREATE SCHEMA catalog AUTHORIZATION po_catalog_owner;

        GRANT CREATE ON DATABASE postgres TO po_taxonomy_owner, po_inventory_owner, po_bulk_owner, po_catalog_owner;
      `);

      // 1. Taxonomy base + 0002..0006
      for (const file of [
        'apps/api-gateway/test/fixtures/phase1-taxonomy-0001.sql',
        'apps/taxonomy-svc/migrations/0002_deactivation_source_version.sql',
        'apps/taxonomy-svc/migrations/0003_deactivation_timeout_setting.sql',
        'apps/taxonomy-svc/migrations/0004_product_type_pending_version.sql',
        'apps/taxonomy-svc/migrations/0005_configurable_list_values.sql',
        'apps/taxonomy-svc/migrations/0006_service_bus_outbox_delivery.sql',
      ]) {
        runAsOwner('po_taxonomy_owner', file);
      }

      // 2. Inventory base + candidate H5
      for (const file of [
        'apps/catalog-svc/test/fixtures/inventory-initial.sql',
        'apps/catalog-svc/test/fixtures/inventory-operations.sql',
        'apps/inventory-svc/migrations/20261104_0001_lifecycle_offline_reconciliation.sql',
        'apps/inventory-svc/migrations-candidate/h5/0001_outbox_delivery.sql',
      ]) {
        runAsOwner('po_inventory_owner', file);
      }

      // 3. Bulk base + 0002..0009 (+ 0010/0011 de #323 cuando están presentes en árbol integrado)
      for (const file of [
        'apps/bulk-svc/test/fixtures/0001_create_bulk_persistence.sql',
        'apps/bulk-svc/migrations/0002_export_source_snapshot.sql',
        'apps/bulk-svc/migrations/0003_export_claim_lease.sql',
        'apps/bulk-svc/migrations/0004_catalog_claim_check_content.sql',
        'apps/bulk-svc/migrations/0005_actor_ownership.sql',
        'apps/bulk-svc/migrations/0006_owner_correlation_identity.sql',
        'apps/bulk-svc/migrations/0007_bulk_retry_v1.sql',
        'apps/bulk-svc/migrations/0008_h5_outbox_delivery.sql',
        'apps/bulk-svc/migrations/0009_h5_outbox_delivery_all_destinations.sql',
        'apps/bulk-svc/migrations/0010_import_admission_invariant.sql',
        'apps/bulk-svc/migrations/0011_export_admission_correlation.sql',
      ]) {
        if (existsSync(resolve(file))) {
          runAsOwner('po_bulk_owner', file);
        }
      }

      // 4. Catalog base + 0002..0005 + candidate/h5 0001..0003
      for (const file of [
        'apps/catalog-svc/test/fixtures/0001_create_catalog.sql',
        'apps/catalog-svc/migrations/0002_create_sku_barcodes.sql',
        'apps/catalog-svc/migrations/0003_product_publication_history.sql',
        'apps/catalog-svc/migrations/0004_historical_preparation_requests.sql',
        'apps/catalog-svc/migrations/0005_catalog_function_search_path.sql',
        'apps/catalog-svc/migrations-candidate/h5/0001_outbox_delivery.sql',
        'apps/catalog-svc/migrations-candidate/h5/0002_taxonomy_reply_transport.sql',
        'apps/catalog-svc/migrations-candidate/h5/0003_bulk_retry_receipts.sql',
      ]) {
        runAsOwner('po_catalog_owner', file);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const logs = sanitizedContainerLogs();
      removeContainer();
      throw new Error(
        `Disposable PostgreSQL H6 setup failed: ${message}\nSanitized logs:\n${logs || '[none]'}`,
      );
    }
  }, 120_000);

  afterAll(() => {
    removeContainer();
  }, 30_000);

  it('aplica las 4 migraciones, fija 15 funciones y 4 índices FK, valida triggers/constraints, revierte y reaplica limpiamente', () => {
    const beforeFunctions = snapshotFunctions();
    expect(beforeFunctions).toHaveLength(15);
    expect(beforeFunctions.every((fn) => fn.config === null)).toBe(true);
    expect(snapshotIndexes()).toEqual([]);

    const forwardSteps = [
      {
        owner: 'po_taxonomy_owner',
        up: 'apps/taxonomy-svc/migrations/0007_taxonomy_function_search_path.sql',
        down: 'apps/taxonomy-svc/migrations/rollback/0007_taxonomy_function_search_path.sql',
      },
      {
        owner: 'po_inventory_owner',
        up: 'apps/inventory-svc/migrations/20261201_0001_inventory_search_path_and_fk_index.sql',
        down: 'apps/inventory-svc/migrations/rollback/20261201_0001_inventory_search_path_and_fk_index.sql',
      },
      {
        owner: 'po_bulk_owner',
        up: 'apps/bulk-svc/migrations/0012_bulk_search_path_and_fk_index.sql',
        down: 'apps/bulk-svc/migrations/rollback/0012_bulk_search_path_and_fk_index.sql',
      },
      {
        owner: 'po_catalog_owner',
        up: 'apps/catalog-svc/migrations-candidate/h5/0004_bulk_retry_fk_indexes.sql',
        down: 'apps/catalog-svc/migrations-candidate/h5/rollback/0004_bulk_retry_fk_indexes.sql',
      },
    ] as const;

    for (const step of forwardSteps) runAsOwner(step.owner, step.up, true);

    const upgradedFunctions = snapshotFunctions();
    expect(upgradedFunctions.map(({ config: _c, ...rest }) => rest)).toEqual(
      beforeFunctions.map(({ config: _c, ...rest }) => rest),
    );
    for (const fn of upgradedFunctions) {
      expect(fn.config).toContain(`search_path=pg_catalog, ${fn.schema}`);
    }

    const createdIndexes = snapshotIndexes();
    expect(createdIndexes).toHaveLength(4);
    for (const expected of EXPECTED_INDEXES) {
      const found = createdIndexes.find(
        (row) => row.indexname === expected.index,
      );
      expect(found).toBeDefined();
      expect(found?.schemaname).toBe(expected.schema);
      expect(found?.tablename).toBe(expected.table);
      expect(found?.indexdef).toContain(`(${expected.cols})`);
    }

    // Ejercicio real de triggers, restricciones y FKs bajo search_path fijado
    const taxonomyUpdated = psql(`SET ROLE po_taxonomy_owner;
      INSERT INTO taxonomy.categories (id, nombre, orden, estado, nivel)
      VALUES ('10000000-0000-4000-8000-000000000001', 'Calzado', 1, 'ACTIVO', 1);
      UPDATE taxonomy.categories SET nombre = 'Calzado H6'
      WHERE id = '10000000-0000-4000-8000-000000000001';
      SELECT nombre FROM taxonomy.categories WHERE id = '10000000-0000-4000-8000-000000000001';`);
    expect(taxonomyUpdated).toContain('Calzado H6');

    psql(`SET ROLE po_taxonomy_owner; DO $neg$ BEGIN
      BEGIN
        INSERT INTO taxonomy.categories (id, nombre, orden, estado, nivel)
        VALUES ('10000000-0000-4000-8000-000000000002', 'Invalida', 2, 'ACTIVO', 2);
        RAISE EXCEPTION 'expected fn_enforce_category_parent_rules to reject level 2 without parent';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM NOT LIKE '%nivel 1%' THEN RAISE; END IF;
      END;
    END $neg$;`);

    psql(`SET ROLE po_inventory_owner;
      INSERT INTO inventory.locations (id, code, name, type)
      VALUES ('20000000-0000-4000-8000-000000000001', 'ALM-H6', 'Almacen H6', 'ALMACEN');
      INSERT INTO inventory.stock_threshold_override (sku_id, location_id, umbral_efectivo)
      VALUES ('SKU-H6-1', NULL, 5);
      INSERT INTO inventory.reservations (reservation_id, status, expires_at, idempotency_key)
      VALUES ('20000000-0000-4000-8000-000000000010', 'ACTIVA', now() + interval '1 hour', 'idem-h6-1');
      UPDATE inventory.reservations SET status = 'CONSUMIDA'
      WHERE reservation_id = '20000000-0000-4000-8000-000000000010';
      DO $neg$ BEGIN
        BEGIN
          UPDATE inventory.reservations SET status = 'ACTIVA'
          WHERE reservation_id = '20000000-0000-4000-8000-000000000010';
          RAISE EXCEPTION 'expected fn_no_double_terminal to block terminal transition';
        EXCEPTION WHEN raise_exception THEN
          IF SQLERRM NOT LIKE '%estado terminal%' THEN RAISE; END IF;
        END;
      END $neg$;`);

    psql(`SET ROLE po_bulk_owner;
      BEGIN;
      INSERT INTO bulk.file_manifests (id, role, format, content_ref)
      VALUES ('30000000-0000-4000-8000-000000000001', 'ENTRADA_IMPORTACION', 'CSV', 'h6://in.csv');
      INSERT INTO bulk.inbox (message_id, handler, event_name, correlation_id, payload, result)
      VALUES (
        '30000000-0000-4000-8000-000000000003',
        'bulk.import.admission',
        'bulk.import.requested',
        '30000000-0000-4000-8000-000000000004',
        '{"rows":[{"rowId":"30000000-0000-4000-8000-000000000005"}]}'::jsonb,
        'ADMITTED'
      );
      INSERT INTO bulk.batch_jobs (id, batch_id, input_file_id, template_version, correlation_id, total_rows)
      VALUES ('30000000-0000-4000-8000-000000000002', '30000000-0000-4000-8000-000000000003',
              '30000000-0000-4000-8000-000000000001', 1, '30000000-0000-4000-8000-000000000004', 1);
      INSERT INTO bulk.batch_rows (id, batch_job_id, row_id, required_domains)
      VALUES ('30000000-0000-4000-8000-000000000006', '30000000-0000-4000-8000-000000000002',
              '30000000-0000-4000-8000-000000000005', ARRAY['CATALOGO']);
      COMMIT;
      DO $neg$ BEGIN
        BEGIN
          UPDATE bulk.file_manifests SET role = 'REPORTE_IMPORTACION'
          WHERE id = '30000000-0000-4000-8000-000000000001';
          RAISE EXCEPTION 'expected fn_protect_file_manifest_usage to reject role change';
        EXCEPTION WHEN check_violation THEN NULL;
        END;
      END $neg$;`);

    const h64 = 'a'.repeat(64);
    psql(`SET ROLE po_catalog_owner;
      INSERT INTO catalog.bulk_retry_command_receipts
        (command_attempt_id, message_id, batch_id, batch_operation_id, previous_command_message_id, payload_hash)
      VALUES
        ('40000000-0000-4000-8000-000000000001', '40000000-0000-4000-8000-000000000002',
         '40000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000004',
         '40000000-0000-4000-8000-000000000005', '${h64}');
      INSERT INTO catalog.bulk_retry_attempt_receipts
        (attempt_id, command_attempt_id, batch_id, batch_operation_id, row_operation_id, previous_attempt_id, original_attempt_id, receipt_message_id, attempt_number, payload_hash, intent_hash, status, effect_state)
      VALUES
        ('40000000-0000-4000-8000-000000000010', NULL,
         '40000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000004',
         '40000000-0000-4000-8000-000000000020', NULL, NULL,
         '40000000-0000-4000-8000-000000000030', 1, '${h64}', '${h64}', 'REJECTED', 'NONE'),
        ('40000000-0000-4000-8000-000000000011', '40000000-0000-4000-8000-000000000001',
         '40000000-0000-4000-8000-000000000003', '40000000-0000-4000-8000-000000000004',
         '40000000-0000-4000-8000-000000000020',
         '40000000-0000-4000-8000-000000000010',
         '40000000-0000-4000-8000-000000000010',
         '40000000-0000-4000-8000-000000000031', 2, '${h64}', '${h64}', 'COMPLETED', 'APPLIED');`);

    // Rollback completo y verificación exacta de estado restaurado
    for (const step of [...forwardSteps].reverse())
      runAsOwner(step.owner, step.down, true);
    expect(snapshotFunctions()).toEqual(beforeFunctions);
    expect(snapshotIndexes()).toEqual([]);

    // Reaplicación limpia tras rollback
    for (const step of forwardSteps) runAsOwner(step.owner, step.up, true);
    expect(snapshotIndexes()).toHaveLength(4);
    expect(
      snapshotFunctions().every(
        (fn) =>
          Array.isArray(fn.config) &&
          fn.config.includes(`search_path=pg_catalog, ${fn.schema}`),
      ),
    ).toBe(true);
  }, 120_000);

  it('aplica, valida RLS/permisos/constraints, revierte y reaplica las nuevas migraciones H6 de Catalog (0006) y Bulk (0013)', () => {
    const h6NewSteps = [
      {
        owner: 'po_catalog_owner',
        up: 'apps/catalog-svc/migrations/0006_catalog_managed_images.sql',
        down: 'apps/catalog-svc/migrations/rollback/0006_catalog_managed_images.sql',
      },
      {
        owner: 'po_bulk_owner',
        up: 'apps/bulk-svc/migrations/0013_export_scope_filters.sql',
        down: 'apps/bulk-svc/migrations/rollback/0013_export_scope_filters.sql',
      },
    ] as const;

    for (const step of h6NewSteps) {
      runAsOwner(step.owner, step.up, true);
    }

    // 1. Verificar RLS y tabla catalog.catalog_managed_images + permisos mínimos catalog_app (SELECT, INSERT, UPDATE; NO DELETE)
    const tableRls = psql(
      `SELECT c.relrowsecurity::text || '|' || string_agg(p.policyname, ',')
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_policies p ON p.schemaname = n.nspname AND p.tablename = c.relname
       WHERE n.nspname = 'catalog' AND c.relname = 'catalog_managed_images'
       GROUP BY c.relrowsecurity;`,
    );
    expect(tableRls).toBe('true|catalog_managed_images_runtime');

    // Otorgar USAGE de esquema catalog a catalog_app como en runtime y verificar permisos DML
    psql(`GRANT USAGE ON SCHEMA catalog TO catalog_app;`);
    const privs = psql(
      `SELECT string_agg(privilege_type, ',' ORDER BY privilege_type)
       FROM information_schema.role_table_grants
       WHERE grantee = 'catalog_app'
         AND table_schema = 'catalog'
         AND table_name = 'catalog_managed_images';`,
    );
    expect(privs).toBe('INSERT,SELECT,UPDATE');

    const imgId = '60000000-0000-4000-8000-000000000001';
    const h64 = 'b'.repeat(64);
    psql(`SET ROLE catalog_app;
      INSERT INTO catalog.catalog_managed_images
        (id, object_path, public_url, mime_type, size_bytes, sha256, actor_sub, idempotency_key)
      VALUES
        ('${imgId}', 'products/actor1/${imgId}.png', 'https://assets.local.test/catalog/products/actor1/${imgId}.png', 'image/png', 128, '${h64}', 'actor-1', 'idem-pg17-1');
      UPDATE catalog.catalog_managed_images SET status = 'ASOCIADA', associated_at = now() WHERE id = '${imgId}';
      DO $neg$ BEGIN
        BEGIN
          DELETE FROM catalog.catalog_managed_images WHERE id = '${imgId}';
          RAISE EXCEPTION 'expected DELETE on catalog_managed_images to be denied for catalog_app';
        EXCEPTION WHEN insufficient_privilege THEN NULL;
        END;
      END $neg$;`);
    expect(
      psql(
        `SELECT status FROM catalog.catalog_managed_images WHERE id = '${imgId}';`,
      ),
    ).toBe('ASOCIADA');

    // 2. Verificar scope/filters y chk_export_jobs_scope en bulk.export_jobs
    psql(`SET ROLE po_bulk_owner;
      INSERT INTO bulk.export_jobs
        (export_id, format, status, owner_sub, correlation_id, scope, filters)
      VALUES
        ('60000000-0000-4000-8000-000000000010', 'CSV', 'QUEUED', '60000000-0000-4000-8000-000000000009', '60000000-0000-4000-8000-000000000011',
         'RESULTADOS_FILTRADOS', '{"tieneVariantes":false}'::jsonb);
      DO $neg$ BEGIN
        BEGIN
          INSERT INTO bulk.export_jobs
            (export_id, format, status, owner_sub, correlation_id, scope)
          VALUES
            ('60000000-0000-4000-8000-000000000012', 'CSV', 'QUEUED', '60000000-0000-4000-8000-000000000009', '60000000-0000-4000-8000-000000000013',
             'ALCANCE_NO_PERMITIDO');
          RAISE EXCEPTION 'expected chk_export_jobs_scope to reject invalid scope';
        EXCEPTION WHEN check_violation THEN NULL;
        END;
      END $neg$;`);

    // 3. Rollback completo de 0006 y 0013
    for (const step of [...h6NewSteps].reverse()) {
      runAsOwner(step.owner, step.down, true);
    }
    expect(
      psql(
        `SELECT coalesce(to_regclass('catalog.catalog_managed_images')::text, 'NONE');`,
      ),
    ).toBe('NONE');
    expect(
      psql(
        `SELECT count(*)::text FROM information_schema.columns WHERE table_schema = 'bulk' AND table_name = 'export_jobs' AND column_name IN ('scope', 'filters');`,
      ),
    ).toBe('0');

    // 4. Reaplicación limpia tras rollback
    for (const step of h6NewSteps) {
      runAsOwner(step.owner, step.up, true);
    }
    expect(
      psql(`SELECT to_regclass('catalog.catalog_managed_images')::text;`),
    ).toBe('catalog.catalog_managed_images');
    expect(
      psql(
        `SELECT count(*)::text FROM information_schema.columns WHERE table_schema = 'bulk' AND table_name = 'export_jobs' AND column_name IN ('scope', 'filters');`,
      ),
    ).toBe('2');
  }, 120_000);
});
