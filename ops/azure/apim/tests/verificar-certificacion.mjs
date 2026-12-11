import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildRequest } from './certificar-revision.mjs';

const maxAgeMs = 24 * 60 * 60 * 1000;
const correlationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const origin = 'https://apim-g6-productos-chile.azure-api.net';

function requireEvidence(condition, description) {
  if (!condition) throw new Error(description);
}

function parseTime(value) {
  const ms = Date.parse(value);
  requireEvidence(Number.isFinite(ms), 'Hora de evidencia inválida');
  return ms;
}

function recordedHeader(properties, direction, header) {
  const normalized = header.toLowerCase();
  const key = Object.keys(properties).find((name) =>
    name.toLowerCase().replaceAll('_', '-').replaceAll(' ', '-') === direction + '-' + normalized);
  return key ? String(properties[key]) : '';
}

function backendUrl(row, method) {
  if (row.stream !== 'dependency' || !row.url) return null;
  const prefix = method + ' - ';
  const url = row.url.startsWith(prefix) ? row.url.slice(prefix.length) : row.url;
  return /^https:\/\//.test(url) ? new URL(url) : null;
}

function matchesOperation(id, operation) {
  return id === operation.operationId || id === operation.apimOperationId;
}

function traceMetadata(row) {
  const properties = row.properties;
  let nested = properties.Metadata ?? properties.metadata ?? {};
  if (typeof nested === 'string') {
    try { nested = JSON.parse(nested); } catch { nested = {}; }
  }
  return { ...properties, ...nested };
}

function matchesAttestation(row, observation, operation, revision, decision) {
  const meta = traceMetadata(row);
  return (row.message === 'Autorización JWT de APIM' ||
      meta.Source === 'g6-h6-authorization' || meta.source === 'g6-h6-authorization') &&
    meta.verification === decision && meta.correlation === observation.correlation &&
    matchesOperation(meta.operation, operation) && String(meta.revision) === revision;
}

