-- G6 H5: preflight exclusivo para PostgreSQL 17 en la base LOCAL 'g6_local'.
-- No ejecutar sobre Supabase remoto ni ninguna base compartida.
DO $preflight$
BEGIN
  IF current_database() <> 'g6_local' THEN
    RAISE EXCEPTION 'ABORTAR: base distinta de g6_local (%). NO USAR REMOTO.', current_database();
  END IF;
  IF current_setting('server_version_num')::integer < 170000 OR
     current_setting('server_version_num')::integer >= 180000 THEN
    RAISE EXCEPTION 'Esta version del kit requiere PostgreSQL 17';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_namespace
     WHERE nspname IN ('catalog','taxonomy','pricing','price_audit',
                      'promotions','inventory','combos','bulk')
  ) THEN
    RAISE EXCEPTION 'ABORTAR: ya existen schemas G6; reconstruir SOLO en BD nueva descartable';
  END IF;
END
$preflight$;

CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE SCHEMA g6_local;
COMMENT ON SCHEMA g6_local IS 'Metadatos de reconstruccion exclusivamente local; no es un bounded context G6';
CREATE TABLE g6_local.applied_migrations (
  source_repo text NOT NULL CHECK (source_repo IN ('docs','backend')),
  source_path text NOT NULL,
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_repo, source_path)
);
