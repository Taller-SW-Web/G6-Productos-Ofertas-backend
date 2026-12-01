import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { CatalogContextHttp } from './catalog-context.js';
import { validateEnvironment } from '../config/environment.js';
import { createH4CatalogClient } from './h4-catalog-client.js';

describe('Pricing -> Catalog: contrato HTTP privado', () => {
  let server: Server;
  let origin: string;
  let status = 200;
  let type = 'application/json';
  let body: unknown;
  let raw: string | undefined;
  let delay = 0;
  let received: {
    url?: string;
    authorization?: string;
    method?: string;
    body?: string;
  }[];
  const sku = '0001 /á,?';
  const config = () => ({
    nodeEnv: 'test' as const,
    port: 3002,
    databaseUrl: 'unused',
    databaseSsl: false as const,
    catalogUrl: origin,
    securityMode: 'G7_AUTHENTICATED' as const,
    publicOperations: [] as readonly string[],
  });
  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push({
          url: req.url,
          method: req.method,
          authorization: req.headers.authorization,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const respond = () => {
          res.writeHead(status, {
            'content-type': type,
            location: origin + '/redirect',
          });
          res.end(raw ?? JSON.stringify(body));
        };
        if (delay) setTimeout(respond, delay);
        else respond();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Fixture HTTP sin puerto');
    origin = `http://127.0.0.1:${address.port}`;
  });
  beforeEach(() => {
    status = 200;
    type = 'application/json';
    raw = undefined;
    delay = 0;
    received = [];
    body = {
      sku,
      productId: 'product',
      isVariant: false,
      active: true,
      eligible: true,
    };
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it.each([false, true])(
    'conserva SKU opaco y variante=%s con credencial propia',
    async (isVariant) => {
      body = {
        sku,
        productId: 'product',
        isVariant,
        active: true,
        eligible: true,
      };
      expect(
        await new CatalogContextHttp(
          config(),
          async () => 'fixture-service-token',
        ).resolve(sku),
      ).toEqual(body);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        method: 'GET',
        url: `/api/v1/productos/skus/${encodeURIComponent(sku)}/contexto`,
        authorization: 'Bearer fixture-service-token',
      });
    },
  );
  it.each([
    [false, false],
    [true, false],
  ])('conserva flags active=%s eligible=%s', async (active, eligible) => {
    body = { sku, productId: 'product', isVariant: true, active, eligible };
    expect(
      await new CatalogContextHttp(
        {
          ...config(),
        },
        async () => 'fixture-service-token',
      ).resolve(sku),
    ).toEqual(body);
    expect(received[0].authorization).toBe('Bearer fixture-service-token');
  });
  it('uses only its fixed public context read in Phase 1 and never downgrades phases 2/3', async () => {
    const tokens = vi.fn(async () => 'unused');
    await expect(
      new CatalogContextHttp(
        {
          ...config(),
          securityMode: 'PUBLIC_READ_ONLY',
          publicOperations: ['consultarPrecios'],
        },
        tokens,
      ).resolve(sku, randomUUID(), 'consultarPrecios'),
    ).resolves.toEqual(body);
    expect(received[0].authorization).toBe('Bearer unused');
    expect(tokens).toHaveBeenCalled();
    for (const securityMode of ['SIMULATED_AUTH', 'G7_AUTHENTICATED'] as const)
      await expect(
        new CatalogContextHttp({
          ...config(),
          securityMode,
          publicOperations: [],
        }).resolve(sku),
      ).rejects.toMatchObject({ status: 503 });
    expect(received).toHaveLength(1);
  });
  it('requiere credencial técnica incluso para lecturas de precio autorizadas en H5', async () => {
    for (const operation of ['consultarPrecios', 'obtenerPrecioSku']) {
      received = [];
      await expect(
        new CatalogContextHttp(
          {
            ...config(),
            securityMode: 'PUBLIC_READ_ONLY',
            publicOperations: [operation],
          },
          async () => 'service-token',
        ).resolve(
          sku,
          randomUUID(),
          operation as 'consultarPrecios' | 'obtenerPrecioSku',
        ),
      ).resolves.toMatchObject({ sku });
      expect(received[0].authorization).toBe('Bearer service-token');
    }

    received = [];
    await expect(
      new CatalogContextHttp({
        ...config(),
        securityMode: 'PUBLIC_READ_ONLY',
        publicOperations: ['listarProgramacionesPrecioSku'],
      }).resolve(sku),
    ).rejects.toMatchObject({ status: 503 });
    expect(received).toEqual([]);
  });
  it('declara batch privado solo para G7 y mantiene SIMULATED_AUTH por GET técnico', async () => {
    const g7 = new CatalogContextHttp(config(), async () => 'service-token');
    expect(g7.batchMode).toBe('G7_AUTHENTICATED');

    const simulated = new CatalogContextHttp(
      {
        ...config(),
        securityMode: 'SIMULATED_AUTH',
      },
      async () => 'simulated-service-token',
    );
    expect(simulated.batchMode).toBeUndefined();
    await expect(simulated.resolve(sku)).resolves.toMatchObject({ sku });
    expect(received[0]).toMatchObject({
      method: 'GET',
      authorization: 'Bearer simulated-service-token',
    });
  });
  it('mantiene el cliente H4 histórico en GET individual y sin batch', async () => {
    const get = vi.fn(
      async (_sku: string, _headers: Record<string, string>) =>
        new Response(
          JSON.stringify({
            sku,
            productId: 'product',
            isVariant: false,
            active: true,
            eligible: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    const h4 = { get } as unknown as ReturnType<typeof createH4CatalogClient>;
    const context = new CatalogContextHttp(
      { ...config(), catalogUrl: undefined },
      async () => 'historical-h4-jwt',
      h4,
    );
    expect(context.batchMode).toBeUndefined();
    await expect(context.resolve(sku)).resolves.toMatchObject({ sku });
    expect(get).toHaveBeenCalledOnce();
  });
  it('no reactiva H4 caducado ni cae a lectura pública', async () => {
    const h4 = createH4CatalogClient({
      PRICING_H4_SKU_ENABLED: 'true',
      G6_SECURITY_MODE: 'G7_AUTHENTICATED',
      PRICING_H4_SKU_UNTIL: '2026-11-07T00:00:00Z',
      PRICING_H4_SKU_ORIGIN: 'https://catalog.internal',
    });
    expect(h4).toBeUndefined();
    const context = new CatalogContextHttp(
      {
        ...config(),
        securityMode: 'G7_AUTHENTICATED',
        publicOperations: ['obtenerPrecioSku'],
      },
      async () => null,
      h4,
    );
    await expect(context.resolve(sku)).rejects.toMatchObject({ status: 503 });
    expect(received).toEqual([]);
  });
  it('solo traduce el 404 contractual a null', async () => {
    status = 404;
    type = 'application/problem+json';
    body = { status: 404, code: 'SKU_NO_ENCONTRADO' };
    expect(
      await new CatalogContextHttp(
        {
          ...config(),
        },
        async () => 'fixture-service-token',
      ).resolve(sku),
    ).toBeNull();
  });
  it.each([401, 403, 404, 503, 302])(
    'no oculta HTTP %s como ausencia',
    async (code) => {
      status = code;
      type = 'application/problem+json';
      body = { status: code, code: 'OTHER' };
      await expect(
        new CatalogContextHttp(
          {
            ...config(),
          },
          async () => 'fixture-service-token',
        ).resolve(sku),
      ).rejects.toMatchObject({ status: 503 });
      expect(received).toHaveLength(1);
    },
  );
  it.each([
    'invalid-json',
    'large',
    'wrong-sku',
    'missing-field',
    'wrong-type',
  ])('rechaza DTO %s', async (invalid) => {
    if (invalid === 'invalid-json') raw = '{';
    if (invalid === 'large') raw = ' '.repeat(65537);
    if (invalid === 'wrong-sku') body = { sku: 'other' };
    if (invalid === 'missing-field') body = { sku, productId: 'product' };
    if (invalid === 'wrong-type') type = 'text/plain';
    await expect(
      new CatalogContextHttp(
        config(),
        async () => 'fixture-service-token',
      ).resolve(sku),
    ).rejects.toMatchObject({ status: 503 });
  });
  it('falla cerrado sin URL o token, sin llamadas HTTP', async () => {
    for (const client of [
      new CatalogContextHttp(config()),
      new CatalogContextHttp({ ...config(), catalogUrl: undefined }),
    ]) {
      await expect(client.resolve(sku)).rejects.toMatchObject({ status: 503 });
    }
    expect(received).toEqual([]);
  });
  it('tolera latencia fría de Catalog superior a 2000 ms dentro del plazo de 3500 ms', async () => {
    delay = 2400;
    await expect(
      new CatalogContextHttp(
        config(),
        async () => 'fixture-service-token',
      ).resolve(sku),
    ).resolves.toEqual(body);
  }, 10_000);
  it('limita el tiempo de respuesta HTTP', async () => {
    delay = 3700;
    await expect(
      new CatalogContextHttp(
        config(),
        async () => 'fixture-service-token',
      ).resolve(sku),
    ).rejects.toMatchObject({ status: 503 });
  }, 10_000);
  it('resuelve un lote privado con identidades opacas, duplicados y ausencias por fila', async () => {
    const missing = 'SKU sin, coma / á?';
    const skus = [sku, missing, sku];
    const context = {
      sku,
      productId: 'product',
      isVariant: true,
      active: true,
      eligible: true,
    };
    body = {
      items: [
        { sku, status: 'FOUND', context },
        { sku: missing, status: 'SKU_NO_ENCONTRADO', context: null },
        { sku, status: 'FOUND', context },
      ],
    };
    const result = await new CatalogContextHttp(
      config(),
      async () => 'fixture-service-token',
    ).resolveBatch(skus, randomUUID());
    expect(result).toEqual([context, null, context]);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: '/api/v1/productos/skus/contexto/lote',
      authorization: 'Bearer fixture-service-token',
      body: JSON.stringify({ skus }),
    });
  });
  it.each([401, 403, 503])(
    'falla cerrado para rechazo del contexto batch HTTP %s sin retry',
    async (code) => {
      status = code;
      type = 'application/problem+json';
      body = { status: code, code: 'SERVICIO_NO_DISPONIBLE' };
      await expect(
        new CatalogContextHttp(
          config(),
          async () => 'fixture-service-token',
        ).resolveBatch([sku]),
      ).rejects.toMatchObject({ status: 503 });
      expect(received).toHaveLength(1);
    },
  );
  it('no utiliza una lectura pública ni una credencial humana para el contexto batch privado', async () => {
    for (const securityMode of [
      'PUBLIC_READ_ONLY',
      'SIMULATED_AUTH',
    ] as const) {
      await expect(
        new CatalogContextHttp(
          {
            ...config(),
            securityMode,
            publicOperations: ['consultarPrecios'],
          },
          async () => 'fixture-token',
        ).resolveBatch([sku]),
      ).rejects.toMatchObject({ status: 503 });
    }
    expect(received).toEqual([]);
  });
  it('no permite contexto batch cuando G7 técnico no está configurado', async () => {
    await expect(
      new CatalogContextHttp({
        ...config(),
      }).resolveBatch([sku]),
    ).rejects.toMatchObject({ status: 503 });
    expect(received).toEqual([]);
  });
  it('valida el origen configurado y permite solo HTTP loopback de pruebas', () => {
    const env = {
      NODE_ENV: 'test',
      PORT: '3002',
      DATABASE_URL: 'postgresql://fixture:fixture@localhost/fixture',
    };
    expect(
      validateEnvironment({ ...env, PRICING_CATALOG_URL: origin }).catalogUrl,
    ).toBe(origin);
    expect(() =>
      validateEnvironment({
        ...env,
        NODE_ENV: 'development',
        PRICING_CATALOG_URL: 'http://catalog-svc:3001',
      }),
    ).toThrow();
    for (const url of [
      'http://public.example',
      'https://user:pass@example.com',
      'https://example.com/path',
      'https://example.com/?query=1',
      'https://example.com/#hash',
    ]) {
      expect(() =>
        validateEnvironment({ ...env, PRICING_CATALOG_URL: url }),
      ).toThrow();
    }
  });
});
