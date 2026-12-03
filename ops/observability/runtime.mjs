import { context, trace, metrics, propagation } from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';

export const services = Object.freeze([
  'api-gateway',
  'catalog-svc',
  'taxonomy-svc',
  'pricing-svc',
  'price-audit-svc',
  'promotions-svc',
  'inventory-svc',
  'combos-svc',
  'bulk-svc',
]);
export const destinations = new Set([
  'g6.catalog.from.taxonomy',
  'g6.catalog.from.bulk',
  'g6.catalog.from.pricing',
  'g6.catalog.from.inventory',
  'g6.bulk.from.catalog',
  'g6.bulk.from.inventory',
  'g6.bulk.from.pricing',
  'g6.pricing.from.catalog',
  'g6.pricing.from.bulk',
  'g6.inventory.from.catalog',
  'g6.inventory.from.bulk',
  'g6.promotions.from.catalog',
  'g6.promotions.from.pricing',
  'g6.promotions.from.inventory',
  'g6.combos.from.catalog',
  'g6.combos.from.inventory',
  'g6.taxonomy.from.catalog',
  'g6.price-audit.from.pricing',
  'g6.promotions.commands',
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let initialization;
let shutdown;
let identity;
let enabled = false;
let extraInstrumentation;
let serverRequestCounter;
let serverRequestDuration;
const spanCorrelationIds = new WeakMap();

export function readConfig(service, env = process.env) {
  if (!services.includes(service)) throw new Error('OTEL_SERVICE_INVALID');
  const flag = env.G6_OTEL_ENABLED ?? 'false';
  if (!['true', 'false'].includes(flag))
    throw new Error('OTEL_ENABLED_INVALID');
  const exporter = env.G6_OTEL_EXPORTER ?? 'otlp';
  if (!['otlp', 'azure'].includes(exporter))
    throw new Error('OTEL_EXPORTER_INVALID');
  const ratio = Number(env.G6_OTEL_SAMPLING_RATIO ?? '0.1');
  const timeout = Number(env.G6_OTEL_SHUTDOWN_MS ?? '5000');
  const attributeLimit = Number(env.G6_OTEL_ATTRIBUTE_LIMIT ?? '32');
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)
    throw new Error('OTEL_SAMPLING_INVALID');
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 30000)
    throw new Error('OTEL_TIMEOUT_INVALID');
  if (
    !Number.isInteger(attributeLimit) ||
    attributeLimit < 16 ||
    attributeLimit > 64
  )
    throw new Error('OTEL_ATTRIBUTES_INVALID');
  const environment = env.G6_OTEL_ENVIRONMENT ?? env.NODE_ENV ?? 'development';
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(environment))
    throw new Error('OTEL_ENVIRONMENT_INVALID');
  const version = env.G6_SERVICE_VERSION ?? 'local';
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(version))
    throw new Error('OTEL_VERSION_INVALID');
  const revision = env.CONTAINER_APP_REVISION ?? 'local';
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(revision))
    throw new Error('OTEL_REVISION_INVALID');
  const level = env.G6_OTEL_LOG_LEVEL ?? 'info';
  if (!['debug', 'info', 'warn', 'error'].includes(level))
    throw new Error('OTEL_LOG_LEVEL_INVALID');
  // Public ingress starts its own trace/sampling decision; internal owners
  // continue the Gateway parent, including its sampled and non-sampled flags.
  const trust =
    env.G6_OTEL_TRUST_INCOMING ??
    (service === 'api-gateway' ? 'false' : 'true');
  if (!['true', 'false'].includes(trust)) throw new Error('OTEL_TRUST_INVALID');
  if (
    flag === 'true' &&
    exporter === 'azure' &&
    !env.APPLICATIONINSIGHTS_CONNECTION_STRING
  )
    throw new Error('OTEL_AZURE_CONFIG_MISSING');
  if (flag === 'true' && exporter === 'otlp') {
    const endpoints = [
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
      'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
      'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
    ];
    for (const endpoint of endpoints) {
      if (endpoint !== 'OTEL_EXPORTER_OTLP_ENDPOINT' && !env[endpoint])
        continue;
      const url = new URL(env[endpoint] ?? 'http://127.0.0.1:4318');
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error('OTEL_ENDPOINT_INVALID');
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        throw new Error('OTEL_LOCAL_ENDPOINT_REQUIRED');
    }
  }
  return {
    service,
    enabled: flag === 'true',
    exporter,
    ratio,
    timeout,
    attributeLimit,
    environment,
    version,
    revision,
    level,
    trust: trust === 'true',
  };
}

