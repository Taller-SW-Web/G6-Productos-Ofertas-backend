# Equivalencia de Migraciones H6 — Supabase Compartido vs Repositorio Backend

**Estado:** Solo lectura confirmada en Supabase (`slzglmtiyrzygpkiuthf`).  
**Regla operativa:** **NO volver a ejecutar DDL ni revertir migraciones aplicadas en la base compartida.**

## 1. Contexto de la renumeración (`0010` → `0012`)

Las cuatro DDL de hardening H6 (`PR #343`) fueron aplicadas en Supabase compartido el `2026-12-01` antes de resolver la colisión nominal en `apps/bulk-svc/migrations/`:

- `PR #323` introdujo `0010_import_admission_invariant.sql` y `0011_export_admission_correlation.sql`.
- `PR #343` movió su archivo local de `0010_bulk_search_path_and_fk_index.sql` (y su rollback) a `0012_bulk_search_path_and_fk_index.sql` sin alterar ninguna sentencia DDL ni objeto de base de datos.

Por ello, el registro histórico de Supabase conserva la versión aplicada `20261201160145` (`g6_h6_bulk_search_path_and_fk_index`), que es **semántica y estructuralmente equivalente** al archivo `apps/bulk-svc/migrations/0012_bulk_search_path_and_fk_index.sql` del repositorio.

## 2. Matriz de equivalencia exacta (`supabase_migrations.schema_migrations` ↔ Repositorio)

| Versión aplicada en Supabase | Nombre registrado en Supabase | Archivo equivalente en repositorio (HEAD `#343`) | Esquema y objetos verificados |
|---|---|---|---|
| `20261201160122` | `g6_h6_taxonomy_function_search_path` | `apps/taxonomy-svc/migrations/0007_taxonomy_function_search_path.sql` | `taxonomy`: `search_path = pg_catalog, taxonomy` en **8 funciones** (`fn_bump_product_type_schema_version`, `fn_enforce_category_parent_rules`, `fn_enforce_characteristic_value_rules`, `fn_enforce_product_type_attribute_limit`, `fn_prevent_characteristic_type_change`, `fn_prevent_slug_history_mutation`, `fn_set_updated_at`, `fn_track_slug_history`) |
| `20261201160133` | `g6_h6_inventory_search_path_and_fk_index` | `apps/inventory-svc/migrations/20261201_0001_inventory_search_path_and_fk_index.sql` | `inventory`: `search_path = pg_catalog, inventory` en **3 funciones** (`fn_no_double_terminal`, `fn_touch_updated_at`, `fn_traslado_terminal`) + índice `ix_stock_threshold_override_location_id` en `(location_id)` |
| `20261201160145` | `g6_h6_bulk_search_path_and_fk_index` | `apps/bulk-svc/migrations/0012_bulk_search_path_and_fk_index.sql` *(renumerada desde `0010` tras `#323`)* | `bulk`: `search_path = pg_catalog, bulk` en **4 funciones** (`fn_protect_file_manifest_usage`, `fn_set_updated_at`, `fn_validate_batch_job_files`, `fn_validate_export_job_file`) + índice `ix_domain_attempts_command_attempt_id` en `(command_attempt_id)` |
| `20261201160154` | `g6_h6_catalog_bulk_retry_fk_indexes` | `apps/catalog-svc/migrations-candidate/h5/0004_bulk_retry_fk_indexes.sql` | `catalog.bulk_retry_attempt_receipts`: índices `ix_catalog_bulk_retry_attempt_original` `(original_attempt_id, row_operation_id)` e `ix_catalog_bulk_retry_attempt_previous` `(previous_attempt_id, row_operation_id)` |

## 3. Verificación limpia en PostgreSQL 17 descartable

En entornos nuevos o CI (`tests/h6/h6-migrations-audit.postgres.e2e-spec.ts`), las migraciones de `bulk` se ejecutan en orden estricto `0001..0009` → `0010` (`#323`) → `0011` (`#323`) → `0012` (`#343`), con roles `po_*_owner`, pruebas positivas/negativas de triggers y constraints, rollback controlado de las cuatro DDL H6 y reaplicación limpia.
