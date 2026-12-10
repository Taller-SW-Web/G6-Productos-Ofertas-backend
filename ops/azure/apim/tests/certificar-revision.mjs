#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const officialOrigin = 'https://apim-g6-productos-chile.azure-api.net';
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const probeStatuses = new Map([
  ['jwtMissing', [401]], ['jwtInvalid', [401]], ['jwtExpired', [401]],
  ['role', [403]], ['scope', [403]], ['client', [403]], ['audience', [401, 403]],
  ['rateBurst', [429]], ['quota', [403, 429]],
  ['cors', [200, 204]], ['internal', [404]],
]);

export function buildRequest(row, proof, plan) {
  const path = proof.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('//') ||
      /[\\?#\u0000-\u0020]/u.test(path)) throw new Error('Path de ensayo inválido');
  const actual = path.split('/');
  const pattern = row.path.split('/');
  if (pattern.length !== actual.length || !actual.every((segment, index) => {
    const decoded = decodeURIComponent(segment);
    if (decoded === '.' || decoded === '..' || /[\/\\\u0000]/u.test(decoded)) return false;
    return pattern[index] === segment || (pattern[index].startsWith('{') && segment.length > 0);
  })) throw new Error('La URL de ensayo no corresponde a la operación');
  if (!readMethods.has(row.method) && (!plan.writeApprovalRef || !proof.testDataRef)) {
    throw new Error('Una mutación requiere autorización y datos de homologación');
  }
  const target = new URL(`${officialOrigin}/api/v1;rev=${plan.revision}${path}`);
  for (const [key, value] of Object.entries(proof.query ?? {})) {
    target.searchParams.append(key, value);
  }
  return target;
}

async function requestBody(proof, plan) {
  if (proof.multipart) {
    const parent = await realpath(plan.fixturesRoot);
    const form = new FormData();
    for (const [name, object] of Object.entries(proof.multipart)) {
      if (typeof object === 'string') {
        form.append(name, object);
        continue;
      }
      const file = await realpath(resolve(parent, object.file));
      const location = relative(parent, file);
      if (isAbsolute(location) || location === '..' || /^\.\.[\\/]/.test(location)) {
        throw new Error('El archivo de prueba sale del directorio aprobado');
      }
      form.append(name, new Blob([await readFile(file)], { type: object.contentType }), object.name);
    }
    return form;
  }
  return proof.json === undefined ? undefined : JSON.stringify(proof.json);
}

export async function certify(manifest, plan, env = process.env, request = fetch) {
  if (manifest.publicationMode !== 'effective' || manifest.effectivePublication.authorized !== true ||
      !/^[1-9][0-9]{0,7}$/.test(plan.revision) || Number(plan.revision) < 2 ||
      !/^sha256:[a-f0-9]{64}$/.test(plan.gatewayDigest)) {
    throw new Error('La certificación requiere el manifiesto efectivo y una revisión protegida');
  }
  const rows = new Map(manifest.operations.map((row) => [row.operationId, row]));
  const privateRows = new Map((manifest.privateOperations ?? []).map((row) => [row.operationId, row]));
  const operations = new Map();
  const observations = [];
  for (const proof of plan.cases) {
    const probe = proof.probe ?? 'operation';
    if (probe !== 'operation' && !probeStatuses.get(probe)?.includes(proof.status)) {
      throw new Error('El estado esperado no corresponde al control seleccionado');
    }
    const row = (probe === 'internal' ? privateRows : rows).get(proof.operationId);
    if (!row || !Number.isInteger(proof.status) || proof.status < 200 || proof.status > 599) {
      throw new Error('Caso sin operación o código esperado reconocibles');
    }
    const method = probe === 'cors' ? 'OPTIONS' : row.method;
    if (['cors', 'internal', 'jwtMissing', 'jwtInvalid'].includes(probe) && proof.tokenEnv) {
      throw new Error('El control negativo o preflight no admite una identidad real');
    }
    if (['jwtExpired', 'role', 'scope', 'client', 'audience', 'rateBurst', 'quota'].includes(probe) && !proof.tokenEnv) {
      throw new Error('El control requiere una credencial de homologación');
    }
    const url = buildRequest({ ...row, method }, proof, plan);
    const technicalClients = (row.allowedClients ?? []).map((client) => 'serviceBearer:' + client);
    const actors = [...row.authSchemes?.includes('userBearer') ? ['userBearer'] : [], ...technicalClients];
    const positive = probe === 'operation' && proof.status >= 200 && proof.status < 300;
    if (positive && actors.length && (!actors.includes(proof.actor) || !proof.tokenEnv)) {
      throw new Error('El caso positivo necesita una identidad autorizada por el manifiesto');
    }
    const correlation = randomUUID();
    const traceId = correlation.replaceAll('-', '');
    const headers = new Headers({
      'X-Correlation-Id': correlation,
      traceparent: '00-' + traceId + '-' + randomBytes(8).toString('hex') + '-01',
    });
    if (probe === 'jwtInvalid') headers.set('Authorization', 'Bearer valor-invalido');
    if (probe === 'cors') {
      if (!proof.origin) throw new Error('Falta el origen del preflight');
      headers.set('Access-Control-Request-Method', row.method);
      headers.set('Access-Control-Request-Headers', 'authorization,x-correlation-id');
    }
    if (proof.origin) headers.set('Origin', proof.origin);
    if (proof.idempotencyKey) headers.set('Idempotency-Key', proof.idempotencyKey);
    if (proof.json !== undefined) headers.set('Content-Type', 'application/json');
    if (proof.tokenEnv) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(proof.tokenEnv) || !env[proof.tokenEnv]) {
        throw new Error('No se provisionó la credencial del caso');
      }
      const token = env[proof.tokenEnv];
      if (probe === 'jwtExpired') {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
        if (!Number.isFinite(claims.exp) || claims.exp >= Date.now() / 1000) {
          throw new Error('La prueba de expiración requiere un JWT expedido y vencido');
        }
      }
      if (positive && proof.actor) {
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
        if (proof.actor === 'userBearer') {
          if (claims.tipo !== 'acceso' || !Array.isArray(claims.roles) ||
              !row.roles.every((role) => claims.roles.includes(role))) {
            throw new Error('El token humano no corresponde al caso positivo');
          }
        } else {
          const scopes = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
          const audiences = [claims.aud].flat();
          if (claims.tipo !== 'servicio' || 'serviceBearer:' + claims.sub !== proof.actor ||
              !audiences.includes(row.audience) || !row.scopes.every((scope) => scopes.includes(scope))) {
            throw new Error('El token técnico no corresponde a la identidad del caso positivo');
          }
        }
      }
      headers.set('Authorization', `Bearer ${token}`);
    }
    const requestedAtUtc = new Date().toISOString();
    const response = await request(url, {
      method, headers, body: await requestBody(proof, plan),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const contentType = response.headers.get('content-type')?.split(';')[0] ?? '';
    const responseCorrelation = response.headers.get('x-correlation-id');
    const allowOrigin = response.headers.get('access-control-allow-origin');
    const retryAfter = response.headers.get('retry-after');
    const contentDisposition = response.headers.get('content-disposition');
    const ok = response.status === proof.status &&
      (!proof.contentType || contentType === proof.contentType) &&
      (probe === 'cors' ? allowOrigin === proof.origin :
        probe === 'internal' ? responseCorrelation === null || responseCorrelation === correlation :
        responseCorrelation === correlation) &&
      (probe !== 'rateBurst' || Boolean(retryAfter));
    await response.body?.cancel();
    observations.push({ operationId: row.operationId, probe, actor: proof.actor ?? 'anonymous',
      method, path: url.pathname, status: response.status, contentType, correlation, traceId,
      responseCorrelation, requestedAtUtc, origin: proof.origin, allowOrigin, retryAfter,
      attachment: /\battachment\b/i.test(contentDisposition ?? ''),
      multipart: Boolean(proof.multipart), result: ok ? 'PASS' : 'FAIL' });
    if (!positive || !ok) continue;
    const record = operations.get(row.operationId) ?? { operationId: row.operationId, result: 'PASS', actors: [], evidenceRef: correlation };
    if (proof.actor && !record.actors.includes(proof.actor)) record.actors.push(proof.actor);
    operations.set(row.operationId, record);
  }
  return { revision: plan.revision, operationSetSha256: manifest.operationSetSha256,
    gatewayDigest: plan.gatewayDigest, environment: 'azure-chile',
    capturedAtUtc: new Date().toISOString(), operations: [...operations.values()],
    observations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [manifest, plan, output] = process.argv.slice(2);
    if (![manifest, plan, output].every(Boolean)) throw new Error('Uso: manifest.json plan-local.json recibo.json');
    const result = await certify(JSON.parse(await readFile(manifest, 'utf8')), JSON.parse(await readFile(plan, 'utf8')));
    await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ casos: result.observations.length, positivos: result.operations.length }));
    if (result.observations.some(({ result }) => result !== 'PASS')) process.exitCode = 1;
  } catch {
    console.error('Certificación interrumpida. Revisa el plan, la red y las credenciales de servidor.');
    process.exitCode = 1;
  }
}