const allowedAttributes = new Set([
  'http.request.method',
  'http.response.status_code',
  'http.route',
  'http.method',
  'http.status_code',
  'db.system',
  'db.system.name',
  'db.operation.name',
  'db.operation',
  'error.type',
  'messaging.system',
  'messaging.destination.name',
  'messaging.destination',
  'messaging.operation.name',
  'messaging.operation',
  'az.namespace',
  'correlation_id',
  'message_id',
  'operation_id',
  'causation_id',
]);
const operations = new Set([
  'send',
  'receive',
  'process',
  'settle',
  'complete',
  'abandon',
  'deadletter',
  'deadLetter',
  'peek',
  'renewLock',
  'create',
  'publish',
]);
const exceptionTypes = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'AbortError',
  'TimeoutError',
  'GatewayFailure',
  'PricingPersistenceError',
  'DatabaseError',
  'DrizzleQueryError',
  'FetchError',
]);
const diagnosticKeys = new Set([
  'event_name',
  'operation_id',
  'method',
  'owner',
  'destination',
  'scope_required',
  'authn_result',
  'authz_result',
  'client_id',
  'status',
  'upstream_status',
  'duration_ms',
  'transport_state',
  'result_origin',
  'failure_origin',
  'failure_phase',
  'failure_category',
  'upstream_reached',
  'pre_upstream_outcome',
  'revision',
  'upstream_service',
  'http_method',
  'attempt',
  'sql_state',
  'client_timeout',
]);
const traceIdPattern = /^[0-9a-f]{32}$/i;
const spanIdPattern = /^[0-9a-f]{16}$/i;

function consoleFailureCategory(line) {
  const value = line.toLowerCase();
  if (value.includes('enotfound') || value.includes('eai_again')) return 'dns_failure';
  if (value.includes('econnrefused')) return 'connection_refused';
  if (['econnreset', 'ehostunreach', 'enetunreach', 'epipe'].some((code) => value.includes(code)))
    return 'connection_failure';
  if (['err_tls_', 'cert_', 'unable_to_', 'self_signed_cert'].some((code) => value.includes(code)))
    return 'tls_failure';
  if (['etimedout', 'timeouterror', 'timeout', 'timed out'].some((code) => value.includes(code)))
    return 'timeout';
  if (value.includes('aborterror') || (value.includes('client') && value.includes('cancel'))) return 'cancelled';
  if (value.includes('53300') || (value.includes('pool') && value.includes('exhaust'))) return 'pool_exhausted';
  if (value.includes('57014') || (value.includes('query') && value.includes('cancel')))
    return 'query_cancelled_or_timeout';
  if (value.includes('jwks') || value.includes('g7')) return 'g7_jwks_unavailable';
  if (value.includes('scope') || value.includes('403')) return 'scope_or_authorization';
  if (['sqlstate', 'postgresql', 'database', 'drizzlequeryerror'].some((code) => value.includes(code)))
    return 'persistence_failure';
  if (value.includes('invalid response') || value.includes('content-type') || value.includes('content type'))
    return 'upstream_invalid_response';
  return 'application_error';
}

