import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import {
  bulkExportPublicKeys,
  bulkExportSigner,
  checkBulkExportAuthorization,
} from './index.js';

const pair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const other = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const priv = 'bulk-laboratory';
const keys = bulkExportPublicKeys(JSON.stringify({ [priv]: pair.publicKey }));
const issue = bulkExportSigner(priv, pair.privateKey);
const encode = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

function fixtureClaims(
  changes: object,
  header: object = {},
  privateKey = pair.privateKey,
) {
  const at = Math.floor(Date.now() / 1000);
  const data =
    encode({ alg: 'RS256', typ: 'JWT', kid: priv, ...header }) +
    '.' +
    encode({
      iss: 'g6-internal',
      sub: 'bulk-svc',
      aud: 'g6-inventory',
      scope: 'bulk-export:inventory:read',
      iat: at,
      nbf: at,
      exp: at + 90,
      jti: randomUUID(),
      ...changes,
    });
  return (
    'Bearer ' +
    data +
    '.' +
    sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')
  );
}

describe('G6 private export authorization', () => {
  it('accepts only the corresponding service and permission', () => {
    for (const service of ['catalog', 'pricing', 'inventory'] as const) {
      expect(() =>
        checkBulkExportAuthorization('Bearer ' + issue(service), service, keys),
      ).not.toThrow();
    }
    expect(() =>
      checkBulkExportAuthorization(
        'Bearer ' + issue('catalog'),
        'inventory',
        keys,
      ),
    ).toThrow('Unauthorized');
    expect(() =>
      checkBulkExportAuthorization(
        fixtureClaims({ scope: undefined }),
        'inventory',
        keys,
      ),
    ).toThrow('Forbidden');
  });

  it('rejects invalid credentials and supports revocation by key id', () => {
    const at = Math.floor(Date.now() / 1000);
    for (const token of [
      undefined,
      'Bearer invalid',
      fixtureClaims({}, {}, other.privateKey),
      fixtureClaims({}, { kid: 'unknown' }),
      fixtureClaims({}, { alg: 'HS256' }),
      fixtureClaims({ iss: 'g7' }),
      fixtureClaims({ sub: 'other-service' }),
      fixtureClaims({ aud: ['g6-inventory'] }),
      fixtureClaims({ exp: at }),
      fixtureClaims({ exp: at + 3600 }),
      fixtureClaims({ nbf: at + 60 }),
      fixtureClaims({ jti: undefined }),
    ]) {
      expect(() =>
        checkBulkExportAuthorization(token, 'inventory', keys),
      ).toThrow('Unauthorized');
    }
    const rotated = bulkExportPublicKeys(
      JSON.stringify({ 'new-id': other.publicKey }),
    );
    expect(() =>
      checkBulkExportAuthorization(
        'Bearer ' + issue('inventory'),
        'inventory',
        rotated,
      ),
    ).toThrow('Unauthorized');
    expect(() =>
      checkBulkExportAuthorization(
        'Bearer ' + bulkExportSigner('new-id', other.privateKey)('inventory'),
        'inventory',
        rotated,
      ),
    ).not.toThrow();
  });
});
