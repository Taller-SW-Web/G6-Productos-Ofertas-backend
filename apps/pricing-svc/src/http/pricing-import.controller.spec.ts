import type { Response } from 'express';
import { PricingImportController } from './pricing-import.controller.js';
import { PricingImports } from '../application/pricing-imports.js';
import { PricingWriteAuthorization } from './pricing-write.authorization.js';
import { PRICE_IMPORT_MAX_BYTES } from './pricing-import.csv.js';
import { PricingHttpError } from './pricing-http.error.js';

describe('PricingImportController (G6-09)', () => {
  const response = {
    getHeader: () => '11111111-1111-4111-8111-111111111111',
  } as unknown as Response;

  const validCsv = Buffer.from(
    'sku,channelId,priceVersion,precioRegular,accionPrecioOferta,precioOferta,moneda,motivoCambio\r\n' +
      'SKU-100,,1,99.90,ELIMINAR,,PEN,Ajuste de temporada\r\n',
    'utf8',
  );

  it('prevalida CSV válido con estado 200 y delega el buffer al servicio', async () => {
    const prevalidate = vi.fn().mockResolvedValue({
      valid: true,
      total_rows: 1,
      errors: [],
    });
    const controller = new PricingImportController(
      { prevalidate } as unknown as PricingImports,
      {} as PricingWriteAuthorization,
    );
    const result = await controller.prevalidate(
      { buffer: validCsv },
      {},
      response,
    );
    expect(result).toEqual({ valid: true, total_rows: 1, errors: [] });
    expect(prevalidate).toHaveBeenCalledExactlyOnceWith(
      validCsv,
      '11111111-1111-4111-8111-111111111111',
    );
  });

  it('admite importación con Idempotency-Key y allow_partial', async () => {
    const admit = vi.fn().mockResolvedValue({
      batch_id: '22222222-2222-4222-8222-222222222222',
      status: 'ACCEPTED',
    });
    const authorize = vi.fn().mockResolvedValue('actor-1');
    const controller = new PricingImportController(
      { admit } as unknown as PricingImports,
      { authorize } as unknown as PricingWriteAuthorization,
    );
    const result = await controller.create(
      { buffer: validCsv },
      { allow_partial: 'true' },
      'idem-pricing-001',
      'Bearer token',
      response,
    );
    expect(result).toMatchObject({ status: 'ACCEPTED' });
    expect(authorize).toHaveBeenCalledExactlyOnceWith(
      'crearImportacionPrecios',
      'Bearer token',
    );
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      validCsv,
      true,
      'idem-pricing-001',
      'actor-1',
      '11111111-1111-4111-8111-111111111111',
    );
  });

  it('rechaza archivos superiores a 1 MiB con 413 ARCHIVO_EXCEDE_LIMITE', async () => {
    const oversized = Buffer.alloc(PRICE_IMPORT_MAX_BYTES + 1, 0x61);
    const controller = new PricingImportController(
      { prevalidate: vi.fn(), admit: vi.fn() } as unknown as PricingImports,
      {
        authorize: vi.fn().mockResolvedValue('actor-1'),
      } as unknown as PricingWriteAuthorization,
    );
    await expect(
      Promise.resolve().then(() =>
        controller.prevalidate({ buffer: oversized }, {}, response),
      ),
    ).rejects.toMatchObject({
      status: 413,
      code: 'ARCHIVO_EXCEDE_LIMITE',
    });
    await expect(
      controller.create(
        { buffer: oversized },
        { allow_partial: 'false' },
        'idem-pricing-002',
        'Bearer token',
        response,
      ),
    ).rejects.toBeInstanceOf(PricingHttpError);
  });
});