export function sanitizeConsoleLine(line, stream = 'stdout', config = identity) {
  const text = String(line).slice(0, 16384).replace(/[\r\n]$/, '');
  if (!text || !config) return '';
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const gatewayEvent =
    parsed &&
    typeof parsed === 'object' &&
    (parsed.event === 'gateway_request' ||
      parsed.event_name === 'gateway.request.completed');
  if (gatewayEvent) {
    if (Number(parsed.status) < 400) return '';
    const attributes = normalizeDiagnosticRecord(parsed).attributes;
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      service: config.service,
      environment: config.environment,
      version: config.version,
      revision: config.revision,
      ...attributes,
      ...(traceIdPattern.test(parsed.trace_id ?? '')
        ? { trace_id: parsed.trace_id }
        : {}),
      ...(spanIdPattern.test(parsed.span_id ?? '')
        ? { span_id: parsed.span_id }
        : {}),
      severity: Number(parsed.status) >= 500 ? 'error' : 'warn',
    });
  }
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed.code === 'OTEL_STARTED' || parsed.message === 'G6_OTEL_STARTED')
  )
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      service: config.service,
      environment: config.environment,
      version: config.version,
      revision: config.revision,
      event_name: 'telemetry.start',
      outcome: 'observed',
    });
  if (parsed && typeof parsed === 'object' && parsed.code === 'OTEL_START_FAILED')
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      service: config.service,
      environment: config.environment,
      version: config.version,
      revision: config.revision,
      event_name: 'telemetry.start.failed',
      failure_origin: config.service,
      failure_phase: 'telemetry_exporter_startup',
      failure_category: 'exporter_start_failed',
      severity: 'error',
    });
  const severity =
    stream === 'stderr' || /\b(?:ERROR|FATAL|WARN|WARNING)\b/i.test(text)
      ? /\b(?:WARN|WARNING)\b/i.test(text) && stream !== 'stderr'
        ? 'warn'
        : 'error'
      : undefined;
  if (!severity) return '';
  const activeSpan = trace.getSpan(context.active());
  const span = activeSpan?.spanContext();
  const correlationId = activeSpan
    ? spanCorrelationIds.get(activeSpan)
    : undefined;
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    service: config.service,
    environment: config.environment,
    version: config.version,
    revision: config.revision,
    event_name: 'application.console.failure',
    failure_origin: config.service,
    failure_phase: 'application',
    failure_category: consoleFailureCategory(text),
    severity,
    ...(span ? { trace_id: span.traceId, span_id: span.spanId } : {}),
    ...(correlationId ? { correlation_id: correlationId } : {}),
  });
}

function installConsoleSanitizer() {
  for (const [streamName, stream] of [
    ['stdout', process.stdout],
    ['stderr', process.stderr],
  ]) {
    const originalWrite = stream.write.bind(stream);
    stream.write = function (chunk, encoding, callback) {
      const callbackFn =
        typeof encoding === 'function'
          ? encoding
          : typeof callback === 'function'
            ? callback
            : undefined;
      const encodingName = typeof encoding === 'string' ? encoding : undefined;
      const text = Buffer.isBuffer(chunk)
        ? chunk.toString(encodingName ?? 'utf8')
        : String(chunk);
      const safeText = text
        .split(/(?<=\n)/)
        .map((line) => sanitizeConsoleLine(line, streamName))
        .filter(Boolean)
        .map((line) => `${line}\n`)
        .join('');
      if (!safeText) {
        if (callbackFn) queueMicrotask(() => callbackFn());
        return true;
      }
      return encodingName
        ? originalWrite(safeText, encodingName, callbackFn)
        : originalWrite(safeText, callbackFn);
    };
  }
}

