import copy
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('check_bulk_export_contract', Path(__file__).with_name('check-bulk-export-contract.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BulkExportContractTests(unittest.TestCase):
    def setUp(self):
        self.openapi = {
            'paths': {
                '/carga-masiva/productos/exportaciones': {
                    'post': {
                        'operationId': 'crearExportacionGeneralProductos',
                        'security': [{'userBearer': []}],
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

    def test_validates_homologated_bulk_export_correlation(self):
        result = module.validate_bulk_export_openapi(self.openapi)
        self.assertEqual(result['getOperationId'], 'conciliarExportacionGeneralPorCorrelacion')
        self.assertEqual(result['postConflictCodes'], ['IDEMPOTENCY_CONFLICT'])

    def test_rejects_unapproved_or_missing_409(self):
        broken = copy.deepcopy(self.openapi)
        broken['paths']['/carga-masiva/productos/exportaciones/por-correlacion/{correlationId}']['get']['x-contract-status'] = 'PROPOSED_G6'
        with self.assertRaisesRegex(ValueError, 'APPROVED_G6'):
            module.validate_bulk_export_openapi(broken)

        broken_post = copy.deepcopy(self.openapi)
        del broken_post['paths']['/carga-masiva/productos/exportaciones']['post']['responses']['409']
        with self.assertRaisesRegex(ValueError, '409'):
            module.validate_bulk_export_openapi(broken_post)


if __name__ == '__main__':
    unittest.main()
