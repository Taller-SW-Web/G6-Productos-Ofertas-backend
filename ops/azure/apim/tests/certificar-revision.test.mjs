import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildRequest, certify } from './certificar-revision.mjs';

const row = { operationId: 'uno', method: 'GET', path: '/datos/{id}', authSchemes: ['serviceBearer'],
  scopes: ['datos:leer'], audience: 'api-productos', allowedClients: ['modulo-test'] };
const plan = { revision: '4', gatewayDigest: 'sha256:' + 'a'.repeat(64) };

test('fija el origen y protege las mutaciones', () => {
  assert.equal(buildRequest(row, { path: '/datos/1' }, plan).href,
    'https://apim-g6-productos-chile.azure-api.net/api/v1;rev=4/datos/1');
  assert.throws(() => buildRequest(row, { path: '/datos/%2f' }, plan));
  assert.throws(() => buildRequest({ ...row, method: 'DELETE' }, { path: '/datos/1' }, plan));
});

test('vincula la identidad técnica con la evidencia sin persistir el token', async () => {
  const a = { ...plan, cases: [{ operationId: 'uno', path: '/datos/1', actor: 'serviceBearer:modulo-test',
    tokenEnv: 'TEST_TOKEN', status: 200 }] };
  const manifest = { publicationMode: 'effective', effectivePublication: { authorized: true },
    operationSetSha256: 'sha-set', operations: [row] };
  const claims = { tipo: 'servicio', sub: 'modulo-test', aud: 'api-productos', scope: 'datos:leer' };
  const token = 'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.fixture';
  const reply = await certify(manifest, a, { TEST_TOKEN: token }, async (url, options) => {
    assert.equal(url.hostname, 'apim-g6-productos-chile.azure-api.net');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.get('Authorization'), 'Bearer ' + token);
    return new Response('{}', { status: 200, headers: {
      'X-Correlation-Id': options.headers.get('X-Correlation-Id'),
    } });
  });
  assert.deepEqual(reply.operations[0].actors, ['serviceBearer:modulo-test']);
  assert.equal(JSON.stringify(reply).includes(token), false);
  const wrongToken = 'fixture.' + Buffer.from(JSON.stringify({ ...claims, sub: 'otro' })).toString('base64url') + '.fixture';
  await assert.rejects(certify(manifest, a, { TEST_TOKEN: wrongToken }, () => assert.fail('request externo')));
});
