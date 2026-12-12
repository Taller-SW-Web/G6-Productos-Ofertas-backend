-- Agrega el tipo de movimiento de la primera entrada manual.
ALTER TYPE inventory.operation_type ADD VALUE IF NOT EXISTS 'ENTRADA_INICIAL_MANUAL';
