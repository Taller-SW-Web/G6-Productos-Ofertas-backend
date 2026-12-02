-- Precondicion: datos/deploy/bootstrap.sql ya creo los 8 owners y schemas.
-- Roles de servicio sin LOGIN, sin pertenencia a los owners.
DO $roles$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['catalog_app','pricing_app','price_audit_app',
                          'price_audit_archiver','inventory_app','bulk_app','combos_app']
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',r);
    END IF;
  END LOOP;
END
$roles$;
GRANT USAGE ON SCHEMA extensions TO po_pricing_owner;
GRANT USAGE ON SCHEMA extensions TO pricing_app;
