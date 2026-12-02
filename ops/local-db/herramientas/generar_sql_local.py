#!/usr/bin/env python3
"""Genera SQL PostgreSQL 17 local usando las migraciones versionadas de Docs y Backend.
NO conecta a Supabase. No modifica repositorios. Usa solo fuentes fijadas por commit.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

# Datos: (repo, bounded context, ruta, autotransaccion_original)
# Para una instalacion NUEVA se elige la variante local de Inventory 0001,
# no el 0001 historico perdido del proyecto compartido.
STEPS = [
 ('docs','taxonomy','datos/taxonomy/migrations/0001_create_taxonomy.sql',False),
 ('docs','catalog','datos/catalog-svc/migrations/0001_create_catalog.sql',False),
 ('docs','pricing','datos/pricing/migrations/0001_create_pricing.sql',False),
 ('docs','price_audit','datos/price_audit/migrations/0001_create_price_audit.sql',False),
 ('docs','promotions','datos/promotions/migrations/0001_promotions_persistence.sql',False),
 ('docs','promotions','datos/promotions/migrations/0002_promotions_global_price_projection.sql',False),
 ('docs','promotions','datos/promotions/migrations/0003_promotions_timestamps_and_delete_rules.sql',False),
 ('docs','promotions','datos/promotions/migrations/0004_coupon_idempotency_receipts.sql',False),
 ('docs','combos','datos/combos/migrations/0001_create_combos_persistence.sql',False),
 ('docs','inventory','datos/inventory-svc/migrations/0001_inventory_initial.sql',False),
 ('docs','inventory','datos/inventory-svc/migrations/0002_order_id_operaciones_disponibilidad.sql',False),
 ('docs','bulk','datos/bulk/migrations/0001_create_bulk_persistence.sql',False),
 # H4 / mejoras de esquema posteriores del backend
 ('backend','catalog','apps/catalog-svc/migrations/0002_create_sku_barcodes.sql',False),
 ('backend','catalog','apps/catalog-svc/migrations/0003_product_publication_history.sql',False),
 ('backend','catalog','apps/catalog-svc/migrations/0004_historical_preparation_requests.sql',False),
 ('backend','catalog','apps/catalog-svc/migrations/0005_catalog_function_search_path.sql',False),
 ('backend','taxonomy','apps/taxonomy-svc/migrations/0002_deactivation_source_version.sql',False),
 ('backend','taxonomy','apps/taxonomy-svc/migrations/0003_deactivation_timeout_setting.sql',False),
 ('backend','taxonomy','apps/taxonomy-svc/migrations/0004_product_type_pending_version.sql',False),
 ('backend','taxonomy','apps/taxonomy-svc/migrations/0005_configurable_list_values.sql',False),
 ('backend','pricing','apps/pricing-svc/migrations/0002_schedule_effective_events.sql',False),
 ('backend','pricing','apps/pricing-svc/migrations/0003_initialization_operation_index.sql',False),
 ('backend','pricing','apps/pricing-svc/migrations/0004_price_import_idempotency.sql',True),
 ('backend','price_audit','apps/price-audit-svc/migrations/0002_typed_price_change.sql',False),
 ('backend','combos','apps/combos-svc/migrations/0002_create_combo_creation_receipts.sql',False),
 ('backend','inventory','apps/inventory-svc/migrations/20261104_0001_lifecycle_offline_reconciliation.sql',True),
 ('backend','bulk','apps/bulk-svc/migrations/0002_export_source_snapshot.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0003_export_claim_lease.sql',False),
 # H5. NO mezclar taxonomia candidate 0001 con canonico 0006.
 ('backend','catalog','apps/catalog-svc/migrations-candidate/h5/0001_outbox_delivery.sql',True),
 ('backend','catalog','apps/catalog-svc/migrations-candidate/h5/0002_taxonomy_reply_transport.sql',True),
 ('backend','catalog','apps/catalog-svc/migrations-candidate/h5/0003_bulk_retry_receipts.sql',True),
 ('backend','taxonomy','apps/taxonomy-svc/migrations/0006_service_bus_outbox_delivery.sql',False),
 ('backend','pricing','apps/pricing-svc/migrations-candidate/h5/0001_outbox_delivery.sql',False),
 ('backend','pricing','apps/pricing-svc/migrations/0003_service_bus_h5_routes_r2.sql',False),
 ('backend','inventory','apps/inventory-svc/migrations-candidate/h5/0001_outbox_delivery.sql',False),
 ('backend','inventory','apps/inventory-svc/migrations-candidate/h5/0002_allow_bulk_r10_delivery.sql',True),
 ('backend','promotions','apps/promotions-svc/migrations-candidate/h5/0001_coupon_http_operations.sql',False),
 ('backend','promotions','apps/promotions-svc/migrations-candidate/h5/0002_coupon_http_runtime_role.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0004_catalog_claim_check_content.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0005_actor_ownership.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0006_owner_correlation_identity.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0007_bulk_retry_v1.sql',False),
 ('backend','bulk','apps/bulk-svc/migrations/0008_h5_outbox_delivery.sql',True),
 ('backend','bulk','apps/bulk-svc/migrations/0009_h5_outbox_delivery_all_destinations.sql',True),
]

# La ultima migracion global Promotions (28/11) es de GRANT, no DDL;
# el kit aplica el GRANT equivalente al login de desarrollo en 90_permisos_locales.sql.


def read_sql(root: Path, rel: str) -> str:
    path=(root/rel).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError(f'Ruta fuera del checkout: {rel}')
    if not path.is_file():
        raise FileNotFoundError(f'Falta archivo requerido: {path}')
    return path.read_text(encoding='utf-8-sig').replace('\r\n', '\n').replace('\r','\n')


def committed_sql(root: Path, rel: str) -> str:
    result=subprocess.run(
        ['git','-C',str(root),'show',f'HEAD:{rel}'],
        check=True,capture_output=True)
    return result.stdout.decode('utf-8-sig').replace('\r\n','\n').replace('\r','\n')


def quote(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def manifest_validation_sql(manifest: list[dict[str, object]]) -> str:
    expected_rows = ",\n".join(
        f"({quote(str(row['repo']))},{quote(str(row['path']))},{quote(str(row['sha256']))})"
        for row in manifest
    )
    expected_count = len(manifest)
    return f'''-- Verifica que el ledger local corresponda exactamente al manifiesto generado.
DO $manifest_check$
BEGIN
 IF current_database() <> 'g6_local' THEN
   RAISE EXCEPTION 'MANIFEST_CHECK_BLOCKED: solo g6_local';
 END IF;
 IF EXISTS (
   WITH expected(source_repo,source_path,sha256) AS (VALUES
{expected_rows}
   )
   SELECT 1
   FROM expected e FULL OUTER JOIN g6_local.applied_migrations a
     USING (source_repo,source_path)
   WHERE a.sha256::text IS DISTINCT FROM e.sha256
 ) OR (SELECT count(*) FROM g6_local.applied_migrations) <> {expected_count} THEN
   RAISE EXCEPTION 'MANIFEST_MISMATCH: applied_migrations no coincide con las {expected_count} fuentes/versiones de este kit';
 END IF;
END
$manifest_check$;
'''


def git_revision(root: Path) -> str:
    result=subprocess.run(
        ['git','-C',str(root),'rev-parse','--verify','HEAD'],
        check=True,capture_output=True,text=True)
    return result.stdout.strip()


def main():
    p=argparse.ArgumentParser()
    p.add_argument('--docs',type=Path,required=True)
    p.add_argument('--backend',type=Path,required=True)
    p.add_argument('--kit',type=Path,default=Path(__file__).resolve().parent.parent)
    p.add_argument('--out',type=Path,required=True)
    args=p.parse_args()
    roots={'docs':args.docs.resolve(),'backend':args.backend.resolve()}
    revisions={name:git_revision(root) for name,root in roots.items()}
    kit=args.kit.resolve()
    for which,dir in roots.items():
        if not dir.is_dir():raise FileNotFoundError(f'Checkout {which} no existe: {dir}')
    pre=read_sql(kit,'sql/00_preparacion_local.sql')
    docs_bootstrap=read_sql(roots['docs'],'datos/deploy/bootstrap.sql')
    inv_runtime=read_sql(roots['docs'],'datos/inventory-svc/provision-runtime.sql')
    promo_runtime=read_sql(roots['docs'],'datos/promotions/provision-runtime.sql')
    dev=read_sql(kit,'sql/90_permisos_locales.sql')
    check=read_sql(kit,'sql/99_verificar_esquema.sql')
    out=args.out.resolve();out.mkdir(parents=True,exist_ok=True)
    full=out/'g6_esquema_h5_local.sql'
    validation=out/'g6_verificar_h5_local.sql'
    manifest=[]
    parts=[
      '-- G6 PRODUCTOS Y OFERTAS / PostgreSQL 17 / 8 schemas de negocio.\n',
      '-- SQL AUTOGENERADO: NO EJECUTAR EN SUPABASE ORIGINAL NI EN PRODUCCION.\n',
      '-- Destino exigido: base g6_local, creada desde cero. Solo psql en Docker local.\n',
      "\\set ON_ERROR_STOP on\n",
      f"-- Docs {revisions['docs']}; Backend {revisions['backend']}\n\n",
      pre+'\n',
      '-- === BOOTSTRAP OFICIAL DE DOCS ===\n',docs_bootstrap+'\n',
      '-- === ROLES POST BOOTSTRAP (roles de aplicacion) ===\n',
      read_sql(kit,'sql/01_roles_locales.sql')+'\n',
      'SET search_path = pg_catalog, public, extensions;\n',
      '-- === PROVISIONAMIENTO RUNTIME DOCS INVENTORY ===\n',inv_runtime+'\n',
      '-- === PROVISIONAMIENTO RUNTIME DOCS PROMOTIONS ===\n',promo_runtime+'\n',
    ]
    for i,(repo,schema,path,own_transaction) in enumerate(STEPS,1):
        source=read_sql(roots[repo],path)
        if source != committed_sql(roots[repo],path):
            raise ValueError(f'Fuente SQL modificada localmente respecto a HEAD {revisions[repo]}: {path}')
        source_for_local=source
        adjustments=[]
        sha=hashlib.sha256(source.encode('utf-8')).hexdigest()
        # Garantiza que no se deslice inadvertidamente un BEGIN/COMMIT exterior.
        stmts=[l.strip().upper() for l in source.splitlines() if re.match(r'^\s*(?:BEGIN|COMMIT)\s*;\s*$',l,re.I)]
        if own_transaction and not ('BEGIN;' in stmts and 'COMMIT;' in stmts):
            raise ValueError(f'Archivo marcado autotransaccional sin BEGIN/COMMIT: {path}')
        if not own_transaction and stmts:
            raise ValueError(f'Archivo contiene BEGIN/COMMIT en linea independiente: {path}')
        if 'DROP SCHEMA' in source.upper():
            raise ValueError(f'Migración inesperadamente destructiva: {path}')
        if path == 'datos/inventory-svc/migrations/0001_inventory_initial.sql':
            source_for_local,count=re.subn(r'^CREATE SCHEMA IF NOT EXISTS inventory;\s*$',
                '-- Schema creado por bootstrap.sql como po_inventory_owner.\n',source_for_local,flags=re.I|re.M)
            if count != 1:
                raise ValueError(f'Baseline Inventory no contiene la declaración de schema esperada: {path}')
            adjustments.append('Omitir CREATE SCHEMA IF NOT EXISTS inventory; bootstrap ya crea el schema con owner correcto y el rol no requiere CREATE en la base.')
        elif re.search(r'^\s*CREATE\s+SCHEMA\b',source,re.I|re.M):
            raise ValueError(f'Migración intenta crear un schema fuera del bootstrap local: {path}')
        parts.append(f'\n-- === PASO {i:02d}/{len(STEPS)} {repo}/{path} SHA256={sha} ===\n')
        for adjustment in adjustments:
            parts.append(f'-- Ajuste local reproducible (checksum conserva el SQL original): {adjustment}\n')
        parts.append(f'SET ROLE po_{schema}_owner;\n')
        if not own_transaction:parts.append('BEGIN;\n')
        if path.endswith('/0002_coupon_http_runtime_role.sql'):
            parts.append("SET LOCAL g6.promotions_h5_runtime_role = 'po_promotions_runtime';\n")
        parts.append(source_for_local.rstrip()+ '\n')
        if repo=='docs':
            parts.append(f"INSERT INTO {schema}.schema_migrations(version,checksum) VALUES({quote(Path(path).name)},{quote(sha)});\n")
        if not own_transaction:parts.append('COMMIT;\n')
        parts.append('RESET ROLE;\n')
        # El ledger local es intencionalmente distinto de los historiales remotos.
        parts.append(f"INSERT INTO g6_local.applied_migrations(source_repo,source_path,sha256) VALUES({quote(repo)},{quote(path)},{quote(sha)});\n")
        manifest.append({'step':i,'repo':repo,'schema':schema,'path':path,'sha256':sha,'self_transaction':own_transaction,'local_adjustments':adjustments})
    check = manifest_validation_sql(manifest) + '\n' + check
    # Docs/deploy/migrate.py crea este ledger antes de aplicar la primera
    # migración. Replicamos ese comportamiento localmente, sin alterar fuentes.
    ledgers=[]
    for schema in ('taxonomy','catalog','pricing','price_audit','promotions','combos','inventory','bulk'):
        ledgers.extend([
          f'SET ROLE po_{schema}_owner;\n',
          f'CREATE TABLE {schema}.schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());\n',
          'RESET ROLE;\n',
        ])
    # El ejecutor oficial espera que el ledger exista antes de insertar checksums.
    bootstrap_end=next(i for i,part in enumerate(parts) if part.startswith('-- === BOOTSTRAP OFICIAL'))
    bootstrap_end+=2
    parts[bootstrap_end:bootstrap_end]=['\n-- === LEDGERS LOCALES COMO datos/deploy/migrate.py ===\n',*ledgers]
    # Los permisos del usuario local se aplican en el paso aparte de psql
    # para no incluir contrasenas en el gran archivo de esquema.
    parts.append('\n-- === ESTRUCTURA H5 COMPLETADA; EJECUTAR AHORA 90_permisos_locales.sql ===\n')
    full.write_text(''.join(parts),encoding='utf-8',newline='\n')
    validation.write_text(check,encoding='utf-8',newline='\n')
    summary={'docs_commit':revisions['docs'],'backend_commit':revisions['backend'],'postgres_version':'17',
             'business_schemas':8,'expected_business_tables_including_module_ledgers':102,
             'migration_sources':len(manifest),'migrations':manifest,
             'notes':['Esquemas gestionados auth/storage/realtime/vault no incluidos',
                      'Inventory 0001 usa nuevo baseline, no archivo historico perdido',
                      'Las entradas globales de Supabase NO se falsifican en local',
                      'El seed de demostracion se aplica como etapa separada del esquema']}
    (out/'manifiesto_g6_local.json').write_text(json.dumps(summary,indent=2,ensure_ascii=False)+'\n',encoding='utf-8')
    print(f'Generado: {full} ({full.stat().st_size:,} bytes)')
    print(f'Validacion: {validation}')
    print(f'Fuentes: {len(manifest)}, hashes SHA-256 registrados; sin acceso a Supabase')

if __name__=='__main__':main()
