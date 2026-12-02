"""Valida el contrato homologado de conciliación de exportaciones Bulk (H6) en OpenAPI y Gateway."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
import yaml

EXPECTED_GET_ERRORS = {
    '400': ['VALIDACION'],
    '401': ['TOKEN_INVALIDO'],
    '403': ['SCOPE_INSUFICIENTE'],
    '404': ['LOTE_NO_ENCONTRADO'],
    '503': ['SERVICIO_NO_DISPONIBLE'],
}


def _has_correlation_header_param(op: dict) -> bool:
    for param in op.get('parameters', []) or []:
        if not isinstance(param, dict):
            continue
        if param.get('$ref') == '#/components/parameters/CorrelationId':
            return True
        if param.get('in') == 'header' and str(param.get('name', '')).lower() == 'x-correlation-id':
            return True
    return False


def validate_bulk_export_openapi(openapi: dict) -> dict:
    """Valida POST 409 y GET por correlación (seguridad, cache-control y códigos) en OpenAPI."""
    paths = openapi.get('paths', {})
    post_op = paths.get('/carga-masiva/productos/exportaciones', {}).get('post')
    if not isinstance(post_op, dict) or post_op.get('operationId') != 'crearExportacionGeneralProductos':
        raise ValueError('Falta POST /carga-masiva/productos/exportaciones (crearExportacionGeneralProductos)')
    if post_op.get('security') != [{'userBearer': []}]:
        raise ValueError('Seguridad inválida en crearExportacionGeneralProductos')
    if not _has_correlation_header_param(post_op):
        raise ValueError('Falta parámetro X-Correlation-Id en crearExportacionGeneralProductos')
    post_responses = post_op.get('responses', {})
    if '409' not in post_responses:
        raise ValueError('Falta respuesta 409 en crearExportacionGeneralProductos')
    if post_op.get('x-error-codes', {}).get('409') != ['IDEMPOTENCY_CONFLICT']:
        raise ValueError('Falta x-error-codes 409 IDEMPOTENCY_CONFLICT en crearExportacionGeneralProductos')

    get_op = paths.get('/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}', {}).get('get')
    if not isinstance(get_op, dict) or get_op.get('operationId') != 'conciliarExportacionGeneralPorCorrelacion':
        raise ValueError('Falta GET /carga-masiva/productos/exportaciones/por-correlacion/{correlationId}')
    if get_op.get('x-contract-status') != 'APPROVED_G6' or get_op.get('x-g6-approval-status') != 'APPROVED_G6':
        raise ValueError('Falta estado de aprobación G6 (APPROVED_G6) en conciliarExportacionGeneralPorCorrelacion')
    if get_op.get('security') != [{'userBearer': []}]:
        raise ValueError('Seguridad inválida en conciliarExportacionGeneralPorCorrelacion')
    if not _has_correlation_header_param(get_op):
        raise ValueError('Falta parámetro X-Correlation-Id en conciliarExportacionGeneralPorCorrelacion')

    responses = get_op.get('responses', {})
    cache_schema = responses.get('200', {}).get('headers', {}).get('Cache-Control', {}).get('schema', {})
    if cache_schema.get('const') != 'private, no-store':
        raise ValueError('Falta header Cache-Control private, no-store en 200 de conciliarExportacionGeneralPorCorrelacion')

    if get_op.get('x-error-codes') != EXPECTED_GET_ERRORS:
        raise ValueError(f"Códigos de error inesperados en conciliarExportacionGeneralPorCorrelacion: {get_op.get('x-error-codes')}")
    for status in ('200', *EXPECTED_GET_ERRORS.keys()):
        if status not in responses:
            raise ValueError(f'Falta respuesta {status} en conciliarExportacionGeneralPorCorrelacion')

    return {
        'postOperationId': post_op['operationId'],
        'postConflictCodes': post_op['x-error-codes']['409'],
        'getOperationId': get_op['operationId'],
        'approvalStatus': get_op['x-g6-approval-status'],
        'cacheControl': cache_schema['const'],
        'errorCodes': EXPECTED_GET_ERRORS,
    }


def _find_route_block(text: str, operation_id: str) -> str:
    blocks = re.split(r'(?=\n\s*\{)', text)
    marker = f"operationId: '{operation_id}'"
    for block in blocks:
        if marker in block:
            return block
    return ''


def validate_gateway_routes(contract_routes_path: Path) -> dict:
    """Valida de manera fail-closed que contract-routes.ts registre POST 409 y GET por correlación."""
    if not contract_routes_path.is_file():
        raise FileNotFoundError(f'Falta archivo de rutas Gateway requerido: {contract_routes_path}')

    text = contract_routes_path.read_text(encoding='utf-8')
    post_block = _find_route_block(text, 'crearExportacionGeneralProductos')
    if not post_block:
        raise ValueError('Falta ruta Gateway crearExportacionGeneralProductos')
    for expected in (
        "method: 'POST'",
        "path: '/api/v1/carga-masiva/productos/exportaciones'",
        "security: ['userBearer']",
        "name: 'x-correlation-id'",
        "'409':",
        'IDEMPOTENCY_CONFLICT',
    ):
        if expected not in post_block:
            raise ValueError(f'Ruta Gateway crearExportacionGeneralProductos incompleta: falta {expected}')

    get_block = _find_route_block(text, 'conciliarExportacionGeneralPorCorrelacion')
    if not get_block:
        raise ValueError('Falta ruta Gateway conciliarExportacionGeneralPorCorrelacion')
    for expected in (
        "method: 'GET'",
        "path: '/api/v1/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}'",
        "security: ['userBearer']",
        "name: 'x-correlation-id'",
        "'200':",
        "'cache-control'",
        "'400':",
        'VALIDACION',
        "'401':",
        'TOKEN_INVALIDO',
        "'403':",
        'SCOPE_INSUFICIENTE',
        "'404':",
        'LOTE_NO_ENCONTRADO',
        "'503':",
        'SERVICIO_NO_DISPONIBLE',
    ):
        if expected not in get_block:
            raise ValueError(f'Ruta Gateway conciliarExportacionGeneralPorCorrelacion incompleta: falta {expected}')

    return {
        'gatewayValidation': 'STRICT_PASS',
        'gatewayCorrelationRegistered': True,
        'gatewayPostConflictRegistered': True,
    }


def validate_bulk_export_contract(
    docs_path: Path,
    contract_routes_path: Path,
    *,
    openapi_only: bool = False,
) -> dict:
    """Ejecuta validación contractual completa (OpenAPI + Gateway por defecto)."""
    openapi_path = docs_path / 'contratos/http/openapi.yaml'
    if not openapi_path.is_file():
        raise FileNotFoundError(f'Falta OpenAPI en Docs: {openapi_path}')
    openapi = yaml.safe_load(openapi_path.read_text(encoding='utf-8'))
    summary = validate_bulk_export_openapi(openapi)
    if openapi_only:
        summary['gatewayValidation'] = 'SKIPPED_EXPLICIT_OPENAPI_ONLY'
        return summary
    summary.update(validate_gateway_routes(contract_routes_path))
    return summary


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('docs', type=Path)
    parser.add_argument('--contract-routes', type=Path, default=Path('apps/api-gateway/src/routing/contract-routes.ts'))
    parser.add_argument('--openapi-only', action='store_true', help='Omitir explícitamente verificación Gateway cuando PR #323 aún no está integrado.')
    args = parser.parse_args()
    result = validate_bulk_export_contract(
        args.docs,
        args.contract_routes,
        openapi_only=args.openapi_only,
    )
    print(json.dumps(result, sort_keys=True))
