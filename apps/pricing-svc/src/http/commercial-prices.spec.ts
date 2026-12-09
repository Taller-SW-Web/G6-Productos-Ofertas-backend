import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  CommercialPrices,
  channels,
  parseCommercialQuery,
} from './commercial-prices.js';
import type { PricingRepository } from '../persistence/pricing.repository.js';
import * as priceResolution from '../domain/resolve-price.js';
import { PricingReadGuard } from './pricing-read.guard.js';
import { SignedUser } from '../../test/signed-user.js';
describe('Consultas comerciales contractuales', () => {
  it('conserva límite de 100 SKU, canal e instante explícitos', () => {
    expect(
      parseCommercialQuery(
        {
          skus: Array.from({ length: 100 }, (_, i) => 'SKU-' + i).join(','),
          canal: 'RETAIL',
          at: '2026-10-01T00:00:00Z',
        },
        true,
      ).skus,
    ).toHaveLength(100);
  });
  it.each([
    { skus: '' },
    { skus: 'SKU,' },
    { skus: ['SKU'] },
    { skus: Array(101).fill('SKU').join(',') },
    { skus: 'SKU', canal: 'OTHER' },
    { skus: 'SKU', at: '2026-02-30T00:00:00Z' },
    { skus: 'SKU', at: '2026-01-01' },
    { skus: 'SKU', unexpected: 'field' },
  ])('rechaza consulta inválida %j', (query) =>
    expect(() => parseCommercialQuery(query, true)).toThrow(),
  );
});

