import {
  Catch,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { PricingPersistenceError } from '../persistence/persistence.error.js';
import { PriceRuleError, type PriceErrorCode } from '../domain/price.js';
import { logFields } from '@g6/observability';

const ruleStatus: Record<PriceErrorCode, number> = {
  PRECIO_INVALIDO: 422,
  OFERTA_INVALIDA: 422,
  ACCION_OFERTA_INVALIDA: 422,
  SCOPE_PRECIO_INVALIDO: 422,
  VALIDACION: 400,
  MOTIVO_CAMBIO_REQUERIDO: 400,
  PRECIO_NO_ENCONTRADO: 404,
  VERSION_CONFLICT: 409,
  VIGENCIA_SUPERPUESTA: 409,
  IDEMPOTENCY_CONFLICT: 409,
};

export class PricingHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

@Catch()
export class PricingHttpFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const failure =
      error instanceof PricingHttpError
        ? error
        : error instanceof PricingPersistenceError
          ? new PricingHttpError(503, 'SERVICIO_NO_DISPONIBLE')
          : error instanceof PriceRuleError
            ? new PricingHttpError(ruleStatus[error.code], error.code)
            : new PricingHttpError(500, 'ERROR_INTERNO');
    if (failure.status >= 500) {
      const request = http.getRequest<{
        method?: string;
        route?: { path?: string };
      }>();
      const persistence =
        error instanceof PricingPersistenceError ? error : undefined;
      const sqlState = persistence?.sqlState;
      const category = persistence
        ? persistence.clientTimeout
          ? 'query_timeout'
          : sqlState === '53300'
            ? 'pool_exhausted'
            : sqlState?.startsWith('08')
              ? 'connection_failure'
              : sqlState === '57014'
                ? 'query_cancelled_or_timeout'
                : sqlState?.startsWith('23')
                  ? 'constraint_violation'
                  : 'persistence_failure'
        : error instanceof Error
          ? error.name === 'AbortError' || error.name === 'TimeoutError'
            ? 'dependency_timeout'
            : 'internal_error'
          : 'internal_error';
      logFields('error', {
        eventName: 'pricing.http.failure',
        operationId: request.route?.path,
        method: request.method,
        status: failure.status,
        failureOrigin: persistence ? 'postgresql' : 'pricing-svc',
        failurePhase: persistence ? 'persistence' : 'request',
        failureCategory: category,
        sqlState: /^[0-9A-Z]{5}$/.test(sqlState ?? '') ? sqlState : undefined,
        clientTimeout: persistence?.clientTimeout,
        correlationId: response.getHeader('X-Correlation-Id'),
      });
    }
    response
      .status(failure.status)
      .type('application/problem+json')
      .json({
        title: failure.code,
        status: failure.status,
        code: failure.code,
        correlationId: response.getHeader('X-Correlation-Id'),
      });
  }
}
