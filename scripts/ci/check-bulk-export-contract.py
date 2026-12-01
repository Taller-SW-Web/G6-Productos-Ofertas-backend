"""Valida el contrato homologado de conciliación de exportaciones Bulk (H6) en OpenAPI y Gateway."""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
import yaml


def validate_bulk_export_openapi(openapi: dict) -> dict:
    paths = openapi.get('paths', {})
    post_op = paths.get('/carga-masiva/productos/exportaciones', {}).get('post')
    if not isinstance(post_op, dict) or post_op.get('operationId') != 'crearExportacionGeneralProductos':
        raise ValueError('Falta POST /carga-masiva/productos/exportaciones (crearExportacionGeneralProductos)')
    if post_op.get('security') != [{'userBearer': []}]:
        raise ValueError('Seguridad inválida en crearExportacionGeneralProductos')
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

    responses = get_op.get('responses', {})
    cache_schema = responses.get('200', {}).get('headers', {}).get('Cache-Control', {}).get('schema', {})
    if cache_schema.get('const') != 'private, no-store':
        raise ValueError('Falta header Cache-Control private, no-store en 200 de conciliarExportacionGeneralPorCorrelacion')

    expected_codes = {
        '400': ['VALIDACION'],
        '401': ['TOKEN_INVALIDO'],
        '403': ['SCOPE_INSUFICIENTE'],
        '404': ['LOTE_NO_ENCONTRADO'],
        '503': ['SERVICIO_NO_DISPONIBLE'],
    }
    if get_op.get('x-error-codes') != expected_codes:
        raise ValueError(f"Códigos de error inesperados en conciliarExportacionGeneralPorCorrelacion: {get_op.get('x-error-codes')}")
    for status in ('200', *expected_codes.keys()):
        if status not in responses:
            raise ValueError(f'Falta respuesta {status} en conciliarExportacionGeneralPorCorrelacion')

    return {
        'postOperationId': post_op['operationId'],
        'postConflictCodes': post_op['x-error-codes']['409'],
        'getOperationId': get_op['operationId'],
        'approvalStatus': get_op['x-g6-approval-status'],
        'cacheControl': cache_schema['const'],
        'errorCodes': expected_codes,
    }


def _find_route_block(text: str, operation_id: str) -> str:
    blocks = re.split(r'(?=\n  \{)', text)
    marker = f"operationId: '{operation_id}'"
    for block in blocks:
        if marker in block:
            return block
    return ''


def validate_gateway_routes_if_present(contract_routes_path: Path) -> dict:
    text = contract_routes_path.read_text(encoding='utf-8')
    has_reconcile = "operationId: 'conciliarExportacionGeneralPorCorrelacion'" in text
    post_block = _find_route_block(text, 'crearExportacionGeneralProductos')
    has_post_conflict = bool(post_block and "'409':" in post_block and 'IDEMPOTENCY_CONFLICT' in post_block)

    if has_reconcile:
        block = _find_route_block(text, 'conciliarExportacionGeneralPorCorrelacion')
        for expected in (
            "method: 'GET'",
            '/api/v1/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}',
            "security: ['userBearer']",
            "'cache-control'",
            'VALIDACION',
            'TOKEN_INVALIDO',
            'SCOPE_INSUFICIENTE',
            'LOTE_NO_ENCONTRADO',
            'SERVICIO_NO_DISPONIBLE',
        ):
            if expected not in block:
                raise ValueError(f'Ruta Gateway conciliarExportacionGeneralPorCorrelacion incompleta: falta {expected}')
        if not has_post_conflict:
            raise ValueError('Ruta Gateway crearExportacionGeneralProductos sin 409 IDEMPOTENCY_CONFLICT')

    return {
        'gatewayCorrelationRegistered': has_reconcile,
        'gatewayPostConflictRegistered': has_post_conflict,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('docs', type=Path)
    parser.add_argument('--contract-routes', type=Path, default=Path('apps/api-gateway/src/routing/contract-routes.ts'))
    args = parser.parse_args()
    openapi = yaml.safe_load((args.docs / 'contratos/http/openapi.yaml').read_text(encoding='utf-8'))
    summary = {
        **validate_bulk_export_openapi(openapi),
        **(validate_gateway_routes_if_present(args.contract_routes) if args.contract_routes.is_file() else {}),
    }
    print(json.dumps(summary, sort_keys=True))
