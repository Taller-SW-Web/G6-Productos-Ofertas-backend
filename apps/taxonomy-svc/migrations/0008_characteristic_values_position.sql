-- Migración aditiva G6-16: columna posicion explícita en taxonomy.characteristic_values para preservar el orden de valores LISTA.
DO $$ BEGIN
  IF current_user <> 'po_taxonomy_owner' OR NOT EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'taxonomy'
      AND pg_get_userbyid(nspowner) = current_user
  ) THEN
    RAISE EXCEPTION 'Taxonomy migration requires po_taxonomy_owner' USING ERRCODE = '42501';
  END IF;
END $$;

ALTER TABLE taxonomy.characteristic_values
  ADD COLUMN IF NOT EXISTS posicion integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS ix_characteristic_values_caracteristica_posicion
  ON taxonomy.characteristic_values (caracteristica_id, posicion, nombre, id);
