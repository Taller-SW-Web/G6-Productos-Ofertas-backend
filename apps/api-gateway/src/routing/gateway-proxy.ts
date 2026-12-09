import { logFields, setCorrelationId, setHttpRoute } from '@g6/observability';
import { isIP } from 'node:net';
import { randomUUID } from 'node:crypto';
import { finished } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import { CONTRACT_ROUTES } from './contract-routes.js';
import { G5_H5_ROUTES } from './g5-h5-routes.js';
import { H6_ROUTES, H6_RUNTIME_RESPONSE_CODE_EXTENSIONS } from './h6-routes.js';
import {
  GatewayFailure,
  GatewayIdentity,
  isDemoBypassRoute,
} from './gateway-identity.js';
import { GATEWAY_SETTINGS, type GatewaySettings } from './gateway-settings.js';
import type { ContractRoute } from './contract-route.js';
import { readLimitedResponse } from './bounded-response.js';
import { sendGatewayProblem } from './gateway-problem.js';
import { streamedRequest } from './streamed-request.js';
import { streamFileResponse } from './streamed-response.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function bySpecificity(a: ContractRoute, b: ContractRoute): number {
  return (
    (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0)
  );
}
function applyH6RuntimeExtensions(route: ContractRoute): ContractRoute {
  const extra = H6_RUNTIME_RESPONSE_CODE_EXTENSIONS[route.operationId];
  if (!extra) return route;
  return {
    ...route,
    responses: Object.fromEntries(
      Object.entries(route.responses).map(([status, existing]) => {
        const extraCodes = extra[status];
        return [
          status,
          extraCodes
            ? {
                ...existing,
                codes: [...new Set([...existing.codes, ...extraCodes])],
              }
            : existing,
        ];
      }),
    ),
  };
}

const routes = [...CONTRACT_ROUTES, ...H6_ROUTES]
  .map(applyH6RuntimeExtensions)
  .sort(bySpecificity);
const routesWithG5H5 = [...CONTRACT_ROUTES, ...G5_H5_ROUTES, ...H6_ROUTES]
  .map(applyH6RuntimeExtensions)
  .sort(bySpecificity);

export function matchContractRoute(
  method: string,
  path: string,
  g5H5Enabled = false,
): ContractRoute | undefined {
  if (/\\|%00/i.test(path)) return undefined;
  const actual = path.split('/');
  try {
    if (actual.some((value) => ['.', '..'].includes(decodeURIComponent(value))))
      return undefined;
  } catch {
    return undefined;
  }
  return (g5H5Enabled ? routesWithG5H5 : routes).find(
    (route) =>
      route.method === method &&
      route.path.split('/').length === actual.length &&
      route.path
        .split('/')
        .every((part, i) =>
          part.startsWith('{')
            ? actual[i].length > 0 &&
              ((part === '{sku}' && method === 'GET') ||
                !/%2f|%5c/i.test(actual[i]))
            : part === actual[i],
        ),
  );
}

/** Demo requests are accepted only from the Gateway's private TCP peer. */
export function isRestrictedDemoPeer(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.startsWith('::ffff:')
    ? address.slice('::ffff:'.length)
    : address;
  if (isIP(normalized) === 4) {
    const octets = normalized.split('.').map(Number);
    return (
      octets[0] === 10 ||
      octets[0] === 127 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168)
    );
  }
  if (isIP(normalized) !== 6) return false;
  const first = Number.parseInt(normalized.split(':')[0] || '0', 16);
  return normalized === '::1' || (first >= 0xfc00 && first <= 0xfdff);
}

async function readRequest(
  req: Request,
  max: number,
  signal: AbortSignal,
): Promise<Buffer> {
  if ('rawBody' in req && Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (req.body !== undefined) return Buffer.from(JSON.stringify(req.body));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', data);
      req.off('end', end);
      req.off('error', fail);
      req.off('aborted', fail);
      signal.removeEventListener('abort', abort);
    };
    const fail = () => {
      cleanup();
      reject(new GatewayFailure(503, 'SERVICIO_NO_DISPONIBLE'));
    };
    const abort = () => {
      req.resume();
      fail();
    };
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        cleanup();
        req.resume();
        reject(new GatewayFailure(400, 'VALIDACION'));
      } else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    req.on('data', data);
    req.on('end', end);
    req.on('error', fail);
    req.on('aborted', fail);
  });
}

@Injectable()
export class GatewayProxy {
  constructor(
    @Inject(GATEWAY_SETTINGS) private readonly settings: GatewaySettings,
    private readonly identity: GatewayIdentity,
  ) {}

