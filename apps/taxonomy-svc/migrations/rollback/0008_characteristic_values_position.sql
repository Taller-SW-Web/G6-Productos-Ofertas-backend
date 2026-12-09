DROP INDEX IF EXISTS taxonomy.ix_characteristic_values_caracteristica_posicion;
ALTER TABLE taxonomy.characteristic_values DROP COLUMN IF EXISTS posicion;
