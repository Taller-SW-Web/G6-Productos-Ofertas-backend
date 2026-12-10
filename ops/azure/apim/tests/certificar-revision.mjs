#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

const officialOrigin = 'https://apim-g6-productos-chile.azure-api.net';
const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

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
  const operations = new Map();
  const observations = [];
  for (const proof of plan.cases) {
    const row = rows.get(proof.operationId);
    if (!row || !Number.isInteger(proof.status) || proof.status < 200 || proof.status > 599) {
      throw new Error('Caso sin operación o código esperado reconocibles');
    }
    const url = buildRequest(row, proof, plan);
    const technicalClients = row.allowedClients.map((client) => `serviceBearer:${client}`);
    const actors = [...row.authSchemes.includes('userBearer') ? ['userBearer'] : [], ...technicalClients];
    const positive = proof.status >= 200 && proof.status < 300;
    if (positive && actors.length && (!actors.includes(proof.actor) || !proof.tokenEnv)) {
      throw new Error('El caso positivo necesita una identidad autorizada por el manifiesto');
    }
    const correlation = randomUUID();
    const headers = new Headers({ 'X-Correlation-Id': correlation });
    if (proof.origin) headers.set('Origin', proof.origin);
    if (proof.idempotencyKey) headers.set('Idempotency-Key', proof.idempotencyKey);
    if (proof.json !== undefined) headers.set('Content-Type', 'application/json');
    if (proof.tokenEnv) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(proof.tokenEnv) || !env[proof.tokenEnv]) {
        throw new Error('No se provisionó la credencial del caso');
      }
      const token = env[proof.tokenEnv];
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
    const response = await request(url, {
      method: row.method, headers, body: await requestBody(proof, plan),
      redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    const contentType = response.headers.get('content-type')?.split(';')[0] ?? '';
    const ok = response.status === proof.status &&
      (!proof.contentType || contentType === proof.contentType) &&
      response.headers.get('x-correlation-id') === correlation;
    await response.body?.cancel();
    observations.push({ operationId: row.operationId, actor: proof.actor ?? 'anonymous',
      status: response.status, contentType, correlation, result: ok ? 'PASS' : 'FAIL' });
    if (!positive || !ok) continue;
    const record = operations.get(row.operationId) ?? { operationId: row.operationId, result: 'PASS', actors: [], evidenceRef: correlation };
    if (proof.actor && !record.actors.includes(proof.actor)) record.actors.push(proof.actor);
    operations.set(row.operationId, record);
  }
  return { revision: plan.revision, operationSetSha256: manifest.operationSetSha256,
    gatewayDigest: plan.gatewayDigest, environment: 'azure-chile',
    capturedAtUtc: new Date().toISOString(), operations: [...operations.values()],
    observations, controls: plan.controlsEvidence ?? {} };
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
