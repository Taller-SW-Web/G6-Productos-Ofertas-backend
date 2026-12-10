import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Database } from '../src/database.js';
import { ProductTypeService } from '../src/domain/product-type.service.js';
import { IsolatedAuditPostgres } from '../../price-audit-svc/test/isolated-postgres.js';

describe.skipIf(process.env.PRICE_AUDIT_TEST_POSTGRES !== '1')(
  'QA-11 conteo agregado PostgreSQL 17',
  () => {
    const db = new IsolatedAuditPostgres();
    let service: ProductTypeService;
    const typeA = randomUUID(),
      typeB = randomUUID(),
      active = randomUUID(),
      inactive = randomUUID();
    beforeAll(async () => {
      await db.start();
      // Minimal disposable schema with the exact production columns used by this read.
      await db.admin!.query(`CREATE SCHEMA taxonomy;
      CREATE TYPE taxonomy.estado_entidad AS ENUM ('ACTIVO','INACTIVO','PENDING_DEACTIVATION');
      CREATE TABLE taxonomy.product_types(id uuid primary key,nombre text,estado taxonomy.estado_entidad,schema_version bigint);
      CREATE TABLE taxonomy.characteristics(id uuid primary key,estado taxonomy.estado_entidad);
      CREATE TABLE taxonomy.product_type_characteristics(tipo_producto_id uuid,caracteristica_id uuid,estado taxonomy.estado_entidad);`);
      await db.admin!.query(
        "INSERT INTO taxonomy.product_types VALUES ($1,'A','ACTIVO',1),($2,'B','ACTIVO',2)",
        [typeA, typeB],
      );
      await db.admin!.query(
        "INSERT INTO taxonomy.characteristics VALUES ($1,'ACTIVO'),($2,'INACTIVO')",
        [active, inactive],
      );
      await db.admin!.query(
        "INSERT INTO taxonomy.product_type_characteristics VALUES ($1,$2,'ACTIVO'),($1,$3,'ACTIVO'),($4,$2,'INACTIVO')",
        [typeA, active, inactive, typeB],
      );
      const database = new Database();
      vi.spyOn(database, 'read').mockImplementation((callback) =>
        callback(drizzle(db.admin!)),
      );
      service = new ProductTypeService(database);
    }, 90000);
    afterAll(async () => {
      vi.restoreAllMocks();
      await db.stop();
    });
    it('cuenta solo asociación y característica activas, incluye cero y mantiene paginación', async () => {
      expect((await service.listar(1, 1)).items).toMatchObject([
        { tipoProductoId: typeA, caracteristicasAsignadas: 1 },
      ]);
      expect((await service.listar(2, 1)).items).toMatchObject([
        { tipoProductoId: typeB, caracteristicasAsignadas: 0 },
      ]);
      expect(
        (await service.listar(1, 20)).items.map(
          (row) => row.caracteristicasAsignadas,
        ),
      ).toEqual([1, 0]);
      await db.admin!.query(
        "UPDATE taxonomy.product_type_characteristics SET estado='ACTIVO' WHERE tipo_producto_id=$1",
        [typeB],
      );
      expect(
        (await service.listar(1, 20)).items.map(
          (row) => row.caracteristicasAsignadas,
        ),
      ).toEqual([1, 1]);
    });
  },
);