export function normalizeDiagnosticRecord(record = {}) {
  const status = Number.isInteger(record.status) ? record.status : undefined;
  const attributes = {};
  for (const [key, value] of Object.entries(record)) {
    const normalized = key.replace(
      /[A-Z]/g,
      (letter) => `_${letter.toLowerCase()}`,
    );
    if (!diagnosticKeys.has(normalized)) continue;
    if (typeof value === 'string' && value.length <= 180) {
      const valid =
        normalized === 'operation_id'
          ? /^[A-Za-z0-9_./{}:-]+$/.test(value)
          : /^[\w.:-]+$/.test(value);
      if (valid) attributes[normalized] = value;
    } else if (
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    )
      attributes[normalized] = value;
  }
  for (const key of ['correlationId', 'correlation_id', 'messageId', 'causationId']) {
    const value = record[key];
    if (typeof value === 'string' && uuid.test(value))
      attributes[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)] = value;
  }
  return {
    attributes,
    severity: status >= 500 ? 'error' : status >= 400 ? 'warn' : undefined,
  };
}
const methods = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);

/** Runs BEFORE every exporter. Drop SQL, URL, errors, events and links' arbitrary attributes. */
export function sanitizeSpan(span) {
  const a = span.attributes;
  if (a['g6.http.route']) a['http.route'] = a['g6.http.route'];
  if (a['http.method'])
    a['http.request.method'] = methods.has(a['http.method'])
      ? a['http.method']
      : 'OTHER';
  if (a['http.status_code'])
    a['http.response.status_code'] = a['http.status_code'];
  if (a['db.system'])
    a['db.system.name'] =
      a['db.system'] === 'postgresql' ? 'postgresql' : 'other';
  if (a['messaging.source.name'])
    a['messaging.destination.name'] = a['messaging.source.name'];
  if (a['messaging.destination'])
    a['messaging.destination.name'] = a['messaging.destination'];
  if (a['messaging.operation'])
    a['messaging.operation.name'] = a['messaging.operation'];
  if (a['messaging.operation.name'] === 'publish')
    a['messaging.operation.name'] = span.kind === 4 ? 'create' : 'send';
  if (typeof a['messaging.destination.name'] === 'string')
    a['messaging.destination.name'] = a['messaging.destination.name'].replace(
      /\/\$deadletterqueue$/i,
      '',
    );
  if (a['messaging.system'] === 'servicebus')
    a['messaging.system'] = 'azure_service_bus';
  for (const key of Object.keys(a)) {
    if (!allowedAttributes.has(key)) delete a[key];
    else if (key.includes('destination') && !destinations.has(a[key]))
      a[key] = 'other';
    else if (key.startsWith('messaging.operation') && !operations.has(a[key]))
      a[key] = 'other';
  }
  if (span.status.code === 2)
    a['error.type'] = span.kind === 2 ? 'server_error' : 'dependency_error';
  if (span.status.message) span.status.message = '[redacted]';
  for (const event of span.events) {
    const attrs = event.attributes ?? {};
    const rawType = attrs['exception.type'];
    const type = exceptionTypes.has(rawType) ? rawType : 'Error';
    const category =
      type === 'PricingPersistenceError' ||
      type === 'DatabaseError' ||
      type === 'DrizzleQueryError'
        ? 'persistence_error'
        : type === 'AbortError' || type === 'TimeoutError'
          ? 'transport_interrupted'
          : type === 'GatewayFailure'
            ? 'gateway_error'
            : 'internal_error';
    event.name = 'exception';
    event.attributes = {
      'exception.type': type,
      'exception.message': category,
    };
  }
  for (const link of span.links) link.attributes = {};
  if (a['http.request.method'])
    span.name = `${a['http.request.method']} ${a['http.route'] ?? 'HTTP'}`;
  else if (a['db.system.name']) span.name = 'postgresql';
  else if (
    a['messaging.system'] ||
    a['az.namespace'] === 'Microsoft.ServiceBus'
  )
    span.name = `servicebus ${a['messaging.operation.name'] ?? 'operation'}`;
  else span.name = 'dependency';
}

export function initialize(service) {
  if (identity && identity.service !== service)
    throw new Error('OTEL_PROCESS_SERVICE_CONFLICT');
  return (initialization ??= start(service));
}