export function verifyCertification(manifest, receipt, snapshot, logs, config, now = Date.now(), connectivity) {
  const technicalRelease = config.releaseAcceptance === 'H6_TECHNICAL' &&
    config.humanFunctionalResult === 'NO_EJECUTADO_POR_DECISION_DEL_RESPONSABLE';
  requireEvidence(!config.releaseAcceptance || technicalRelease, 'Criterio de certificación no autorizado');
  requireEvidence(receipt.environment === 'azure-chile' && receipt.revision === config.releaseRevision &&
    receipt.operationSetSha256 === manifest.operationSetSha256 &&
    receipt.gatewayDigest === config.expectedGatewayDigest &&
    snapshot.operationSetSha256 === manifest.operationSetSha256 &&
    snapshot.gatewayDigest === receipt.gatewayDigest,
  'El recibo, el manifiesto y la revisión protegida difieren');
  const captured = parseTime(receipt.capturedAtUtc);
  const staged = parseTime(snapshot.stagedAtUtc);
  requireEvidence(captured >= staged && captured <= now && now - captured <= maxAgeMs,
    'El recibo no corresponde a la ventana de certificación');
  requireEvidence(Array.isArray(receipt.observations) && receipt.observations.length > 0,
    'El recibo carece de observaciones ejecutadas');

  const rows = new Map(manifest.operations.map((row) => [row.operationId, row]));
  const privateRows = new Map(manifest.privateOperations.map((row) => [row.operationId, row]));
  const seen = new Set();
  const covered = new Map();
  const matchedInternal = new Set();
  const jwtDenied = new Map();
  const controls = new Set();
  const indexed = new Map();
  for (const log of logs) {
    const records = indexed.get(log.traceId) ?? [];
    records.push(log);
    indexed.set(log.traceId, records);
  }

  for (const obs of receipt.observations) {
    const operation = (obs.probe === 'internal' ? privateRows : rows).get(obs.operationId);
    const control = 'Control ' + obs.probe + ', operación ' + obs.operationId;
    requireEvidence(operation && obs.result === 'PASS', control + ': observación incompleta');
    const requested = parseTime(obs.requestedAtUtc);
    requireEvidence(requested >= staged && requested <= captured, control + ': hora fuera de la revisión');
    requireEvidence(correlationPattern.test(obs.correlation) &&
      obs.traceId === obs.correlation.replaceAll('-', '') && !seen.has(obs.traceId),
    control + ': correlación inválida o reutilizada');
    seen.add(obs.traceId);

    const verifiedPath = new URL(origin + obs.path);
    const prefix = '/api/v1;rev=' + receipt.revision;
    const method = obs.probe === 'cors' ? 'OPTIONS' : operation.method;
    requireEvidence(verifiedPath.pathname === obs.path && obs.path.startsWith(prefix + '/') &&
      method === obs.method, control + ': método o revisión diferentes');
    const target = buildRequest({ ...operation, method: 'GET' },
      { path: obs.path.slice(prefix.length) }, { revision: receipt.revision });
    requireEvidence(target.pathname === obs.path, control + ': ruta fuera del contrato');

    const records = (indexed.get(obs.traceId) ?? []).filter((row) =>
      Math.abs(parseTime(row.time) - requested) < 120_000);
    const requests = records.filter((row) => row.stream === 'request' &&
      row.url && new URL(row.url).origin === origin && new URL(row.url).pathname === obs.path &&
      Number(row.status) === obs.status && row.properties['HTTP Method'] === method &&
      String(row.properties['API Revision']) === receipt.revision &&
      recordedHeader(row.properties, 'request', 'x-correlation-id') === obs.correlation);
    requireEvidence(requests.length === 1, control + ': falta la solicitud independiente en Application Insights');
    const request = requests[0];
    const traces = records.filter((row) => row.stream === 'trace');
    const deny = traces.find((row) => matchesAttestation(row, obs, operation, receipt.revision, 'deny'));
    const allow = traces.find((row) => matchesAttestation(row, obs, operation, receipt.revision, 'allow'));
    const edge = traces.find((row) => {
      const meta = traceMetadata(row);
      return row.message === 'Rechazo del borde APIM' &&
        meta.correlation === obs.correlation && String(meta.revision) === receipt.revision;
    });
    const reason = edge ? String(traceMetadata(edge).reason ?? '') : '';

    if (obs.probe === 'operation') {
      const backend = records.some((row) => {
        const url = backendUrl(row, method);
        return url?.origin === new URL(config.gatewayBackendUrl).origin &&
          url.pathname === '/api/v1' + obs.path.slice(prefix.length) &&
          Number(row.status) >= 200 && Number(row.status) < 300;
      });
      requireEvidence(obs.status >= 200 && obs.status < 300 && backend, control + ': Gateway sin 2xx independiente');
      requireEvidence(allow && traceMetadata(allow).actor === obs.actor,
        control + ': falta la identidad validada por APIM');
      requireEvidence(recordedHeader(request.properties, 'response', 'x-correlation-id') === obs.correlation,
        control + ': la correlación no volvió en la respuesta');
      const actors = covered.get(operation.operationId) ?? new Set();
      actors.add(obs.actor);
      covered.set(operation.operationId, actors);
      if (operation.rateProfile === 'multipart_import' && obs.multipart &&
          recordedHeader(request.properties, 'request', 'content-type').startsWith('multipart/form-data')) {
        controls.add('multipart');
      }
      if (operation.rateProfile === 'expensive_export' && obs.attachment &&
          /\battachment\b/i.test(recordedHeader(request.properties, 'response', 'content-disposition'))) {
        controls.add('exports');
      }
      continue;
    }

    const expectedReasons = {
      jwtMissing: /token.*(notpresent|missing)|authorization.*missing/i,
      jwtInvalid: /invalid|malformed|signature/i,
      jwtExpired: /expir/i,
      rateBurst: /ratelimit/i,
      quota: /quota/i,
    };
    if (Object.hasOwn(expectedReasons, obs.probe)) {
      const fromEdge = expectedReasons[obs.probe].test(reason);
      const jwt = obs.probe.startsWith('jwt');
      requireEvidence(fromEdge && (jwt ? obs.status === 401 : Boolean(allow)),
        control + ': rechazo sin motivo verificable en APIM');
      if (jwt) {
        const discovery = config.g7OpenIdConfigurationUrl;
        const discoveryDependencies = discovery
          ? [discovery, new URL('jwks.json', discovery).href]
          : [];
        requireEvidence(records.filter((row) => row.stream === 'dependency').every((row) =>
          discoveryDependencies.includes(backendUrl(row, 'GET')?.href)),
        control + ': un JWT rechazado salió a un destino distinto del OpenID configurado');
        if (technicalRelease) {
          requireEvidence(matchesOperation(traceMetadata(edge).operation, operation),
            control + ': la traza no identifica la política de la operación');
        }
        const denials = jwtDenied.get(operation.operationId) ?? new Set();
        denials.add(obs.probe);
        jwtDenied.set(operation.operationId, denials);
      }
      if (obs.probe === 'rateBurst') {
        requireEvidence(obs.status === 429 && recordedHeader(request.properties, 'response', 'retry-after'),
          control + ': falta Retry-After');
      }
      if (obs.probe === 'quota') requireEvidence([403, 429].includes(obs.status), control + ': estado de cuota inválido');
    } else if (['role', 'scope', 'client', 'audience'].includes(obs.probe)) {
      requireEvidence((obs.status === 403 && traceMetadata(deny ?? { properties: {} }).reason === obs.probe) ||
        (obs.probe === 'audience' && obs.status === 401 && /audience/i.test(reason)),
      control + ': no se comprobó el motivo específico de autorización');
    } else if (obs.probe === 'cors') {
      requireEvidence([200, 204].includes(obs.status) && config.corsAllowedOrigins.includes(obs.origin) &&
        recordedHeader(request.properties, 'request', 'origin') === obs.origin &&
        recordedHeader(request.properties, 'response', 'access-control-allow-origin') === obs.origin,
      control + ': el preflight no acredita un origen aprobado');
    } else if (obs.probe === 'internal') {
      requireEvidence(obs.status === 404 &&
        !records.some((row) => row.stream === 'dependency'), control + ': una ruta interna llegó al backend');
      matchedInternal.add(operation.operationId);
    } else {
      throw new Error(control + ': tipo de control inválido');
    }
    controls.add(obs.probe);
  }

  if (technicalRelease) {
    let humanOmitted = 0;
    let servicePending = 0;
    for (const operation of manifest.operations) {
      const denials = jwtDenied.get(operation.operationId);
      requireEvidence(operation.secured && denials?.has('jwtMissing') && denials.has('jwtInvalid'),
        'Faltan ambos rechazos reales para ' + operation.operationId);
      if (operation.authSchemes.includes('userBearer') && !covered.get(operation.operationId)?.has('userBearer')) {
        humanOmitted++;
      }
      if (operation.authSchemes.includes('serviceBearer') && !operation.allowedClients.every((client) =>
        covered.get(operation.operationId)?.has('serviceBearer:' + client))) {
        servicePending++;
      }
    }
    requireEvidence(privateRows.size === 5 && matchedInternal.size === privateRows.size && controls.has('cors'),
      'Faltan el preflight CORS o las cinco exclusiones internas de Azure');
    requireEvidence(connectivity && correlationPattern.test(connectivity.correlation) &&
      connectivity.traceId === connectivity.correlation.replaceAll('-', '') &&
      Date.now() - parseTime(connectivity.requestedAtUtc) <= maxAgeMs,
    'Falta una prueba reciente de conectividad de APIM al Gateway');
    const gatewayUrl = new URL('/health', config.gatewayBackendUrl).href;
    const gatewayRecords = (indexed.get(connectivity.traceId) ?? []).filter((row) =>
      Math.abs(parseTime(row.time) - parseTime(connectivity.requestedAtUtc)) < 120_000);
    requireEvidence(gatewayRecords.some((row) => row.stream === 'request' && Number(row.status) === 200 &&
      row.url === origin + '/h6-connectivity-verification/health' &&
      recordedHeader(row.properties, 'request', 'x-correlation-id') === connectivity.correlation) &&
      gatewayRecords.some((row) => row.stream === 'dependency' && Number(row.status) === 200 && backendUrl(row, 'GET')?.href === gatewayUrl),
    'Azure no acredita el GET de conectividad del APIM al Gateway');
    return {
      technicalSecurityVerified: manifest.operations.length,
      internalExcluded: matchedInternal.size,
      observations: seen.size,
      humanFunctional: { status: config.humanFunctionalResult, omittedOperations: humanOmitted },
      serviceFunctional: { status: servicePending ? 'PENDIENTE_PRUEBAS_AUTENTICADAS' : 'EJECUTADO', pendingOperations: servicePending },
    };
  }

  for (const operation of manifest.operations) {
    const expected = new Set([
      ...(operation.authSchemes.includes('userBearer') ? ['userBearer'] : []),
      ...operation.allowedClients.map((client) => 'serviceBearer:' + client),
    ]);
    const actors = covered.get(operation.operationId);
    requireEvidence(actors && actors.size === expected.size && [...expected].every((actor) => actors.has(actor)),
      'Falta certificación autenticada de ' + operation.operationId);
  }
  requireEvidence(privateRows.size === 5 && matchedInternal.size === privateRows.size,
    'Faltan rechazos de las cinco operaciones internas');
  for (const required of ['jwtMissing', 'jwtInvalid', 'jwtExpired', 'role', 'scope', 'client', 'audience',
    'cors', 'rateBurst', 'quota', 'multipart', 'exports']) {
    requireEvidence(controls.has(required), 'Falta verificación independiente de ' + required);
  }
  return { verifiedOperations: covered.size, internalExcluded: matchedInternal.size, observations: seen.size };
}

