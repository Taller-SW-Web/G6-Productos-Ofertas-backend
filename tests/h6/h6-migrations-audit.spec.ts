import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface MigrationSpec {
  readonly service: string;
  readonly owner: string;
  readonly schema: string;
  readonly forwardPath: string;
  readonly rollbackPath: string;
  readonly functions: readonly string[];
  readonly indexes: readonly string[];
}

const MIGRATIONS: readonly MigrationSpec[] = [
  {
    service: 'taxonomy-svc',
    owner: 'po_taxonomy_owner',
    schema: 'taxonomy',
    forwardPath:
      'apps/taxonomy-svc/migrations/0007_taxonomy_function_search_path.sql',
    rollbackPath:
      'apps/taxonomy-svc/migrations/rollback/0007_taxonomy_function_search_path.sql',
    functions: [
      'taxonomy.fn_bump_product_type_schema_version()',
      'taxonomy.fn_enforce_category_parent_rules()',
      'taxonomy.fn_enforce_characteristic_value_rules()',
      'taxonomy.fn_enforce_product_type_attribute_limit()',
      'taxonomy.fn_prevent_characteristic_type_change()',
      'taxonomy.fn_prevent_slug_history_mutation()',
      'taxonomy.fn_set_updated_at()',
      'taxonomy.fn_track_slug_history()',
    ],
    indexes: [],
  },
  {
    service: 'inventory-svc',
    owner: 'po_inventory_owner',
    schema: 'inventory',
    forwardPath:
      'apps/inventory-svc/migrations/20261201_0001_inventory_search_path_and_fk_index.sql',
    rollbackPath:
      'apps/inventory-svc/migrations/rollback/20261201_0001_inventory_search_path_and_fk_index.sql',
    functions: [
      'inventory.fn_no_double_terminal()',
      'inventory.fn_touch_updated_at()',
      'inventory.fn_traslado_terminal()',
    ],
    indexes: ['ix_stock_threshold_override_location_id'],
  },
  {
    service: 'bulk-svc',
    owner: 'po_bulk_owner',
    schema: 'bulk',
    forwardPath:
      'apps/bulk-svc/migrations/0012_bulk_search_path_and_fk_index.sql',
    rollbackPath:
      'apps/bulk-svc/migrations/rollback/0012_bulk_search_path_and_fk_index.sql',
    functions: [
      'bulk.fn_protect_file_manifest_usage()',
      'bulk.fn_set_updated_at()',
      'bulk.fn_validate_batch_job_files()',
      'bulk.fn_validate_export_job_file()',
    ],
    indexes: ['ix_domain_attempts_command_attempt_id'],
  },
  {
    service: 'catalog-svc',
    owner: 'po_catalog_owner',
    schema: 'catalog',
    forwardPath:
      'apps/catalog-svc/migrations-candidate/h5/0004_bulk_retry_fk_indexes.sql',
    rollbackPath:
      'apps/catalog-svc/migrations-candidate/h5/rollback/0004_bulk_retry_fk_indexes.sql',
    functions: [],
    indexes: [
      'ix_catalog_bulk_retry_attempt_original',
      'ix_catalog_bulk_retry_attempt_previous',
    ],
  },
];

describe('Migraciones H6 de search_path e índices de llaves foráneas', () => {
  it.each(MIGRATIONS)(
    '$service valida guarda de propietario, funciones, índices y rollback',
    ({ owner, schema, forwardPath, rollbackPath, functions, indexes }) => {
      const forwardFile = resolve(forwardPath);
      const rollbackFile = resolve(rollbackPath);
      expect(existsSync(forwardFile)).toBe(true);
      expect(existsSync(rollbackFile)).toBe(true);

      const forwardSql = readFileSync(forwardFile, 'utf8');
      const rollbackSql = readFileSync(rollbackFile, 'utf8');

      expect(forwardSql).toContain(`current_user <> '${owner}'`);
      expect(rollbackSql).toContain(`current_user <> '${owner}'`);

      for (const fn of functions) {
        expect(forwardSql).toContain(
          `ALTER FUNCTION ${fn} SET search_path = pg_catalog, ${schema};`,
        );
        expect(rollbackSql).toContain(
          `ALTER FUNCTION ${fn} RESET search_path;`,
        );
      }

      for (const idx of indexes) {
        expect(forwardSql).toContain(`CREATE INDEX IF NOT EXISTS ${idx}`);
        expect(rollbackSql).toContain(`DROP INDEX IF EXISTS ${schema}.${idx};`);
      }
    },
  );

  it('ubica la migración de catalog-svc después de 0003_bulk_retry_receipts.sql', () => {
    const migration = MIGRATIONS.find((item) => item.service === 'catalog-svc');
    expect(migration?.forwardPath).toMatch(
      /^apps\/catalog-svc\/migrations-candidate\/h5\/0004_/,
    );
    const sql = readFileSync(resolve(migration!.forwardPath), 'utf8');
    expect(sql).toContain("to_regclass('catalog.bulk_retry_attempt_receipts')");
  });
});