describe('Serialización del canal efectivo comercial', () => {
  const at = new Date('2030-06-01T00:00:00Z');
  function fixture(channelId: string | null) {
    const validity = {
      id: randomUUID(),
      precioRegular: '12.50',
      precioOferta: null,
      currency: 'PEN',
      motivoCambio: 'fixture',
      usuarioId: null,
      validFrom: new Date('2030-01-01T00:00:00Z'),
      validUntil: null,
      priceVersion: 1n,
      isCancelled: false,
    };
    const definition = {
      target: { productId: 'product', sku: null },
      channelId,
      priceVersion: 1n,
      validities: [validity],
    };
    const readCandidates = vi.fn().mockResolvedValue([definition]);
    const readCandidatesBatch = vi
      .fn()
      .mockImplementation(async (contexts: readonly { sku: string }[]) =>
        contexts.map(({ sku }) => ({ sku, definitions: [definition] })),
      );
    const resolve = vi.fn(async (sku: string) => ({
      sku,
      productId: 'product',
      isVariant: false,
      active: true,
      eligible: true,
    }));
    const service = new CommercialPrices(
      { readCandidates, readCandidatesBatch } as unknown as PricingRepository,
      { resolve },
    );
    return { service, definition, validity, readCandidates, resolve };
  }
  it.each(channels)(
    'consulta y devuelve el canal canonico %s sin mapping',
    async (channel) => {
      const { service, readCandidates, resolve } = fixture(channel);
      const response = await service.sku('sku', channel, at);
      expect(resolve).toHaveBeenCalledWith(
        'sku',
        undefined,
        'obtenerPrecioSku',
      );
      expect(response.channel_id).toBe(channel);
      expect(readCandidates).toHaveBeenCalledWith(
        'product',
        'sku',
        channel,
        at,
      );
    },
  );
  it.each(channels)('aplica fallback global para %s', async (channel) => {
    const { service, readCandidates } = fixture(null);
    const response = await service.sku('sku', channel, at);
    expect(response.channel_id).toBeNull();
    expect(readCandidates).toHaveBeenCalledWith('product', 'sku', channel, at);
  });
  it('resuelve histórico exactamente en T, T2-1ms, T2 y con fallback de canal e incluso SKU inactivo (G6-08)', async () => {
    const t1 = new Date('2026-05-01T12:00:00.000Z');
    const t2 = new Date('2026-05-10T15:30:00.000Z');
    const v1 = {
      id: randomUUID(),
      precioRegular: '100.00',
      precioOferta: null,
      currency: 'PEN',
      motivoCambio: 'Inicial',
      usuarioId: null,
      validFrom: t1,
      validUntil: t2,
      priceVersion: 1n,
      isCancelled: false,
    };
    const v2 = {
      ...v1,
      id: randomUUID(),
      precioRegular: '120.00',
      validFrom: t2,
      validUntil: null,
      priceVersion: 2n,
    };
    const definition = {
      target: { productId: 'product', sku: null },
      channelId: null,
      priceVersion: 2n,
      validities: [v1, v2],
    };
    const resolve = vi.fn().mockResolvedValue({
      sku: 'SKU-HIST',
      productId: 'product',
      isVariant: false,
      active: false,
      eligible: true,
    });
    const service = new CommercialPrices(
      {
        readCandidates: vi.fn().mockResolvedValue([definition]),
      } as unknown as PricingRepository,
      { resolve },
    );

    // T1 - 1ms -> 404
    await expect(
      service.sku('SKU-HIST', undefined, new Date(t1.getTime() - 1), true),
    ).rejects.toMatchObject({ code: 'PRECIO_NO_ENCONTRADO' });
    // T1 exacto (inclusive) -> 100.00, v1
    await expect(
      service.sku('SKU-HIST', 'RETAIL', t1, true),
    ).resolves.toMatchObject({
      precio_regular: 100,
      price_version: 1,
      channel_id: null,
    });
    // T2 - 1ms -> 100.00, v1
    await expect(
      service.sku('SKU-HIST', undefined, new Date(t2.getTime() - 1), true),
    ).resolves.toMatchObject({ precio_regular: 100, price_version: 1 });
    // T2 exacto -> 120.00, v2 (incluso con active=false si historical=true)
    await expect(
      service.sku('SKU-HIST', 'RETAIL', t2, true),
    ).resolves.toMatchObject({ precio_regular: 120, price_version: 2 });
    // Consulta actual (historical=false) con SKU inactivo sigue rechazando con 404
    await expect(
      service.sku('SKU-HIST', 'RETAIL', t2, false),
    ).rejects.toMatchObject({ status: 404, code: 'PRECIO_NO_ENCONTRADO' });
  });
  it.each([undefined, 'RETAIL'] as const)(
    'no publica UUID ni convierte inconsistencias en vacío (canal %s)',
    async (channel) => {
      const { service, definition, validity } = fixture(channel ?? null);
      const resolver = vi
        .spyOn(priceResolution, 'resolvePrice')
        .mockReturnValue({
          definition: { ...definition, channelId: randomUUID() },
          validity,
          origen: 'PRODUCTO',
        });
      try {
        for (const operation of [
          () => service.sku('sku', channel, at),
          () => service.batch(['sku'], channel, at),
        ])
          await expect(operation()).rejects.toMatchObject({
            status: 503,
            code: 'SERVICIO_NO_DISPONIBLE',
          });
      } finally {
        resolver.mockRestore();
      }
    },
  );
});
describe('Consulta comercial por lotes', () => {
  const at = new Date('2030-06-01T00:00:00Z');
  it('usa una sola consulta privada batch para contextos únicos y conserva duplicados', async () => {
    const validity = {
      id: randomUUID(),
      precioRegular: '12.50',
      precioOferta: null,
      currency: 'PEN',
      motivoCambio: 'fixture',
      usuarioId: null,
      validFrom: new Date('2030-01-01T00:00:00Z'),
      validUntil: null,
      priceVersion: 1n,
      isCancelled: false,
    };
    const definition = {
      target: { productId: 'product', sku: null },
      channelId: null,
      priceVersion: 1n,
      validities: [validity],
    };
    const resolve = vi.fn();
    const resolveBatch = vi.fn(async (skus: readonly string[]) =>
      skus.map((sku) =>
        sku === 'missing'
          ? null
          : {
              sku,
              productId: 'product',
              isVariant: sku === 'variant',
              active: true,
              eligible: sku !== 'inactive',
            },
      ),
    );
    const readCandidatesBatch = vi
      .fn()
      .mockImplementation(async (contexts: readonly { sku: string }[]) =>
        contexts.map(({ sku }) => ({ sku, definitions: [definition] })),
      );
    const service = new CommercialPrices(
      { readCandidatesBatch } as unknown as PricingRepository,
      { resolve, resolveBatch, batchMode: 'G7_AUTHENTICATED' },
    );
    const result = await service.batch(
      ['variant', 'variant', 'inactive', 'missing'],
      undefined,
      at,
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(resolveBatch).toHaveBeenCalledOnce();
    expect(resolveBatch).toHaveBeenCalledWith(
      ['variant', 'inactive', 'missing'],
      undefined,
    );
    expect(result.items.map((item) => item.sku)).toEqual([
      'variant',
      'variant',
    ]);
  });

  it('limita la concurrencia de contexto Catálogo', async () => {
    let active = 0;
    let maximum = 0;
    const resolve = vi.fn(async (sku: string) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((done) => setTimeout(done, 1));
      active -= 1;
      return {
        sku,
        productId: 'product',
        isVariant: false,
        active: true,
        eligible: true,
      };
    });
    const service = new CommercialPrices(
      {
        readCandidatesBatch: vi.fn().mockResolvedValue([]),
      } as unknown as PricingRepository,
      { resolve },
    );

    await service.batch(
      Array.from({ length: 20 }, (_, index) => `sku-${index}`),
      undefined,
      at,
    );

    expect(resolve).toHaveBeenCalledTimes(20);
    expect(maximum).toBe(8);
  });

  it('agrupa la lectura de Pricing y conserva orden/duplicados del request', async () => {
    const validity = {
      id: randomUUID(),
      precioRegular: '12.50',
      precioOferta: null,
      currency: 'PEN',
      motivoCambio: 'fixture',
      usuarioId: null,
      validFrom: new Date('2030-01-01T00:00:00Z'),
      validUntil: null,
      priceVersion: 3n,
      isCancelled: false,
    };
    const definition = {
      target: { productId: 'product', sku: null },
      channelId: null,
      priceVersion: 3n,
      validities: [validity],
    };
    const resolve = vi.fn(async (sku: string) => ({
      sku,
      productId: 'product',
      isVariant: false,
      active: true,
      eligible: true,
    }));
    const readCandidates = vi.fn();
    const readCandidatesBatch = vi
      .fn()
      .mockImplementation(async (contexts: readonly { sku: string }[]) =>
        contexts.map(({ sku }) => ({ sku, definitions: [definition] })),
      );
    const service = new CommercialPrices(
      { readCandidates, readCandidatesBatch } as unknown as PricingRepository,
      { resolve },
    );

    const result = await service.batch(
      ['sku-a', 'sku-b', 'sku-a'],
      'RETAIL',
      at,
    );

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(readCandidates).not.toHaveBeenCalled();
    expect(readCandidatesBatch).toHaveBeenCalledOnce();
    expect(readCandidatesBatch).toHaveBeenCalledWith(
      [
        { sku: 'sku-a', productId: 'product', context: expect.any(Object) },
        { sku: 'sku-b', productId: 'product', context: expect.any(Object) },
      ],
      'RETAIL',
      at,
    );
    expect(result.items.map((item) => item.sku)).toEqual([
      'sku-a',
      'sku-b',
      'sku-a',
    ]);
  });

  it('omite contextos sin precio y falla ante un error de un SKU', async () => {
    const readCandidatesBatch = vi.fn().mockResolvedValue([]);
    const missing = new CommercialPrices(
      { readCandidatesBatch } as unknown as PricingRepository,
      { resolve: async () => null },
    );
    await expect(missing.batch(['missing'], undefined, at)).resolves.toEqual({
      items: [],
    });
    expect(readCandidatesBatch).toHaveBeenCalledWith([], null, at);

    const failed = new CommercialPrices(
      { readCandidatesBatch } as unknown as PricingRepository,
      {
        resolve: async (sku) => {
          if (sku === 'bad') throw new Error('upstream failure');
          return {
            sku,
            productId: 'product',
            isVariant: false,
            active: true,
            eligible: true,
          };
        },
      },
    );
    await expect(
      failed.batch(['good', 'bad'], undefined, at),
    ).rejects.toMatchObject({ status: 503 });
    expect(readCandidatesBatch).toHaveBeenCalledTimes(1);
  });

  it('conserva el GET individual cuando el adapter no declara capacidad batch', async () => {
    const resolveBatch = vi.fn();
    const resolve = vi.fn(async (sku: string) => ({
      sku,
      productId: 'product',
      isVariant: false,
      active: true,
      eligible: true,
    }));
    const readCandidatesBatch = vi.fn().mockResolvedValue([]);
    const service = new CommercialPrices(
      { readCandidatesBatch } as unknown as PricingRepository,
      { resolve, resolveBatch },
    );

    await service.batch(['sku-a', 'sku-b'], undefined, at);

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledWith(
      'sku-a',
      undefined,
      'consultarPrecios',
    );
    expect(resolveBatch).not.toHaveBeenCalled();
    expect(readCandidatesBatch).toHaveBeenCalledOnce();
  });

  it('no degrada a GET individual si el batch privado G7 falla', async () => {
    const resolve = vi.fn();
    const resolveBatch = vi
      .fn()
      .mockRejectedValue(new Error('G7 rechazó el batch'));
    const service = new CommercialPrices(
      { readCandidatesBatch: vi.fn() } as unknown as PricingRepository,
      {
        resolve,
        resolveBatch,
        batchMode: 'G7_AUTHENTICATED',
      },
    );

    await expect(service.batch(['sku-a'], undefined, at)).rejects.toMatchObject(
      {
        status: 503,
        code: 'SERVICIO_NO_DISPONIBLE',
      },
    );
    expect(resolveBatch).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('JWT técnico solo para operationIds comerciales autorizados', () => {
  const identity = new SignedUser();
  let guard: PricingReadGuard;
  beforeAll(async () => {
    await identity.start();
    guard = new PricingReadGuard({
      nodeEnv: 'test',
      port: 3002,
      databaseUrl: 'unused',
      databaseSsl: false,
      auth: { issuer: identity.issuer, jwksUrl: identity.issuer + '/jwks' },
    });
  });
  afterAll(() => identity.stop());
  const token = (extra: Record<string, unknown> = {}) =>
    identity.token({
      tipo: 'servicio',
      sub: 'modulo-marketplace',
      aud: ['api-productos'],
      scope: 'precios:leer',
      roles: undefined,
      jti: undefined,
      iat: undefined,
      ...extra,
    });
  it('admite claims mínimos de servicio y no exige roles humanos', async () => {
    await expect(guard.authorize(token(), true)).resolves.toMatchObject({
      sub: 'modulo-marketplace',
      tipo: 'servicio',
    });
  });
  it('no autoriza el token técnico para una consulta administrativa', async () => {
    await expect(guard.authorize(token(), false)).rejects.toMatchObject({
      status: 401,
    });
  });
  it('autoriza modulo-productos solo con precios:leer en lecturas comerciales', async () => {
    await expect(
      guard.authorize(token({ sub: 'modulo-productos' }), true),
    ).resolves.toMatchObject({ sub: 'modulo-productos', tipo: 'servicio' });
    await expect(
      guard.authorize(token({ sub: 'modulo-productos' }), false),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      guard.authorize(
        token({ sub: 'modulo-productos', scope: 'catalogo:leer' }),
        true,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
  it.each([
    [{ aud: 'another-api' }, 401],
    [{ scope: 'catalogo:leer' }, 403],
    [{ sub: 'modulo-ventas' }, 403],
    [{ exp: 1 }, 401],
    [{ iss: 'https://other.invalid' }, 401],
  ] as const)(
    'rechaza audiencia/scope/cliente/firma temporal inválidos: %j',
    async (extra, status) => {
      await expect(guard.authorize(token(extra), true)).rejects.toMatchObject({
        status,
      });
    },
  );
});

describe('G6-08: actualizar precio -> consultar vigencia histórica refleja nuevo precio', () => {
  it('persiste nueva vigencia via PricingMutations.update y CommercialPrices.sku(..., at, true) devuelve la vigencia correspondiente a cada instante', async () => {
    const { PricingMutations } =
      await import('../application/pricing-mutations.js');
    const { prices, priceValidities } =
      await import('../persistence/pricing.schema.js');

    const productId = randomUUID();
    const sku = 'SKU-HIST-G608';
    const tCreate = new Date('2026-01-01T00:00:00.000Z');
    const tBeforeUpdate = new Date('2026-01-15T00:00:00.000Z');
    const tUpdate = new Date('2026-02-01T00:00:00.000Z');
    const tAfterUpdate = new Date('2026-02-10T00:00:00.000Z');

    type StoredPrice = {
      id: string;
      productId: string | null;
      sku: string | null;
      channelId: string | null;
      priceVersion: bigint;
    };
    type StoredValidity = {
      id: string;
      priceId: string;
      precioRegular: string;
      precioOferta: string | null;
      currency: string;
      motivoCambio: string;
      usuarioId: string | null;
      validFrom: Date;
      validUntil: Date | null;
      priceVersion: bigint;
      isCancelled: boolean;
    };

    const storedPrices: StoredPrice[] = [];
    const storedValidities: StoredValidity[] = [];

    const tx = {
      execute: vi.fn(async () => ({ rows: [{ accepted: false }] })),
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn((_whereClause: unknown) => {
            if (table === prices) {
              return {
                for: vi.fn(async () => [...storedPrices]),
              };
            }
            if (table === priceValidities) {
              const targetPriceId = storedPrices[0]?.id;
              return Promise.resolve(
                storedValidities.filter((v) => v.priceId === targetPriceId),
              );
            }
            return Promise.resolve([]);
          }),
        })),
      })),
      insert: vi.fn((table: unknown) => ({
        values: vi.fn((vals: Record<string, unknown>) => {
          const runInsert = () => {
            if (table === prices) {
              const row: StoredPrice = {
                id: randomUUID(),
                productId: (vals.productId as string | null) ?? null,
                sku: (vals.sku as string | null) ?? null,
                channelId: (vals.channelId as string | null) ?? null,
                priceVersion: 1n,
              };
              storedPrices.push(row);
              return [row];
            }
            if (table === priceValidities) {
              const row: StoredValidity = {
                id: randomUUID(),
                priceId: String(vals.priceId),
                precioRegular: String(vals.precioRegular),
                precioOferta:
                  vals.precioOferta == null ? null : String(vals.precioOferta),
                currency: String(vals.currency),
                motivoCambio: String(vals.motivoCambio),
                usuarioId:
                  vals.usuarioId == null ? null : String(vals.usuarioId),
                validFrom: vals.validFrom as Date,
                validUntil: (vals.validUntil as Date | null) ?? null,
                priceVersion: vals.priceVersion as bigint,
                isCancelled: Boolean(vals.isCancelled),
              };
              storedValidities.push(row);
              return [row];
            }
            return [vals];
          };
          return {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(async () => runInsert()),
            })),
            returning: vi.fn(async () => runInsert()),
          };
        }),
      })),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((patch: Record<string, unknown>) => ({
          where: vi.fn((_whereClause: unknown) => {
            if (table === prices) {
              return {
                returning: vi.fn(async () => {
                  const row = storedPrices[0];
                  if (!row) return [];
                  row.priceVersion = patch.priceVersion as bigint;
                  return [row];
                }),
              };
            }
            if (table === priceValidities) {
              // Cerrar únicamente vigencias anteriores abiertas
              for (const v of storedValidities) {
                if (v.validUntil === null && patch.validUntil instanceof Date) {
                  v.validUntil = patch.validUntil;
                }
              }
              return Promise.resolve([]);
            }
            return Promise.resolve([]);
          }),
        })),
      })),
    };

    const repository = {
      transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      readCandidates: vi.fn(async () => {
        const header = storedPrices[0];
        if (!header) return [];
        return [
          {
            target: { productId, sku: null },
            channelId: header.channelId,
            priceVersion: header.priceVersion,
            validities: storedValidities.map((v) => ({ ...v })),
          },
        ];
      }),
    };

    const mutations = new PricingMutations(repository as never);
    const commercial = new CommercialPrices(repository as never, {
      resolve: vi.fn(async () => ({
        sku,
        productId,
        isVariant: false,
        active: true,
        eligible: true,
      })),
    });

    await mutations.update(
      { productId },
      null,
      {
        precioRegular: '15.00',
        accionPrecioOferta: 'CONSERVAR',
        currency: 'PEN',
        motivoCambio: 'Precio inicial',
        usuarioId: 'gestor-1',
      },
      0n,
      tCreate,
      [],
    );

    await mutations.update(
      { productId },
      null,
      {
        precioRegular: '24.90',
        accionPrecioOferta: 'CONSERVAR',
        currency: 'PEN',
        motivoCambio: 'Actualizacion de precio G6-08',
        usuarioId: 'gestor-1',
      },
      1n,
      tUpdate,
      [],
    );

    const historicalBefore = await commercial.sku(
      sku,
      undefined,
      tBeforeUpdate,
      true,
    );
    const historicalAfter = await commercial.sku(
      sku,
      undefined,
      tAfterUpdate,
      true,
    );
    expect(historicalBefore.precio_regular).toBe(15);
    expect(historicalAfter.precio_regular).toBe(24.9);
    expect(historicalAfter.valid_from).toBe(tUpdate.toISOString());
    expect(historicalAfter.price_version).toBe(2);
  });
});
