-- Rollback para 0006_catalog_managed_images.sql
DO $$ BEGIN
  IF current_user <> 'po_catalog_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'catalog'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN
    RAISE EXCEPTION 'Catalog migration rollback requires po_catalog_owner' USING ERRCODE = '42501';
  END IF;
END $$;

DROP TABLE IF EXISTS catalog.catalog_managed_images;
