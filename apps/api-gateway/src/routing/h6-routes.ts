import type { ContractRoute } from './contract-route.js';

/** Operaciones HTTP incorporadas en el corte coordinado H6 (Docs PR #171). */
export const H6_ROUTES: readonly ContractRoute[] = [
  {
    method: 'POST',
    path: '/api/v1/productos/imagenes',
    operationId: 'subirImagenProducto',
    service: 'catalog-svc',
    security: ['userBearer'],
    role: 'GESTOR_COMERCIAL',
    introspection: false,
    headers: [
      { name: 'x-correlation-id', required: false },
      {
        name: 'idempotency-key',
        required: false,
        minLength: 1,
        maxLength: 128,
      },
    ],
    requestTypes: ['multipart/form-data'],
    responses: {
      '201': { types: ['application/json'], codes: [], headers: [] },
      '400': {
        types: ['application/problem+json'],
        codes: ['ARCHIVO_INVALIDO', 'VALIDACION'],
        headers: [],
      },
      '401': {
        types: ['application/problem+json'],
        codes: ['TOKEN_INVALIDO'],
        headers: [],
      },
      '403': {
        types: ['application/problem+json'],
        codes: ['SCOPE_INSUFICIENTE'],
        headers: [],
      },
      '409': {
        types: ['application/problem+json'],
        codes: ['IDEMPOTENCY_CONFLICT'],
        headers: [],
      },
      '413': {
        types: ['application/problem+json'],
        codes: ['ARCHIVO_EXCEDE_LIMITE'],
        headers: [],
      },
      '415': {
        types: ['application/problem+json'],
        codes: ['TIPO_ARCHIVO_NO_SOPORTADO'],
        headers: [],
      },
      '422': {
        types: ['application/problem+json'],
        codes: ['IMAGEN_INVALIDA'],
        headers: [],
      },
      '500': {
        types: ['application/problem+json'],
        codes: ['ERROR_INTERNO'],
        headers: [],
      },
      '503': {
        types: ['application/problem+json'],
        codes: ['SERVICIO_NO_DISPONIBLE'],
        headers: [],
      },
    },
  },
  {
    method: 'POST',
    path: '/api/v1/combos/{comboId}/reactivar',
    operationId: 'reactivarCombo',
    service: 'combos-svc',
    security: ['userBearer'],
    role: 'GESTOR_COMERCIAL',
    introspection: false,
    headers: [{ name: 'x-correlation-id', required: false }],
    requestTypes: ['application/json'],
    responses: {
      '200': { types: ['application/json'], codes: [], headers: [] },
      '400': {
        types: ['application/problem+json'],
        codes: ['VALIDACION'],
        headers: [],
      },
      '401': {
        types: ['application/problem+json'],
        codes: ['TOKEN_INVALIDO'],
        headers: [],
      },
      '403': {
        types: ['application/problem+json'],
        codes: ['SCOPE_INSUFICIENTE'],
        headers: [],
      },
      '404': {
        types: ['application/problem+json'],
        codes: ['COMBO_NO_ENCONTRADO'],
        headers: [],
      },
      '409': {
        types: ['application/problem+json'],
        codes: ['VERSION_CONFLICT'],
        headers: [],
      },
      '422': {
        types: ['application/problem+json'],
        codes: ['COMBO_COMPONENTES_INSUFICIENTES', 'SKU_INACTIVO'],
        headers: [],
      },
      '500': {
        types: ['application/problem+json'],
        codes: ['ERROR_INTERNO'],
        headers: [],
      },
      '503': {
        types: ['application/problem+json'],
        codes: ['SERVICIO_NO_DISPONIBLE'],
        headers: [],
      },
    },
  },
  {
    method: 'POST',
    path: '/api/v1/inventario/administracion/stock-inicial',
    operationId: 'registrarStockInicial',
    service: 'inventory-svc',
    security: ['userBearer'],
    role: 'GESTOR_COMERCIAL',
    introspection: false,
    headers: [
      { name: 'x-correlation-id', required: false },
      { name: 'idempotency-key', required: true, minLength: 36, maxLength: 36 },
    ],
    requestTypes: ['application/json'],
    responses: {
      '200': { types: ['application/json'], codes: [], headers: [] },
      '400': {
        types: ['application/problem+json'],
        codes: ['VALIDACION'],
        headers: [],
      },
      '401': {
        types: ['application/problem+json'],
        codes: ['TOKEN_INVALIDO'],
        headers: [],
      },
      '403': {
        types: ['application/problem+json'],
        codes: ['SCOPE_INSUFICIENTE'],
        headers: [],
      },
      '409': {
        types: ['application/problem+json'],
        codes: ['IDEMPOTENCY_CONFLICT', 'STOCK_INICIAL_YA_REGISTRADO'],
        headers: [],
      },
      '404': {
        types: ['application/problem+json'],
        codes: ['SKU_NO_ENCONTRADO'],
        headers: [],
      },
      '422': {
        types: ['application/problem+json'],
        codes: [
          'PRODUCTO_NO_BORRADOR',
          'SKU_NO_PREPARADO',
          'SKU_NO_ELEGIBLE_STOCK_INICIAL',
          'UBICACION_NO_ENCONTRADA',
        ],
        headers: [],
      },
      '429': {
        types: ['application/problem+json'],
        codes: ['RATE_LIMIT_EXCEDIDO'],
        headers: [],
      },
      '500': {
        types: ['application/problem+json'],
        codes: ['ERROR_INTERNO'],
        headers: [],
      },
      '503': {
        types: ['application/problem+json'],
        codes: ['SERVICIO_NO_DISPONIBLE'],
        headers: [],
      },
    },
  },
  {
    method: 'POST',
    path: '/api/v1/inventario/administracion/ajustes-stock',
    operationId: 'ajustarStockManual',
    service: 'inventory-svc',
    security: ['userBearer'],
    role: 'GESTOR_COMERCIAL',
    introspection: false,
    headers: [
      { name: 'x-correlation-id', required: false },
      { name: 'idempotency-key', required: true, minLength: 36, maxLength: 36 },
    ],
    requestTypes: ['application/json'],
    responses: {
      '200': { types: ['application/json'], codes: [], headers: [] },
      '400': {
        types: ['application/problem+json'],
        codes: ['VALIDACION'],
        headers: [],
      },
      '401': {
        types: ['application/problem+json'],
        codes: ['TOKEN_INVALIDO'],
        headers: [],
      },
      '403': {
        types: ['application/problem+json'],
        codes: ['SCOPE_INSUFICIENTE'],
        headers: [],
      },
      '404': {
        types: ['application/problem+json'],
        codes: ['SKU_NO_ENCONTRADO'],
        headers: [],
      },
      '409': {
        types: ['application/problem+json'],
        codes: ['VERSION_STALE', 'IDEMPOTENCY_CONFLICT'],
        headers: [],
      },
      '422': {
        types: ['application/problem+json'],
        codes: [
          'TARGET_BELOW_COMMITTED_UNITS',
          'UBICACION_NO_ENCONTRADA',
          'SKU_NO_ELEGIBLE_AJUSTE',
          'AJUSTE_SIN_CAMBIOS',
        ],
        headers: [],
      },
      '429': {
        types: ['application/problem+json'],
        codes: ['RATE_LIMIT_EXCEDIDO'],
        headers: [],
      },
      '500': {
        types: ['application/problem+json'],
        codes: ['ERROR_INTERNO'],
        headers: [],
      },
      '503': {
        types: ['application/problem+json'],
        codes: ['SERVICIO_NO_DISPONIBLE'],
        headers: [],
      },
    },
  },
];

/** Extensiones de códigos Problem H6 aplicadas en runtime sin alterar CONTRACT_ROUTES H5 congelado. */
export const H6_RUNTIME_RESPONSE_CODE_EXTENSIONS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  crearExportacionAuditoriaPrecios: { '503': ['EXPORTACION_NO_ADMITIDA'] },
  crearProducto: { '422': ['IMAGEN_INVALIDA'] },
  actualizarProducto: { '422': ['IMAGEN_INVALIDA'] },
  crearVariante: { '422': ['IMAGEN_INVALIDA'] },
  actualizarVariante: { '422': ['IMAGEN_INVALIDA'] },
  crearCaracteristica: { '422': ['VALOR_LISTA_LIMITE_EXCEDIDO'] },
  actualizarCaracteristica: { '422': ['VALOR_LISTA_LIMITE_EXCEDIDO'] },
};
