import { CONTRACT_ROUTES } from './contract-routes.js';
import { matchContractRoute } from './gateway-proxy.js';
import { gatewayProblem, sendGatewayProblem } from './gateway-problem.js';

describe('Gateway and provider problem boundaries (H-01)', () => {
  it('P0-01 conserva rechazo de preadmisión de Audit exclusivamente en su operación', () => {
    const audit = matchContractRoute(
      'POST',
      '/api/v1/auditoria-precios/exportaciones',
    )!;
    expect(
      gatewayProblem(audit, 503, 'EXPORTACION_NO_ADMITIDA', 'provider'),
    ).toEqual({ status: 503, code: 'EXPORTACION_NO_ADMITIDA' });
    expect(
      gatewayProblem(audit, 503, 'EXPORTACION_NO_ADMITIDA', 'gateway'),
    ).toEqual({ status: 500, code: 'ERROR_INTERNO' });
    const read = matchContractRoute(
      'GET',
      '/api/v1/auditoria-precios/exportaciones/job',
    )!;
    expect(
      gatewayProblem(read, 503, 'EXPORTACION_NO_ADMITIDA', 'provider'),
    ).toEqual({ status: 500, code: 'ERROR_INTERNO' });
  });
  const commercialCheck = CONTRACT_ROUTES.find(
    (route) => route.operationId === 'verificarCantidadComercial',
  )!;
  const inventoryOperation = CONTRACT_ROUTES.find(
    (route) => route.operationId === 'consultarOperacionInventario',
  )!;
  const seo = CONTRACT_ROUTES.find(
    (route) => route.operationId === 'obtenerSeoPorSlug',
  )!;
  it.each([
    [400, 'VALIDACION'],
    [401, 'TOKEN_INVALIDO'],
    [403, 'SCOPE_INSUFICIENTE'],
    [503, 'SERVICIO_NO_DISPONIBLE'],
  ] as const)(
    'preserves local %s %s independently of provider status declarations',
    (status, code) => {
      expect(gatewayProblem(seo, status, code, 'gateway')).toEqual({
        status,
        code,
      });
    },
  );
  it('does not expand the provider contract or trust arbitrary local codes', () => {
    expect(seo.responses['418']).toBeUndefined();
    expect(gatewayProblem(seo, 418, 'UNLISTED_CODE', 'provider')).toEqual({
      status: 500,
      code: 'ERROR_INTERNO',
    });
    expect(
      gatewayProblem(seo, 400, 'PRIVATE_UPSTREAM_SECRET', 'gateway'),
    ).toEqual({ status: 500, code: 'ERROR_INTERNO' });
  });

  it('forwards the versioned pre-admission proof exclusively for export creation', () => {
    const routes = [
      'crearExportacionGeneralProductos',
      'verificarCantidadComercial',
    ].map((id) => CONTRACT_ROUTES.find((route) => route.operationId === id)!);
    const type = '/errores/bulk-exportacion-no-admitida/v1';
    for (const [route, source, upstreamType, preserved] of [
      [routes[0]!, 'provider', type, true],
      [routes[0]!, 'provider', undefined, false],
      [routes[0]!, 'gateway', type, false],
      [routes[1]!, 'provider', type, false],
    ] as const) {
      const response = {
        status: vi.fn().mockReturnThis(),
        type: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
      sendGatewayProblem(
        response as never,
        route,
        503,
        'SERVICIO_NO_DISPONIBLE',
        'corr',
        source,
        upstreamType,
      );
      expect(response.json.mock.calls[0]?.[0].type === type).toBe(preserved);
    }
  });

  it('preserves the declared inventory operation missing result', () => {
    expect(inventoryOperation.responses['404']?.codes).toContain(
      'OPERACION_INVENTARIO_NO_ENCONTRADA',
    );
    expect(
      gatewayProblem(
        inventoryOperation,
        404,
        'OPERACION_INVENTARIO_NO_ENCONTRADA',
        'provider',
      ),
    ).toEqual({ status: 404, code: 'OPERACION_INVENTARIO_NO_ENCONTRADA' });
    expect(
      gatewayProblem(
        inventoryOperation,
        404,
        'UNLISTED_PROVIDER_CODE',
        'provider',
      ),
    ).toEqual({ status: 500, code: 'ERROR_INTERNO' });
  });
  it('accepts only the declared provider import error pair (H-02)', () => {
    const upload = CONTRACT_ROUTES.find(
      (route) => route.operationId === 'crearImportacionGeneralProductos',
    )!;
    expect(
      gatewayProblem(upload, 413, 'ARCHIVO_EXCEDE_LIMITE', 'provider'),
    ).toEqual({ status: 413, code: 'ARCHIVO_EXCEDE_LIMITE' });
    expect(gatewayProblem(upload, 413, 'VALIDACION', 'provider')).toEqual({
      status: 500,
      code: 'ERROR_INTERNO',
    });
  });

  it.each([
    [400, 'VALIDACION'],
    [401, 'TOKEN_INVALIDO'],
    [403, 'SCOPE_INSUFICIENTE'],
    [422, 'CONTEXTO_ABASTECIMIENTO_INVALIDO'],
    [429, 'RATE_LIMIT_EXCEDIDO'],
    [500, 'ERROR_INTERNO'],
    [503, 'SERVICIO_NO_DISPONIBLE'],
  ] as const)(
    'preserves declared commercial verification provider pair %s %s',
    (status, code) => {
      expect(commercialCheck.responses[String(status)]?.codes).toContain(code);
      expect(gatewayProblem(commercialCheck, status, code, 'provider')).toEqual(
        {
          status,
          code,
        },
      );
    },
  );

  it.each([
    [400, 'TOKEN_INVALIDO'],
    [401, 'VALIDACION'],
    [403, 'CONTEXTO_ABASTECIMIENTO_INVALIDO'],
    [422, 'SCOPE_INSUFICIENTE'],
    [429, 'SERVICIO_NO_DISPONIBLE'],
    [500, 'RATE_LIMIT_EXCEDIDO'],
    [503, 'ERROR_INTERNO'],
    [418, 'CONTEXTO_ABASTECIMIENTO_INVALIDO'],
  ] as const)('rejects undeclared provider pair %s %s', (status, code) => {
    expect(gatewayProblem(commercialCheck, status, code, 'provider')).toEqual({
      status: 500,
      code: 'ERROR_INTERNO',
    });
  });
});