async function readAzureLogs(workspace, receipt, resourceId, accessToken, connectivity) {
  requireEvidence(correlationPattern.test(workspace) &&
    /^\/subscriptions\/[a-f0-9-]+\/resourceGroups\/[\w.-]+\/providers\/Microsoft\.Insights\/components\/[\w.-]+$/i.test(resourceId),
  'El destino de Azure Monitor es inválido');
  const observations = connectivity ? [...receipt.observations, connectivity] : receipt.observations;
  const ids = observations.map(({ traceId }) => {
    requireEvidence(/^[a-f0-9]{32}$/.test(traceId), 'Identificador de Azure Monitor inválido');
    return traceId;
  });
  const scope = "_ResourceId =~ '" + resourceId + "' and TimeGenerated > ago(27h)";
  const entries = [];
  for (let index = 0; index < ids.length; index += 100) {
    const traceIds = JSON.stringify(ids.slice(index, index + 100));
    const query = 'let ids = dynamic(' + traceIds + ');\n' +
      'union (AppRequests | where ' + scope + " | where OperationId in (ids) | project stream='request', traceId=OperationId, stamp=TimeGenerated, url=tostring(Url), status=tostring(ResultCode), message='', properties=Properties),\n" +
      '(AppTraces | where ' + scope + " | where OperationId in (ids) | project stream='trace', traceId=OperationId, stamp=TimeGenerated, url='', status='', message=Message, properties=Properties),\n" +
      '(AppDependencies | where ' + scope + " | where OperationId in (ids) | project stream='dependency', traceId=OperationId, stamp=TimeGenerated, url=tostring(Data), status=tostring(ResultCode), message='', properties=Properties)";
    const response = await fetch('https://api.loganalytics.io/v1/workspaces/' + workspace + '/query', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
      headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    if (!response.ok) {
      const problem = await response.json();
      const category = problem.error?.innererror?.code ?? problem.error?.code;
      const failedToken = problem.error?.innererror?.token;
      throw new Error('Azure Monitor rechazó la verificación HTTP ' + response.status +
        (category ? ' ' + category : '') + (failedToken ? ' (' + failedToken + ')' : ''));
    }
    const result = await response.json();
    requireEvidence(!result.error && result.tables?.length === 1, 'Azure Monitor devolvió evidencia parcial');
    const { columns, rows } = result.tables[0];
    for (const values of rows) {
      const row = Object.fromEntries(columns.map(({ name }, i) => [name, values[i]]));
      if (typeof row.properties === 'string') row.properties = JSON.parse(row.properties);
      row.properties ??= {};
      row.time = row.stamp;
      entries.push(row);
    }
  }
  return entries;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [manifestFile, receiptFile, stateFile, parametersFile, workspace, connectivityFile] = process.argv.slice(2);
    const [manifest, receipt, state, config] = await Promise.all(
      [manifestFile, receiptFile, stateFile, parametersFile].map(async (file) => JSON.parse(await readFile(file, 'utf8'))),
    );
    let token = '';
    for await (const chunk of process.stdin) token += chunk;
    requireEvidence(token.trim() && receipt.observations?.length, 'Falta la sesión de Azure Monitor o el recibo');
    const connectivity = connectivityFile ? JSON.parse(await readFile(connectivityFile, 'utf8')) : undefined;
    const logs = await readAzureLogs(workspace, receipt, config.applicationInsightsResourceId, token.trim(), connectivity);
    console.log(JSON.stringify(verifyCertification(manifest, receipt, state, logs, config, Date.now(), connectivity)));
  } catch (error) {
    console.error('Certificación no verificada. ' + error.message);
    process.exitCode = 1;
  }
}
