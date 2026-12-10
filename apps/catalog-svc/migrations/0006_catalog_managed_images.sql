-- Migración aditiva G6-18: tabla de recibos y asociación de imágenes administradas de Catálogo.
-- Aplicar solo mediante el proceso autorizado; nunca desde bootstrap.
-- No aplicada en Supabase compartida. Pruebas: PostgreSQL 17 descartable.
DO $$ BEGIN
  IF current_user <> 'po_catalog_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'catalog'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN
    RAISE EXCEPTION 'Catalog migration requires po_catalog_owner' USING ERRCODE = '42501';
  END IF;
END $$;

CREATE TABLE catalog.catalog_managed_images (
  id uuid PRIMARY KEY,
  object_path text NOT NULL UNIQUE,
  public_url text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer NOT NULL CHECK (size_bytes >= 1 AND size_bytes <= 5242880),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  actor_sub text NOT NULL CHECK (length(actor_sub) > 0),
  idempotency_key text NULL,
  status text NOT NULL DEFAULT 'PENDIENTE' CHECK (status IN ('SUBIENDO', 'PENDIENTE', 'ELIMINANDO', 'ASOCIADA', 'HUERFANA_ELIMINADA')),
  product_id uuid NULL REFERENCES catalog.products(id) ON DELETE SET NULL,
  variant_id uuid NULL REFERENCES catalog.variants(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  associated_at timestamptz NULL,
  cleanup_claimed_at timestamptz NULL,
  cleanup_lease_id uuid NULL
);

CREATE UNIQUE INDEX uq_catalog_managed_images_actor_idempotency
  ON catalog.catalog_managed_images (actor_sub, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX ix_catalog_managed_images_product_id
  ON catalog.catalog_managed_images (product_id);

CREATE INDEX ix_catalog_managed_images_variant_id
  ON catalog.catalog_managed_images (variant_id);

CREATE INDEX ix_catalog_managed_images_status_created_at
  ON catalog.catalog_managed_images (status, created_at);

CREATE INDEX ix_catalog_managed_images_status_claimed_at
  ON catalog.catalog_managed_images (status, cleanup_claimed_at)
  WHERE status = 'ELIMINANDO';

ALTER TABLE catalog.catalog_managed_images ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON catalog.catalog_managed_images FROM PUBLIC;
REVOKE ALL ON catalog.catalog_managed_images FROM catalog_app;
GRANT SELECT, INSERT, UPDATE ON catalog.catalog_managed_images TO catalog_app;

CREATE POLICY catalog_managed_images_runtime
  ON catalog.catalog_managed_images TO catalog_app
  USING (true) WITH CHECK (true);

COMMENT ON TABLE catalog.catalog_managed_images IS
  'Recibos durables de imágenes subidas y asociadas en Catálogo (bucket catalog-products).';
