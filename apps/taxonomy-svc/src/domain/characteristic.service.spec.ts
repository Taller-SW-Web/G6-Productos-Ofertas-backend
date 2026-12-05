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
            item.includes('characteristic_values'),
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
