-- G6 H5: permisos exclusivamente de DESARROLLO LOCAL.
-- Ejecutar con psql: -v local_password=... (solo localhost, sin exponer al exterior).
-- No replican exactamente los privilegios de Supabase compartido.
\set ON_ERROR_STOP on
DO $guard$
BEGIN
 IF current_database() <> 'g6_local' THEN
   RAISE EXCEPTION 'Solo se permiten permisos de desarrollo en g6_local';
 END IF;
END $guard$;

-- Crea ocho logins separados, SIN grant del rol owner (evita superusuarios en el backend).
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',v.login, :'local_password')
FROM (VALUES
 ('catalog_dev_login'), ('taxonomy_dev_login'), ('pricing_dev_login'),
 ('price_audit_dev_login'), ('promotions_dev_login'), ('inventory_dev_login'),
 ('combos_dev_login'), ('bulk_dev_login')
) AS v(login)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = v.login)
\gexec

GRANT catalog_app TO catalog_dev_login;
GRANT taxonomy_app TO taxonomy_dev_login;
GRANT pricing_app TO pricing_dev_login;
GRANT price_audit_app TO price_audit_dev_login;
GRANT po_promotions_runtime TO promotions_dev_login;
GRANT inventory_app TO inventory_dev_login;
GRANT combos_app TO combos_dev_login;
GRANT bulk_app TO bulk_dev_login;

-- Ampliacion de privilegios limitada a INSTALACION LOCAL.
-- Los roles de negocio siguen sin membresia en po_*_owner.
GRANT USAGE ON SCHEMA inventory TO inventory_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA inventory TO inventory_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA inventory TO inventory_app;

GRANT USAGE ON SCHEMA combos TO combos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA combos TO combos_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA combos TO combos_app;

GRANT USAGE ON SCHEMA bulk TO bulk_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA bulk TO bulk_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA bulk TO bulk_app;

-- La ultima migracion H5 de Promotions (28/11) agrega permisos EXECUTE
-- al usuario runtime real. Aqui se concede al login de desarrollo local.
GRANT EXECUTE ON FUNCTION promotions.fn_begin_inbox(jsonb,text),
                          promotions.fn_valid_envelope(jsonb)
TO promotions_dev_login;

SELECT rolname,rolcanlogin FROM pg_roles
WHERE rolname LIKE '%_dev_login' AND rolname IN (
'catalog_dev_login','taxonomy_dev_login','pricing_dev_login','price_audit_dev_login',
'promotions_dev_login','inventory_dev_login','combos_dev_login','bulk_dev_login')
ORDER BY rolname;
