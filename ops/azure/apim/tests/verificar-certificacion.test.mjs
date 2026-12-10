import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { verifyCertification } from './verificar-certificacion.mjs';

const correlation = '12345678-9012-4567-8901-234567890123';
const traceId = correlation.replaceAll('-', '');
const capturedAtUtc = '2026-12-10T22:00:00.000Z';
const stagedAtUtc = '2026-12-10T21:55:00.000Z';
const requestTime = '2026-12-10T21:59:00.000Z';
const gatewayDigest = 'sha256:' + 'd'.repeat(64);
const operation = {
  operationId: 'authRead', apimOperationId: 'authread', path: '/data/{id}',
  method: 'GET', authSchemes: ['userBearer'], allowedClients: [],
};
const manifest = {
  operationSetSha256: 'b'.repeat(64), operations: [operation], privateOperations: [],
};
const observation = {
  operationId: operation.operationId, probe: 'operation', actor: 'userBearer', path: '/api/v1;rev=2/data/42',
  method: 'GET', requestedAtUtc: requestTime, status: 200, traceId, correlation, result: 'PASS',
};
const receipt = {
  revision: '2', operationSetSha256: manifest.operationSetSha256, gatewayDigest, capturedAtUtc,
  environment: 'azure-chile', observations: [observation],
  operations: [{ operationId: 'authRead', actors: ['userBearer'], result: 'PASS' }],
  controls: { telemetry: { result: 'PASS', evidenceRef: 'arbitrary' } },
};
const state = { stagedAtUtc, operationSetSha256: manifest.operationSetSha256, gatewayDigest };
const options = {
  releaseRevision: '2', expectedGatewayDigest: gatewayDigest,
  gatewayBackendUrl: 'https://gateway.example.com/api/v1', corsAllowedOrigins: [],
};

function verify(logs, proof = receipt) {
  return verifyCertification(manifest, proof, state, logs, options, Date.parse(capturedAtUtc));
}
const request = {
  stream: 'request', traceId, time: requestTime, status: '200',
  url: 'https://apim-g6-productos-chile.azure-api.net/api/v1;rev=2/data/42',
  properties: { 'HTTP Method': 'GET', 'API Revision': '2', 'Request-x-correlation-id': correlation,
    'Response-x-correlation-id': correlation },
};
const dependency = {
  stream: 'dependency', traceId, time: requestTime, status: '200',
  url: 'GET - https://gateway.example.com/api/v1/data/42', properties: {},
};
const trace = {
  stream: 'trace', traceId, time: requestTime, message: 'Autorización JWT de APIM',
  properties: { verification: 'allow', actor: 'userBearer', revision: '2',
    operation: operation.apimOperationId, correlation },
};

test('rechaza un recibo que solo declara PASS o referencia una correlación inexistente', () => {
  assert.throws(() => verify([], { ...receipt, observations: [] }), /carece de observaciones/);
  assert.throws(() => verify([]), /solicitud independiente/);
  assert.throws(() => verify([{ ...request, traceId: 'f'.repeat(32) }, dependency, trace]), /solicitud independiente/);
});

test('exige que Azure verifique backend, actor y correlación de la misma solicitud', () => {
  assert.throws(() => verify([request, trace]), /Gateway sin 2xx/);
  assert.throws(() => verify([request, dependency, { ...trace, properties: { ...trace.properties, actor: 'wrong' } }]),
    /falta la identidad/);
  assert.throws(() => verify([{ ...request, properties: { ...request.properties, 'Response-x-correlation-id': '' } }, dependency, trace]),
    /correlación no volvió/);
  assert.throws(() => verify([request, dependency, trace]), /cinco operaciones internas/);
});
