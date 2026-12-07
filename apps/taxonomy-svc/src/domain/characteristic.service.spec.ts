import { CharacteristicService } from './characteristic.service.js';
import type { Database } from '../database.js';
import { ProblemDetailsException } from '../errors/taxonomy.errors.js';
import { TaxonomyWriteController } from '../taxonomy-write.controller.js';

describe('CharacteristicService atomicidad valores iniciales (G6-16)', () => {
  const charId = '11111111-1111-4111-8111-111111111111';

  it('inserta característica LISTA y sus valores iniciales en la misma transacción', async () => {
    const executed: string[] = [];
    const tx = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        executed.push(text);
        if (text.includes('SELECT 1 FROM taxonomy.characteristics')) {
          return { rows: [] };
        }
        if (text.includes('MAX_ACTIVE_LIST_VALUES')) {
          return { rows: [{ valor_integer: 50 }] };
        }
        if (text.includes('INSERT INTO taxonomy.characteristics')) {
          return {
            rows: [
              {
                id: charId,
                nombre: 'Talla',
                tipo: 'LISTA',
                unidad_medida: null,
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        if (text.includes('INSERT INTO taxonomy.characteristic_values')) {
          const idx = executed.filter((item) =>
            item.includes('INSERT INTO taxonomy.characteristic_values'),
          ).length;
          return {
            rows: [
              {
                id: `22222222-2222-4222-8222-00000000000${idx}`,
                nombre: idx === 1 ? 'M' : 'S',
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
    };
    const service = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) => fn(db),
    } as unknown as Database);

    const created = await service.crear({
      nombre: 'Talla',
      tipo: 'LISTA',
      valores: ['M', 'S'],
    });
    expect(created).not.toBeNull();
    expect(created).not.toBe('LIMITE');
    if (created && created !== 'LIMITE') {
      expect(created.valores).toHaveLength(2);
      expect(created.valores.map((v) => v.nombre)).toEqual(['M', 'S']);
    }
    expect(db.transaction).toHaveBeenCalledOnce();
  });

  it('retorna LIMITE antes de insertar si supera MAX_ACTIVE_LIST_VALUES', async () => {
    const tx = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('SELECT 1 FROM taxonomy.characteristics'))
          return { rows: [] };
        if (text.includes('MAX_ACTIVE_LIST_VALUES'))
          return { rows: [{ valor_integer: 2 }] };
        throw new Error('No debería insertar');
      }),
    };
    const service = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({ transaction: async (fnTx: (t: unknown) => unknown) => fnTx(tx) }),
    } as unknown as Database);

    const result = await service.crear({
      nombre: 'Color',
      tipo: 'LISTA',
      valores: ['Rojo', 'Azul', 'Verde'],
    });
    expect(result).toBe('LIMITE');
  });

  it('preserva el orden de inserción con 3 valores (posicion 1, 2, 3) y lectura posterior ordenada', async () => {
    const positionsInserted: number[] = [];
    const tx = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('SELECT 1 FROM taxonomy.characteristics')) {
          return { rows: [] };
        }
        if (text.includes('MAX_ACTIVE_LIST_VALUES')) {
          return { rows: [{ valor_integer: 50 }] };
        }
        if (text.includes('INSERT INTO taxonomy.characteristics')) {
          return {
            rows: [
              {
                id: charId,
                nombre: 'Acabado',
                tipo: 'LISTA',
                unidad_medida: null,
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        if (text.includes('INSERT INTO taxonomy.characteristic_values')) {
          const vals = ['Zafiro', 'Ámbar', 'Mate'];
          const pos = positionsInserted.length + 1;
          positionsInserted.push(pos);
          return {
            rows: [
              {
                id: `22222222-2222-4222-8222-00000000000${pos}`,
                nombre: vals[pos - 1],
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        if (text.includes('FROM taxonomy.characteristics')) {
          if (text.includes('FOR UPDATE')) {
            return {
              rows: [
                {
                  id: charId,
                  nombre: 'Acabado',
                  tipo: 'LISTA',
                  unidad_medida: null,
                  estado: 'ACTIVO',
                  taxonomy_version: 0,
                },
              ],
            };
          }
          expect(text).toContain('v.posicion');
          return {
            rows: [
              {
                id: charId,
                nombre: 'Acabado',
                tipo: 'LISTA',
                unidad_medida: null,
                estado: 'ACTIVO',
                taxonomy_version: 0,
                valores: [
                  {
                    valorId: '22222222-2222-4222-8222-000000000001',
                    nombre: 'Zafiro',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                  {
                    valorId: '22222222-2222-4222-8222-000000000002',
                    nombre: 'Ámbar',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                  {
                    valorId: '22222222-2222-4222-8222-000000000003',
                    nombre: 'Mate',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const readExecutor = {
      transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('FROM taxonomy.characteristics')) {
          expect(text).toContain('v.posicion');
          return {
            rows: [
              {
                id: charId,
                nombre: 'Acabado',
                tipo: 'LISTA',
                unidad_medida: null,
                estado: 'ACTIVO',
                taxonomy_version: 0,
                valores: [
                  {
                    valorId: '22222222-2222-4222-8222-000000000001',
                    nombre: 'Zafiro',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                  {
                    valorId: '22222222-2222-4222-8222-000000000002',
                    nombre: 'Ámbar',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                  {
                    valorId: '22222222-2222-4222-8222-000000000003',
                    nombre: 'Mate',
                    estado: 'ACTIVO',
                    version: 0,
                  },
                ],
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const service = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) => fn(readExecutor),
    } as unknown as Database);

    const created = await service.crear({
      nombre: 'Acabado',
      tipo: 'LISTA',
      valores: ['Zafiro', 'Ámbar', 'Mate'],
    });
    expect(created).not.toBeNull();
    expect(created).not.toBe('LIMITE');
    if (created && created !== 'LIMITE') {
      expect(created.valores.map((v) => v.nombre)).toEqual([
        'Zafiro',
        'Ámbar',
        'Mate',
      ]);
    }
    expect(positionsInserted).toEqual([1, 2, 3]);

    const fetched = await service.obtener(charId);
    expect(fetched?.valores.map((v) => v.nombre)).toEqual([
      'Zafiro',
      'Ámbar',
      'Mate',
    ]);

    const updated = await service.actualizar(charId, {
      nombre: 'Acabado Premium',
      version: 0,
    });
    expect(typeof updated).toBe('object');
    if (typeof updated === 'object') {
      expect(updated.valores.map((v) => v.nombre)).toEqual([
        'Zafiro',
        'Ámbar',
        'Mate',
      ]);
    }

    const toggled = await service.cambiarEstado(charId, 'INACTIVO');
    expect(typeof toggled).toBe('object');
    if (toggled && typeof toggled === 'object') {
      expect(toggled.valores.map((v) => v.nombre)).toEqual([
        'Zafiro',
        'Ámbar',
        'Mate',
      ]);
    }
  });

  it('mantiene compatibilidad cuando se omite valores y propaga error para rollback si falla un valor', async () => {
    const txEmpty = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [] };
        }
        if (text.includes('SELECT 1 FROM taxonomy.characteristics')) {
          return { rows: [] };
        }
        if (text.includes('INSERT INTO taxonomy.characteristics')) {
          return {
            rows: [
              {
                id: charId,
                nombre: 'Peso',
                tipo: 'NUMERO',
                unidad_medida: 'kg',
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const serviceCompat = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({
          transaction: async (fnTx: (t: unknown) => unknown) => fnTx(txEmpty),
        }),
    } as unknown as Database);

    const compat = await serviceCompat.crear({
      nombre: 'Peso',
      tipo: 'NUMERO',
      unidadMedida: 'kg',
    });
    expect(compat).not.toBeNull();
    expect(compat).not.toBe('LIMITE');
    if (compat && compat !== 'LIMITE') {
      expect(compat.valores).toEqual([]);
    }

    let insertCount = 0;
    const txFail = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('SELECT 1 FROM taxonomy.characteristics')) {
          return { rows: [] };
        }
        if (text.includes('MAX_ACTIVE_LIST_VALUES')) {
          return { rows: [{ valor_integer: 50 }] };
        }
        if (text.includes('INSERT INTO taxonomy.characteristics')) {
          return {
            rows: [
              {
                id: charId,
                nombre: 'Color',
                tipo: 'LISTA',
                unidad_medida: null,
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        if (text.includes('INSERT INTO taxonomy.characteristic_values')) {
          insertCount += 1;
          if (insertCount === 2) {
            throw new Error('forced rollback on 2nd value');
          }
          return {
            rows: [
              {
                id: '22222222-2222-4222-8222-000000000001',
                nombre: 'Rojo',
                estado: 'ACTIVO',
                taxonomy_version: 0,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const serviceRollback = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({
          transaction: async (fnTx: (t: unknown) => unknown) => fnTx(txFail),
        }),
    } as unknown as Database);

    await expect(
      serviceRollback.crear({
        nombre: 'Color',
        tipo: 'LISTA',
        valores: ['Rojo', 'Azul'],
      }),
    ).rejects.toThrow('forced rollback on 2nd value');
  });

  it('retorna null si la característica ya existe (duplicado)', async () => {
    const tx = {
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        if (text.includes('information_schema.columns')) {
          return { rows: [{ '?column?': 1 }] };
        }
        if (text.includes('SELECT 1 FROM taxonomy.characteristics')) {
          return { rows: [{ '?column?': 1 }] };
        }
        return { rows: [] };
      }),
    };
    const service = new CharacteristicService({
      read: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({ transaction: async (fnTx: (t: unknown) => unknown) => fnTx(tx) }),
    } as unknown as Database);

    const dup = await service.crear({
      nombre: 'Color',
      tipo: 'LISTA',
      valores: ['Rojo'],
    });
    expect(dup).toBeNull();
  });

  it('rechaza orden negativo en creación y actualización de categoría con 400 VALIDACION (G6-14)', async () => {
    const controller = new TaxonomyWriteController(
      { crear: vi.fn() } as never,
      { actualizar: vi.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      controller.crearCategoria(
        {
          nombre: 'Electrónica',
          slugConfirmado: 'electronica',
          orden: -1,
        },
        undefined,
      ),
    ).rejects.toBeInstanceOf(ProblemDetailsException);
    await expect(
      controller.actualizarCategoria(charId, { orden: -2 }, undefined),
    ).rejects.toBeInstanceOf(ProblemDetailsException);
  });
});
