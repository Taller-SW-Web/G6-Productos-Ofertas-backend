import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { resolve } from 'node:path';
import { ApiGatewayModule } from '../src/api-gateway.module.js';
import { GatewayIdentity } from '../src/routing/gateway-identity.js';
import {
  GATEWAY_SETTINGS,
  type GatewaySettings,
} from '../src/routing/gateway-settings.js';
import { PriceAuditSvcModule } from '../../price-audit-svc/src/price-audit-svc.module.js';
import { AuditRepository } from '../../price-audit-svc/src/persistence/audit.repository.js';
import { AUDIT_EXPORT_WORKER } from '../../price-audit-svc/src/http/audit.controller.js';
import { AuditPersistenceError } from '../../price-audit-svc/src/http/audit-http.error.js';
import { SignedUser } from '../../price-audit-svc/test/signed-user.js';

describe('P0-01 Price Audit → Gateway HTTP → consumidor Frontend', () => {
  const identity = new SignedUser();
  let provider: INestApplication, gateway: INestApplication;
  let available = false;
  const createExport = vi.fn().mockRejectedValue(new AuditPersistenceError());
  let origin: string;
  beforeAll(async () => {
    await identity.start();
    const audit = await Test.createTestingModule({
      imports: [
        PriceAuditSvcModule.forRoot({
          NODE_ENV: 'test',
          PORT: '3003',
          DATABASE_URL: 'postgresql://audit:unused@127.0.0.1/isolated_test',
          AUTH_ISSUER: identity.issuer,
          AUTH_JWKS_URL: identity.issuer + '/jwks',
        }),
      ],
    })
      .overrideProvider(AuditRepository)
      .useValue({ createExport })
      .overrideProvider(AUDIT_EXPORT_WORKER)
      .useValue({
        supports: () => available,
        ready: async () => true,
        wake: () => undefined,
      })
      .compile();
    provider = audit.createNestApplication({ logger: false });
    await provider.listen(0, '127.0.0.1');
    const settings: GatewaySettings = {
      upstreams: { 'price-audit-svc': await provider.getUrl() },
      timeoutMs: 5000,
      maxBytes: 1024 * 1024,
      issuer: identity.issuer,
      jwksUrl: identity.issuer + '/jwks',
      publicOperations: [],
      demoNoAuthEnabled: false,
      securityMode: 'G7_AUTHENTICATED',
    };
    const module = await Test.createTestingModule({
      imports: [ApiGatewayModule],
    })
      .overrideProvider(GATEWAY_SETTINGS)
      .useValue(settings)
      .overrideProvider(GatewayIdentity)
      .useValue(new GatewayIdentity(settings))
      .compile();
    gateway = module.createNestApplication({
      logger: false,
      bodyParser: false,
    });
    await gateway.listen(0, '127.0.0.1');
    origin = await gateway.getUrl();
  });
  afterAll(async () => {
    await gateway?.close();
    await provider?.close();
    await identity.stop();
  });
  async function request() {
    return fetch(origin + '/api/v1/auditoria-precios/exportaciones', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + identity.token(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ formato: 'PDF' }),
    });
  }
  it('preserva HTTP503, problem+json y EXPORTACION_NO_ADMITIDA sin intentar INSERT', async () => {
    const response = await request();
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain(
      'application/problem+json',
    );
    expect(await response.json()).toMatchObject({
      status: 503,
      code: 'EXPORTACION_NO_ADMITIDA',
    });
    expect(createExport).not.toHaveBeenCalled();
  });
  it.skipIf(!process.env.G6_FRONTEND_ROOT)(
    'el adapter real de Frontend distingue preadmisión de fallo incierto',
    async () => {
      const { createHttpAuditRepository } = await import(
        resolve(
          process.env.G6_FRONTEND_ROOT!,
          'src/features/price-audit/adapters/httpAuditRepository.ts',
        )
      );
      const repository = createHttpAuditRepository({
        request: (path: string, init: RequestInit) =>
          fetch(origin + path, {
            ...init,
            headers: {
              ...init.headers,
              Authorization: 'Bearer ' + identity.token(),
            },
          }),
      });
      const input = {
        format: 'PDF',
        filters: {
          sku: '',
          desde: '',
          hasta: '',
          usuarioId: '',
          canal: '',
          batchId: '',
        },
      };
      await expect(
        repository.requestExport(input, new AbortController().signal),
      ).rejects.toMatchObject({ kind: 'unavailable' });
      available = true;
      try {
        await expect(
          repository.requestExport(input, new AbortController().signal),
        ).rejects.toMatchObject({ kind: 'unknown' });
      } finally {
        available = false;
      }
    },
  );
});
