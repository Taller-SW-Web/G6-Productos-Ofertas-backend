import { describe, expect, it, vi } from 'vitest';
import type { ArgumentsHost } from '@nestjs/common';
import { logFields } from '@g6/observability';
import { PriceRuleError, type PriceErrorCode } from '../domain/price.js';
import { PricingHttpFilter } from './pricing-http.error.js';
import { PricingPersistenceError } from '../persistence/persistence.error.js';

vi.mock('@g6/observability', () => ({ logFields: vi.fn(() => ({})) }));

describe('Estados HTTP contractuales de Pricing', () => {
  it.each<[PriceErrorCode, number]>([
    ['PRECIO_INVALIDO', 422],
    ['OFERTA_INVALIDA', 422],
    ['ACCION_OFERTA_INVALIDA', 422],
    ['SCOPE_PRECIO_INVALIDO', 422],
    ['VALIDACION', 400],
    ['MOTIVO_CAMBIO_REQUERIDO', 400],
    ['PRECIO_NO_ENCONTRADO', 404],
    ['VERSION_CONFLICT', 409],
    ['VIGENCIA_SUPERPUESTA', 409],
    ['IDEMPOTENCY_CONFLICT', 409],
  ])('%s devuelve %s conservando Problem Details', (code, status) => {
    const correlation = '74ed2f19-7e70-4915-a6f6-bbc691b82587';
    const response = {
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      json: vi.fn(),
      getHeader: vi.fn().mockReturnValue(correlation),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    new PricingHttpFilter().catch(new PriceRuleError(code), host);
    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.type).toHaveBeenCalledWith('application/problem+json');
    expect(response.json).toHaveBeenCalledWith({
      title: code,
      status,
      code,
      correlationId: correlation,
    });
  });

  it('registra diagnóstico PostgreSQL sanitizado y mantiene el 503 contractual genérico', () => {
    const response = {
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      json: vi.fn(),
      getHeader: vi
        .fn()
        .mockReturnValue('74ed2f19-7e70-4915-a6f6-bbc691b82587'),
    };
    const host = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({
          method: 'GET',
          route: { path: '/api/v1/precios' },
        }),
      }),
    } as unknown as ArgumentsHost;
    new PricingHttpFilter().catch(new PricingPersistenceError('53300'), host);
    expect(logFields).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({
        eventName: 'pricing.http.failure',
        status: 503,
        failureOrigin: 'postgresql',
        failureCategory: 'pool_exhausted',
        sqlState: '53300',
      }),
    );
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('53300');
  });
});