async function start(service) {
  let config;
  try {
    config = readConfig(service);
  } catch {
    process.stderr.write('{"code":"OTEL_CONFIG_INVALID","level":"error"}\n');
    return;
  }
  identity = config;
  if (!config.enabled) return;
  try {
    // No application imports have executed yet. Set distro environment before loading the SDK.
    process.env.APPLICATIONINSIGHTS_SDKSTATS_DISABLED = 'true';
    process.env.APPLICATIONINSIGHTS_STATSBEAT_DISABLED = 'true';
    process.env.MICROSOFT_OTEL_SDKSTATS_DISABLED = 'true';
    process.env.APPLICATIONINSIGHTS_STATSBEAT_DISABLED_ALL = 'true';
    if (config.exporter === 'azure')
      process.env.APPLICATIONINSIGHTS_OPENTELEMETRY_RESOURCE_METRIC_DISABLED = 'true';
    if (config.exporter === 'azure' && config.environment === 'azure-chile')
      installConsoleSanitizer();
    await import('@microsoft/opentelemetry/loader');
    process.env.OTEL_NODE_RESOURCE_DETECTORS = 'none';
    process.env.OTEL_PROPAGATORS = 'tracecontext';
    process.env.OTEL_TRACES_SAMPLER = 'parentbased_trace_id_ratio';
    process.env.OTEL_TRACES_SAMPLER_ARG = String(config.ratio);
    process.env.OTEL_ATTRIBUTE_COUNT_LIMIT = String(config.attributeLimit);
    process.env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT = '256';
    process.env.OTEL_SPAN_EVENT_COUNT_LIMIT = '8';
    process.env.OTEL_SPAN_LINK_COUNT_LIMIT = '16';
    // Endpoint selection is exclusive: local tests cannot accidentally enable Azure via inherited secrets.
    const connectionString = process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
    if (config.exporter === 'otlp') {
      delete process.env.APPLICATIONINSIGHTS_CONNECTION_STRING;
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??= 'http://127.0.0.1:4318';
    } else {
      for (const key of Object.keys(process.env))
        if (key.startsWith('OTEL_EXPORTER_OTLP_')) delete process.env[key];
    }
    const [
      { useMicrosoftOpenTelemetry, shutdownMicrosoftOpenTelemetry },
      { resourceFromAttributes },
      { UndiciInstrumentation },
      { W3CTraceContextPropagator },
    ] = await Promise.all([
      import('@microsoft/opentelemetry'),
      import('@opentelemetry/resources'),
      import('@opentelemetry/instrumentation-undici'),
      import('@opentelemetry/core'),
    ]);
    const sanitizer = {
      onStart() {},
      onEnd(span) {
        sanitizeSpan(span);
        const a = span.attributes;
        const system = a['db.system.name'] ?? a['messaging.system'];
        const operation = a['messaging.operation.name'];
        // SDK creates a producer message span AND a send span: count only the transport operation.
        if (
          system &&
          (!operation ||
            [
              'send',
              'receive',
              'process',
              'settle',
              'complete',
              'abandon',
              'deadletter',
            ].includes(operation))
        ) {
          const labels = {
            'db.system.name': a['db.system.name'],
            'messaging.system': a['messaging.system'],
            'messaging.destination.name': a['messaging.destination.name'],
            'messaging.operation.name': operation,
            outcome: span.status.code === 2 ? 'error' : 'completed',
          };
          for (const key of Object.keys(labels))
            if (labels[key] === undefined) delete labels[key];
          metrics
            .getMeter('g6.dependencies')
            .createHistogram('g6.dependency.duration', { unit: 's' })
            .record(span.duration[0] + span.duration[1] / 1e9, labels);
        }
      },
      async forceFlush() {},
      async shutdown() {},
    };
    const httpMeter = metrics.getMeter('g6.http');
    serverRequestCounter = httpMeter.createCounter(
      'g6.http.server.request.count',
      {
        unit: '{request}',
      },
    );
    serverRequestDuration = httpMeter.createHistogram(
      'g6.http.server.request.duration',
      { unit: 'ms' },
    );
    useMicrosoftOpenTelemetry({
      resource: resourceFromAttributes({
        'service.name': service,
        'service.version': config.version,
        'g6.revision': config.revision,
        'deployment.environment.name': config.environment,
      }),
      tracesPerSecond: 0,
      samplingRatio: config.ratio,
      enableConsoleExporters: false,
      enableSensitiveData: false,
      ...(config.exporter === 'azure'
        ? {
            azureMonitor: {
              azureMonitorExporterOptions: {
                connectionString,
                disableOfflineStorage: true,
              },
              enableLiveMetrics: false,
              enableStandardMetrics: true,
              enablePerformanceCounters: false,
            },
          }
        : {}),
      instrumentationOptions: {
        http: {
          enabled: true,
          responseHook(span, response) {
            const req = response.req;
            if (
              !req?.headers ||
              typeof response.statusCode !== 'number' ||
              !req.socket?.server
            )
              return;
            const active = context.active();
            const started = performance.now();
            response.once('finish', () =>
              context.with(active, () => {
                const status = response.statusCode;
                const durationMs = performance.now() - started;
                const method = methods.has(req.method) ? req.method : 'OTHER';
                const route =
                  typeof req.route?.path === 'string' &&
                  /^[A-Za-z0-9_./{}:-]{1,180}$/.test(req.route.path)
                    ? req.route.path
                    : 'unmatched';
                const attributes = {
                  'http.request.method': method,
                  'http.route': route,
                  'http.response.status_code': status,
                  outcome:
                    status >= 500
                      ? 'server_error'
                      : status >= 400
                        ? 'client_error'
                        : 'responded',
                };
                serverRequestCounter?.add(1, attributes);
                serverRequestDuration?.record(durationMs, attributes);
                // Gateway writes one richer completion event after it knows
                // whether an upstream response was actually received.
                if (
                  status >= 400 &&
                  identity.service !== 'api-gateway' &&
                  !(identity.service === 'pricing-svc' && status >= 500)
                )
                  logFields(status >= 500 ? 'error' : 'warn', {
                    eventName: 'http.server.request.failed',
                    method,
                    operationId: route,
                    correlationId: req.headers['x-correlation-id'],
                    durationMs,
                    status,
                    failureOrigin: 'service',
                    failurePhase: 'response',
                  });
              }),
            );
          },
          applyCustomAttributesOnSpan(span, req) {
            const route = req.route?.path;
            if (typeof route === 'string' && route.length < 180)
              span.setAttribute('http.route', route);
            const correlation = req.headers?.['x-correlation-id'];
            if (typeof correlation === 'string' && uuid.test(correlation)) {
              span.setAttribute('correlation_id', correlation);
              spanCorrelationIds.set(span, correlation);
            }
          },
        },
        postgreSql: { enabled: true, enhancedDatabaseReporting: false },
        azureSdk: { enabled: false },
        mongoDb: { enabled: false },
        mySql: { enabled: false },
        redis: { enabled: false },
        redis4: { enabled: false },
        console: { enabled: false },
        bunyan: { enabled: false },
        winston: { enabled: false },
        openaiAgents: { enabled: false },
        langchain: { enabled: false },
      },
      spanProcessors: [sanitizer],
      views: [
        {
          instrumentName: '*',
          attributeKeys: [
            'http.request.method',
            'http.response.status_code',
            'http.status_code',
            'db.system.name',
            'db.system',
            'messaging.system',
            'messaging.destination.name',
            'messaging.operation.name',
            'outcome',
            'signal',
          ],
          aggregationCardinalityLimit: 128,
        },
      ],
    });
    extraInstrumentation = new UndiciInstrumentation();
    extraInstrumentation.enable();
    // The distro imports core-tracing through its exporter before lazy ESM hooks can patch it.
    // Use the public Azure bridge once; this creates no additional telemetry provider.
    const [{ useInstrumenter }, { createOpenTelemetryInstrumenter }] =
      await Promise.all([
        import('@azure/core-tracing'),
        import('@azure/opentelemetry-instrumentation-azure-sdk'),
      ]);
    useInstrumenter(createOpenTelemetryInstrumenter());
    const w3c = new W3CTraceContextPropagator();
    propagation.disable();
    propagation.setGlobalPropagator({
      inject: (ctx, carrier, setter) => w3c.inject(ctx, carrier, setter),
      extract: (ctx, carrier, getter) =>
        config.trust ? w3c.extract(ctx, carrier, getter) : ctx,
      fields: () => w3c.fields(),
    });
    shutdown = shutdownMicrosoftOpenTelemetry;
    enabled = true;
    // Nest's own signal listeners close HTTP, workers and pools first; beforeExit flushes afterwards.
    process.once('beforeExit', () => {
      void shutdownTelemetry();
    });
    logFields('info', { code: 'OTEL_STARTED' });
  } catch {
    process.stderr.write('{"code":"OTEL_START_FAILED","level":"error"}\n');
  }
}

