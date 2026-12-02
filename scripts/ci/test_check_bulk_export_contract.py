import copy
import importlib.util
import tempfile
import unittest
from pathlib import Path
import yaml

spec = importlib.util.spec_from_file_location('check_bulk_export_contract', Path(__file__).with_name('check-bulk-export-contract.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

VALID_GATEWAY_ROUTES = """import { ContractRoute } from './contract-route.js';
export const CONTRACT_ROUTES: readonly ContractRoute[] = [
  {
    method: 'POST',
    path: '/api/v1/carga-masiva/productos/exportaciones',
    operationId: 'crearExportacionGeneralProductos',
    service: 'bulk-svc',
    security: ['userBearer'],
    introspection: false,
    headers: [{ name: 'x-correlation-id', required: false }],
    requestTypes: ['application/json'],
    responses: {
      '202': { types: ['application/json'], codes: [], headers: [] },
      '409': { types: ['application/problem+json'], codes: ['IDEMPOTENCY_CONFLICT'], headers: [] },
    },
  },
  {
    method: 'GET',
    path: '/api/v1/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}',
    operationId: 'conciliarExportacionGeneralPorCorrelacion',
    service: 'bulk-svc',
    security: ['userBearer'],
    introspection: false,
    headers: [{ name: 'x-correlation-id', required: false }],
    requestTypes: [],
    responses: {
      '200': { types: ['application/json'], codes: [], headers: ['cache-control'] },
      '400': { types: ['application/problem+json'], codes: ['VALIDACION'], headers: [] },
      '401': { types: ['application/problem+json'], codes: ['TOKEN_INVALIDO'], headers: [] },
      '403': { types: ['application/problem+json'], codes: ['SCOPE_INSUFICIENTE'], headers: [] },
      '404': { types: ['application/problem+json'], codes: ['LOTE_NO_ENCONTRADO'], headers: [] },
      '503': { types: ['application/problem+json'], codes: ['SERVICIO_NO_DISPONIBLE'], headers: [] },
    },
  },
];
"""


class BulkExportContractTests(unittest.TestCase):
    def setUp(self):
        self.openapi = {
            'paths': {
                '/carga-masiva/productos/exportaciones': {
                    'post': {
                        'operationId': 'crearExportacionGeneralProductos',
                        'security': [{'userBearer': []}],
                        'parameters': [{'$ref': '#/components/parameters/CorrelationId'}],
                        'responses': {'202': {}, '409': {}},
                        'x-error-codes': {'409': ['IDEMPOTENCY_CONFLICT']},
                    },
                },
                '/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}': {
                    'get': {
                        'operationId': 'conciliarExportacionGeneralPorCorrelacion',
                        'x-contract-status': 'APPROVED_G6',
                        'x-g6-approval-status': 'APPROVED_G6',
                        'security': [{'userBearer': []}],
                        'parameters': [{'$ref': '#/components/parameters/CorrelationId'}],
                        'responses': {
                            '200': {'headers': {'Cache-Control': {'schema': {'const': 'private, no-store'}}}},
                            '400': {},
                            '401': {},
                            '403': {},
                            '404': {},
                            '503': {},
                        },
                        'x-error-codes': {
                            '400': ['VALIDACION'],
                            '401': ['TOKEN_INVALIDO'],
                            '403': ['SCOPE_INSUFICIENTE'],
                            '404': ['LOTE_NO_ENCONTRADO'],
                            '503': ['SERVICIO_NO_DISPONIBLE'],
                        },
                    },
                },
            },
        }

    def test_validates_homologated_bulk_export_correlation_and_gateway(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            openapi_file = root / 'docs' / 'contratos' / 'http' / 'openapi.yaml'
            openapi_file.parent.mkdir(parents=True, exist_ok=True)
            openapi_file.write_text(yaml.safe_dump(self.openapi), encoding='utf-8')
            routes_file = root / 'contract-routes.ts'
            routes_file.write_text(VALID_GATEWAY_ROUTES, encoding='utf-8')

            result = module.validate_bulk_export_contract(root / 'docs', routes_file)
            self.assertEqual(result['getOperationId'], 'conciliarExportacionGeneralPorCorrelacion')
            self.assertEqual(result['postConflictCodes'], ['IDEMPOTENCY_CONFLICT'])
            self.assertEqual(result['gatewayValidation'], 'STRICT_PASS')
            self.assertTrue(result['gatewayCorrelationRegistered'])
            self.assertTrue(result['gatewayPostConflictRegistered'])

    def test_rejects_unapproved_missing_header_or_missing_409_in_openapi(self):
        broken_status = copy.deepcopy(self.openapi)
        broken_status['paths']['/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}']['get']['x-contract-status'] = 'PROPOSED_G6'
        with self.assertRaisesRegex(ValueError, 'APPROVED_G6'):
            module.validate_bulk_export_openapi(broken_status)

        broken_post = copy.deepcopy(self.openapi)
        del broken_post['paths']['/carga-masiva/productos/exportaciones']['post']['responses']['409']
        with self.assertRaisesRegex(ValueError, '409'):
            module.validate_bulk_export_openapi(broken_post)

        broken_cache = copy.deepcopy(self.openapi)
        broken_cache['paths']['/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}']['get']['responses']['200']['headers']['Cache-Control']['schema']['const'] = 'no-store'
        with self.assertRaisesRegex(ValueError, 'Cache-Control'):
            module.validate_bulk_export_openapi(broken_cache)

        broken_param = copy.deepcopy(self.openapi)
        broken_param['paths']['/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}']['get']['parameters'] = []
        with self.assertRaisesRegex(ValueError, 'X-Correlation-Id'):
            module.validate_bulk_export_openapi(broken_param)

    def test_fails_closed_when_gateway_file_route_409_or_controls_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            openapi_file = root / 'docs' / 'contratos' / 'http' / 'openapi.yaml'
            openapi_file.parent.mkdir(parents=True, exist_ok=True)
            openapi_file.write_text(yaml.safe_dump(self.openapi), encoding='utf-8')
            missing_routes = root / 'nonexistent-contract-routes.ts'

            with self.assertRaises(FileNotFoundError):
                module.validate_bulk_export_contract(root / 'docs', missing_routes)

            routes_file = root / 'contract-routes.ts'

            routes_file.write_text(VALID_GATEWAY_ROUTES.replace("operationId: 'conciliarExportacionGeneralPorCorrelacion'", "operationId: 'otro'"), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'conciliarExportacionGeneralPorCorrelacion'):
                module.validate_gateway_routes(routes_file)

            routes_file.write_text(VALID_GATEWAY_ROUTES.replace('IDEMPOTENCY_CONFLICT', 'OTHER_CONFLICT'), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'IDEMPOTENCY_CONFLICT'):
                module.validate_gateway_routes(routes_file)

            routes_file.write_text(VALID_GATEWAY_ROUTES.replace("'cache-control'", "'x-other'"), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'cache-control'):
                module.validate_gateway_routes(routes_file)

            routes_file.write_text(VALID_GATEWAY_ROUTES.replace("security: ['userBearer']", "security: ['public']", 2), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'userBearer'):
                module.validate_gateway_routes(routes_file)

            routes_file.write_text(VALID_GATEWAY_ROUTES.replace('LOTE_NO_ENCONTRADO', 'OTRO_ERROR'), encoding='utf-8')
            with self.assertRaisesRegex(ValueError, 'LOTE_NO_ENCONTRADO'):
                module.validate_gateway_routes(routes_file)


if __name__ == '__main__':
    unittest.main()