  async forward(req: Request, res: Response): Promise<void> {
    const startedAt = Date.now();
    const path = req.originalUrl.split('?')[0];
    const route = matchContractRoute(
      req.method,
      path,
      this.settings.g5H5Enabled === true,
    );
    const incomingCorrelation = req.header('x-correlation-id');
    const correlationId =
      incomingCorrelation && uuid.test(incomingCorrelation)
        ? incomingCorrelation
        : randomUUID();
    res.setHeader('X-Correlation-Id', correlationId);
    setCorrelationId(correlationId);
    let finalStatus = 500;
    let resultOrigin: 'gateway' | 'provider' = 'gateway';
    let failureOrigin: 'gateway' | 'provider' | null = null;
    let transportState: 'completed' | 'aborted' | 'failed' | 'rejected' =
      'completed';
    let upstreamReached = false;
    let upstreamStatus: number | null = null;
    let preUpstreamOutcome: string | null = null;
    let clientId: string | null = null;
    let authnResult = 'not_attempted';
    let authzResult = 'not_attempted';
    let failureCategory: string | null = null;
    let failurePhase = 'routing';
    let clientCancelled = false;
    if (!route) {
      finalStatus = 404;
      transportState = 'rejected';
      failureOrigin = 'gateway';
      preUpstreamOutcome = 'route_not_found';
      res.status(404).end();
      process.stdout.write(
        JSON.stringify({
          ...logFields(finalStatus >= 500 ? 'error' : 'info', {
            eventName: 'gateway.request.completed',
            correlationId,
            operationId: null,
            method: req.method,
            owner: null,
            status: finalStatus,
            durationMs: Math.max(0, Date.now() - startedAt),
            transportState,
            resultOrigin,
            failureOrigin,
            failurePhase,
            failureCategory: 'route_not_found',
            upstreamReached,
            preUpstreamOutcome,
          }),
          service: 'api-gateway',
          event: 'gateway_request',
          operationId: null,
          method: req.method,
          owner: null,
          status: finalStatus,
          transportState,
          durationMs: Math.max(0, Date.now() - startedAt),
          correlationId,
          resultOrigin,
          failureOrigin,
          upstreamReached,
          preUpstreamOutcome,
        }) + '\n',
      );
      return;
    }
    setHttpRoute(route.path);
    if (route.operationId === 'conciliarImportacionGeneralPorCorrelacion')
      res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.settings.timeoutMs);
    const disconnected = () => {
      if (!res.writableEnded) {
        clientCancelled = true;
        controller.abort();
      }
    };
    res.on('close', disconnected);
    let upload: ReturnType<typeof streamedRequest> | undefined;
    try {
      const bypass = isDemoBypassRoute(route, this.settings);
      if (bypass && !isRestrictedDemoPeer(req.socket.remoteAddress)) {
        preUpstreamOutcome = 'forbidden';
        throw new GatewayFailure(403, 'SCOPE_INSUFICIENTE');
      }
      const uniqueHeaders = new Set([
        ...(!bypass ? ['authorization'] : []),
        'x-correlation-id',
        'idempotency-key',
        ...route.headers.map((h) => h.name),
      ]);
      for (const name of uniqueHeaders) {
        let count = 0;
        for (let i = 0; i < req.rawHeaders.length; i += 2)
          if (req.rawHeaders[i].toLowerCase() === name) count++;
        if (count > 1) {
          preUpstreamOutcome = 'validation_failed';
          throw new GatewayFailure(400, 'VALIDACION');
        }
      }
      if (incomingCorrelation && !uuid.test(incomingCorrelation)) {
        preUpstreamOutcome = 'validation_failed';
        throw new GatewayFailure(400, 'VALIDACION');
      }
      const authorization = bypass ? undefined : req.header('authorization');
      try {
        failurePhase = 'authentication';
        const identity = await this.identity.authorize(route, authorization);
        authnResult = 'authenticated';
        authzResult = 'authorized';
        if (identity.tipo === 'servicio' && typeof identity.sub === 'string')
          clientId = identity.sub;
      } catch (authError: unknown) {
        if (authError instanceof GatewayFailure) {
          preUpstreamOutcome =
            authError.status === 401
              ? 'auth_failed'
              : authError.status === 403
                ? 'forbidden'
                : 'auth_unavailable';
        } else {
          preUpstreamOutcome = 'auth_unavailable';
        }
        authnResult =
          authError instanceof GatewayFailure && authError.status === 401
            ? 'rejected'
            : preUpstreamOutcome === 'auth_unavailable'
              ? 'dependency_unavailable'
              : 'not_authorized';
        authzResult =
          preUpstreamOutcome === 'forbidden'
            ? 'insufficient_scope'
            : 'not_authorized';
        failureCategory =
          preUpstreamOutcome === 'auth_unavailable'
            ? 'g7_jwks_unavailable'
            : preUpstreamOutcome === 'forbidden'
              ? 'scope_insufficient'
              : 'authentication_rejected';
        throw authError;
      }
      const base = this.settings.upstreams[route.service];
      if (!base) {
        preUpstreamOutcome = 'upstream_not_configured';
        failurePhase = 'upstream_configuration';
        failureCategory = 'upstream_not_configured';
        throw new GatewayFailure(503, 'SERVICIO_NO_DISPONIBLE');
      }
      const headers: Record<string, string> = {
        accept: req.header('accept') ?? 'application/json',
        'x-correlation-id': correlationId,
      };
      if (authorization) headers.authorization = authorization;
      for (const header of route.headers) {
        const value =
          header.name === 'x-correlation-id'
            ? correlationId
            : req.header(header.name);
        if (
          (header.required && !value) ||
          (value &&
            ((header.minLength !== undefined &&
              value.length < header.minLength) ||
              (header.maxLength !== undefined &&
                value.length > header.maxLength)))
        ) {
          preUpstreamOutcome = 'validation_failed';
          throw new GatewayFailure(400, 'VALIDACION');
        }
        if (value) headers[header.name] = value;
      }
      const contentType = req.header('content-type');
      if (contentType) {
        if (
          !route.requestTypes.includes(
            contentType.split(';')[0].trim().toLowerCase(),
          )
        ) {
          preUpstreamOutcome = 'validation_failed';
          throw new GatewayFailure(400, 'VALIDACION');
        }
        headers['content-type'] = contentType;
      }
      // File owners enforce their contractual limits (including brand logos).
      // The JSON buffer budget does not apply to multipart files or framing.
      const streamsMultipart = route.requestTypes.includes(
        'multipart/form-data',
      );
      let body: RequestInit['body'];
      if (streamsMultipart) {
        upload = streamedRequest(req);
        body = upload.body;
      } else {
        const buffered = await readRequest(
          req,
          this.settings.maxBytes,
          controller.signal,
        );
        if (buffered.length > this.settings.maxBytes) {
          preUpstreamOutcome = 'validation_failed';
          throw new GatewayFailure(400, 'VALIDACION');
        }
        if (buffered.length && !['GET', 'HEAD'].includes(route.method))
          body = new Uint8Array(buffered).buffer;
      }
      const init: RequestInit & { duplex?: 'half' } = {
        method: route.method,
        headers,
        redirect: 'manual',
        signal: controller.signal,
        body,
        ...(upload ? { duplex: 'half' as const } : {}),
      };
      // Native fetch is instrumented once by Undici. It injects the active W3C
      // client context, including tracestate; injecting here would duplicate it.
      failurePhase = 'upstream_request';
      const response = await fetch(new URL(req.originalUrl, base), init);
      upstreamReached = true;
      upstreamStatus = response.status;
      failurePhase = 'upstream_response';
      const contractResponse = route.responses[String(response.status)];
      if (
        !contractResponse ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel();
        failureCategory = 'upstream_invalid_response';
        throw new GatewayFailure(503, 'SERVICIO_NO_DISPONIBLE');
      }
      for (const header of contractResponse.headers) {
        if (
          route.operationId === 'conciliarImportacionGeneralPorCorrelacion' &&
          header.toLowerCase() === 'cache-control'
        )
          continue;
        const value = response.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      if (response.status >= 400) {
        const payload = await readLimitedResponse(
          response,
          this.settings.maxBytes,
        );
        if (upload && !req.readableEnded) {
          // Discard remaining bytes before ending the response: otherwise an
          // early 413 can reset a client still uploading a large multipart.
          upload.close();
          await finished(req, { signal: controller.signal, cleanup: true });
        }
        let code = '';
        let providerProblemType: unknown;
        try {
          const problem: unknown = JSON.parse(payload.toString('utf8'));
          if (
            problem &&
            typeof problem === 'object' &&
            'code' in problem &&
            typeof problem.code === 'string'
          ) {
            code = problem.code;
            if (
              'type' in problem &&
              'status' in problem &&
              problem.status === response.status &&
              response.headers.get('content-type')?.split(';')[0] ===
                'application/problem+json'
            )
              providerProblemType = problem.type;
          }
        } catch {
          /* Never forward raw upstream failures. */
        }
        resultOrigin = 'provider';
        failureOrigin = 'provider';
        failureCategory =
          response.status >= 500 ? 'upstream_5xx' : 'upstream_rejected';
        transportState = 'rejected';
        finalStatus = sendGatewayProblem(
          res,
          route,
          response.status,
          code,
          correlationId,
          'provider',
          providerProblemType,
        ).status;
        return;
      }
      const responseType = response.headers
        .get('content-type')
        ?.split(';')[0]
        .trim()
        .toLowerCase();
      if (
        response.status !== 204 &&
        (!responseType || !contractResponse.types.includes(responseType))
      ) {
        failureCategory = 'upstream_invalid_content_type';
        throw new GatewayFailure(503, 'SERVICIO_NO_DISPONIBLE');
      }
      if (responseType)
        res.setHeader('Content-Type', response.headers.get('content-type')!);
      if (responseType && responseType !== 'application/json') {
        resultOrigin = 'provider';
        finalStatus = response.status;
        res.status(response.status);
        await streamFileResponse(response, res, controller.signal);
        transportState = 'completed';
        return;
      }
      const payload = await readLimitedResponse(
        response,
        this.settings.maxBytes,
      );
      resultOrigin = 'provider';
      finalStatus = response.status;
      transportState = 'completed';
      res.status(response.status).send(payload);
    } catch (error: unknown) {
      const failure =
        error instanceof GatewayFailure
          ? error
          : new GatewayFailure(503, 'SERVICIO_NO_DISPONIBLE');
      if (!failureCategory) {
        const failureWithCause = error as NodeJS.ErrnoException & {
          cause?: NodeJS.ErrnoException;
        };
        const code =
          typeof failureWithCause?.code === 'string'
            ? failureWithCause.code
            : typeof failureWithCause?.cause?.code === 'string'
              ? failureWithCause.cause.code
              : '';
        const name = error instanceof Error ? error.name : '';
        failureCategory =
          clientCancelled || req.aborted
            ? 'client_cancelled'
            : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
              ? 'dns_failure'
              : code === 'ECONNREFUSED'
                ? 'connection_refused'
                : [
                      'ECONNRESET',
                      'EHOSTUNREACH',
                      'ENETUNREACH',
                      'EPIPE',
                    ].includes(code)
                  ? 'connection_failure'
                  : /^(?:ERR_TLS_|CERT_|UNABLE_TO_|SELF_SIGNED_CERT|DEPTH_ZERO)/.test(
                        code,
                      )
                    ? 'tls_failure'
                    : code === 'ETIMEDOUT' || name === 'TimeoutError'
                      ? 'timeout'
                      : name === 'AbortError'
                        ? clientCancelled || req.aborted
                          ? 'client_cancelled'
                          : 'gateway_timeout'
                        : preUpstreamOutcome === 'auth_unavailable'
                          ? 'g7_jwks_unavailable'
                          : preUpstreamOutcome === 'forbidden'
                            ? 'scope_insufficient'
                            : preUpstreamOutcome === 'validation_failed'
                              ? 'request_validation'
                              : preUpstreamOutcome === 'auth_failed'
                                ? 'authentication_rejected'
                                : preUpstreamOutcome ===
                                    'upstream_not_configured'
                                  ? 'upstream_not_configured'
                                  : upstreamReached
                                    ? 'upstream_failure_unclassified'
                                    : 'gateway_internal';
      }
      failurePhase = failurePhase === 'routing' ? 'gateway' : failurePhase;
      failureOrigin = 'gateway';
      if (!res.destroyed && !res.headersSent) {
        resultOrigin = 'gateway';
        transportState = controller.signal.aborted ? 'aborted' : 'rejected';
        if (controller.signal.aborted) res.setHeader('Connection', 'close');
        finalStatus = sendGatewayProblem(
          res,
          route,
          failure.status,
          failure.code,
          correlationId,
          'gateway',
        ).status;
      } else {
        transportState = controller.signal.aborted ? 'aborted' : 'failed';
      }
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
      upload?.close();
      process.stdout.write(
        JSON.stringify({
          ...logFields(
            finalStatus >= 500 ? 'error' : finalStatus >= 400 ? 'warn' : 'info',
            {
              eventName: 'gateway.request.completed',
              correlationId,
              clientId,
              operationId: route.operationId,
              method: route.method,
              owner: route.service,
              destination: route.service,
              scopeRequired: route.scope,
              authnResult,
              authzResult,
              status: finalStatus,
              upstreamStatus,
              durationMs: Math.max(0, Date.now() - startedAt),
              transportState,
              resultOrigin,
              failureOrigin,
              failurePhase,
              failureCategory,
              upstreamReached,
              preUpstreamOutcome,
            },
          ),
          service: 'api-gateway',
          event: 'gateway_request',
          operationId: route.operationId,
          method: route.method,
          owner: route.service,
          status: finalStatus,
          transportState,
          durationMs: Math.max(0, Date.now() - startedAt),
          correlationId,
          resultOrigin,
          failureOrigin,
          upstreamReached,
          preUpstreamOutcome,
        }) + '\n',
      );
    }
  }
}