export async function shutdownTelemetry() {
  if (!shutdown) return;
  const stop = shutdown;
  shutdown = undefined;
  let timer;
  try {
    await Promise.race([
      stop(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, identity.timeout);
        timer.unref();
      }),
    ]);
  } catch {
    /* exporter failure never changes a business result */
  } finally {
    clearTimeout(timer);
    extraInstrumentation?.disable();
    enabled = false;
  }
}

export function setHttpRoute(route) {
  if (enabled) trace.getActiveSpan()?.setAttribute('g6.http.route', route);
}

export function setCorrelationId(correlationId) {
  if (enabled && uuid.test(correlationId)) {
    const span = trace.getActiveSpan();
    span?.setAttribute('correlation_id', correlationId);
    if (span) spanCorrelationIds.set(span, correlationId);
  }
}

export function enrichLog(value, level = 'info') {
  if (!enabled) return value;
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { message: value };
  return { ...record, ...logFields(level, record) };
}

export function logFields(level = 'info', record = {}) {
  if (!enabled) return {};
  const activeSpan = trace.getSpan(context.active());
  const span = activeSpan?.spanContext();
  const fields = {
    timestamp: new Date().toISOString(),
    service: identity.service,
    environment: identity.environment,
    version: identity.version,
    revision: identity.revision,
    operation:
      record.code === 'OTEL_STARTED'
        ? 'telemetry.start'
        : typeof record.status === 'number'
          ? 'http.request'
          : 'runtime.event',
    outcome:
      typeof record.status !== 'number'
        ? 'observed'
        : record.status >= 500
          ? 'server_error'
          : record.status >= 400
            ? 'client_error'
            : record.status === 202
              ? 'accepted'
              : 'responded',
    ...(span ? { trace_id: span.traceId, span_id: span.spanId } : {}),
    ...(typeof record.correlationId === 'string' && uuid.test(record.correlationId)
      ? { correlation_id: record.correlationId }
      : typeof record.correlation_id === 'string' && uuid.test(record.correlation_id)
        ? { correlation_id: record.correlation_id }
        : activeSpan && spanCorrelationIds.has(activeSpan)
          ? { correlation_id: spanCorrelationIds.get(activeSpan) }
        : {}),
    ...(typeof record.eventName === 'string' && /^[\w.-]{1,120}$/.test(record.eventName)
      ? { event_name: record.eventName }
      : {}),
    ...(typeof record.operationId === 'string' && /^[A-Za-z0-9_./{}:-]{1,180}$/.test(record.operationId)
      ? { operation_id: record.operationId }
      : {}),
    ...(typeof record.clientId === 'string' && /^[\w.-]{1,100}$/.test(record.clientId)
      ? { client_id: record.clientId }
      : {}),
    ...(typeof record.status === 'number' ? { status: record.status } : {}),
    ...(typeof record.durationMs === 'number' ? { duration_ms: record.durationMs } : {}),
    ...(typeof record.failureCategory === 'string' && /^[\w.-]{1,100}$/.test(record.failureCategory)
      ? { failure_category: record.failureCategory }
      : {}),
  };
  // Export only bounded operational fields, never the original logger's arbitrary message.
  const attributes = normalizeDiagnosticRecord(record).attributes;
  for (const key of [
    'correlationId',
    'correlation_id',
    'operation_id',
    'message_id',
    'causation_id',
  ])
    if (uuid.test(record[key] ?? ''))
      attributes[
        key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
      ] = record[key];
  for (const key of ['status', 'durationMs', 'duration_ms'])
    if (typeof record[key] === 'number' && Number.isFinite(record[key]))
      attributes[key] = record[key];
  attributes.service = fields.service;
  attributes.environment = fields.environment;
  attributes.version = fields.version;
  attributes.revision = fields.revision;
  for (const key of ['operation', 'outcome']) attributes[key] = fields[key];
  const order = ['debug', 'info', 'warn', 'error'];
  const normalizedLevel =
    normalizeDiagnosticRecord(record).severity ??
    (order.includes(level) ? level : 'info');
  if (
    !(typeof record.status === 'number' && record.status < 400) &&
    order.indexOf(normalizedLevel) >= order.indexOf(identity.level)
  )
    logs.getLogger('g6.operational').emit({
      body: record.code === 'OTEL_STARTED' ? 'G6_OTEL_STARTED' : 'G6_OPERATION',
      severityText: normalizedLevel,
      severityNumber: {
        debug: SeverityNumber.DEBUG,
        info: SeverityNumber.INFO,
        warn: SeverityNumber.WARN,
        error: SeverityNumber.ERROR,
      }[normalizedLevel],
      attributes: { ...attributes, ...fields },
      context: context.active(),
    });
  return fields;
}

export function recordSignal(signal) {
  if (
    enabled &&
    /^(?:AMQP|OUTBOX|INBOX|MASTER_BARRIER)_[A-Z_]{1,64}$/.test(signal)
  )
    metrics
      .getMeter('g6.catalog')
      .createCounter('g6.catalog.signals')
      .add(1, { signal });
}

export const telemetryLifecycle = {
  provide: 'G6TelemetryLifecycle',
  useValue: { onApplicationShutdown: shutdownTelemetry },
};

/** Enrich SDK-owned process spans and record observed redelivery; never ACK, retry or resend. */
export function observeReceiver(receiver) {
  if (!enabled) return receiver;
  return new Proxy(receiver, {
    get(target, property) {
      if (property === 'subscribe')
        return (handlers, options) =>
          target.subscribe(
            {
              ...handlers,
              async processMessage(message) {
                try {
                  const span = trace.getActiveSpan();
                  const ids = {
                    message_id: String(message.messageId ?? ''),
                    correlation_id: String(message.correlationId ?? ''),
                  };
                  let envelope;
                  if (
                    message.body &&
                    typeof message.body === 'object' &&
                    !Buffer.isBuffer(message.body) &&
                    !(message.body instanceof Uint8Array)
                  )
                    envelope = message.body;
                  else if (
                    Buffer.isBuffer(message.body) &&
                    message.body.length <= 256 * 1024
                  ) {
                    try {
                      envelope = JSON.parse(message.body.toString('utf8'));
                    } catch {
                      /* invalid envelope belongs to the business handler */
                    }
                  }
                  for (const key of ['operation_id', 'causation_id'])
                    ids[key] = envelope?.[key];
                  for (const [key, value] of Object.entries(ids))
                    if (uuid.test(value ?? '')) span?.setAttribute(key, value);
                  if (message.deliveryCount > 0)
                    metrics
                      .getMeter('g6.messaging')
                      .createCounter('g6.messaging.redeliveries')
                      .add(1, {
                        'messaging.destination.name': destinations.has(
                          target.entityPath,
                        )
                          ? target.entityPath
                          : 'other',
                      });
                  logFields('info', ids);
                } catch {
                  /* telemetry must not alter settlement */
                }
                return handlers.processMessage(message);
              },
            },
            options,
          );
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
