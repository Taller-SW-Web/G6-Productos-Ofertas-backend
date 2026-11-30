import { readFileSync } from 'node:fs';
import { PHASE1_PUBLIC_OPERATION_IDS } from '../phase1-public-reads.js';
import { X509Certificate } from 'node:crypto';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';
import {
  readPricingServiceBus,
  type PricingServiceBusConfig,
} from '../messaging/service-bus-config.js';

export const PRICING_CONFIG = Symbol('PRICING_CONFIG');

export const pricingPoolDefaults = {
  max: 2,
  connectionTimeoutMillis: 2000,
  statementTimeoutMillis: 2000,
  idleTransactionTimeoutMillis: 10_000,
} as const;

export interface PricingPoolConfig {
  max: number;
  connectionTimeoutMillis: number;
  statementTimeoutMillis: number;
  idleTransactionTimeoutMillis: number;
}

function pricingPoolFromEnvironment(env: NodeJS.ProcessEnv): PricingPoolConfig {
  const integer = (
    name: string,
    fallback: number,
    min: number,
    max: number,
  ) => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (
      !/^[1-9]\d*$/.test(raw) ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      throw new InvalidPricingConfig(
        name + ' debe ser un entero entre ' + min + ' y ' + max + '.',
      );
    return value;
  };
  return {
    max: integer('PRICING_PG_POOL_MAX', pricingPoolDefaults.max, 1, 2),
    connectionTimeoutMillis: integer(
      'PRICING_PG_POOL_CONNECT_MS',
      pricingPoolDefaults.connectionTimeoutMillis,
      250,
      5000,
    ),
    statementTimeoutMillis: integer(
      'PRICING_PG_STATEMENT_MS',
      pricingPoolDefaults.statementTimeoutMillis,
      500,
      5000,
    ),
    idleTransactionTimeoutMillis: integer(
      'PRICING_PG_IDLE_TRANSACTION_MS',
      pricingPoolDefaults.idleTransactionTimeoutMillis,
      5000,
      30_000,
    ),
  };
}

export interface PricingConfig {
  serviceBus?: PricingServiceBusConfig;
  securityMode: 'SIMULATED_AUTH' | 'G7_AUTHENTICATED';
  publicOperations: readonly string[];
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  databaseSsl: false | ConnectionOptions;
  pool?: PricingPoolConfig;
  auth?: { issuer: string; jwksUrl: string };
  amqpUrl?: string;
  priceChangedPublishingEnabled?: boolean;
  catalogUrl?: string;
  serviceToken?: { url: string; secret: string };
}

export class InvalidPricingConfig extends Error {}

export function validateEnvironment(env: NodeJS.ProcessEnv): PricingConfig {
  const nodeEnv = env.NODE_ENV;
  if (
    nodeEnv !== 'development' &&
    nodeEnv !== 'test' &&
    nodeEnv !== 'production'
  ) {
    throw new InvalidPricingConfig(
      'NODE_ENV debe ser development, test o production.',
    );
  }
  const serviceBus = readPricingServiceBus(env);
  const securityMode = env.G6_SECURITY_MODE ?? 'G7_AUTHENTICATED';
  if (
    !['SIMULATED_AUTH', 'G7_AUTHENTICATED'].includes(securityMode) ||
    (securityMode === 'SIMULATED_AUTH' && nodeEnv !== 'test')
  )
    throw new InvalidPricingConfig('G6_SECURITY_MODE inválido.');
  const publicOperations = (env.PRICING_PUBLIC_OPERATION_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (publicOperations.length > 0)
    throw new InvalidPricingConfig('PRICING_PUBLIC_OPERATION_IDS inválido.');
  if (
    env.GATEWAY_DEMO_NO_AUTH_ENABLED === 'true' ||
    env.PRICING_DEMO_PRODUCTION_CONFIRMED === 'true'
  )
    throw new InvalidPricingConfig(
      'Los bypasses demo heredados están deshabilitados; use G6_SECURITY_MODE.',
    );
  const priceChangedFlag = env.PRICING_PRICE_CHANGED_PUBLISH_ENABLED ?? 'false';
  if (!['true', 'false'].includes(priceChangedFlag))
    throw new InvalidPricingConfig(
      'PRICING_PRICE_CHANGED_PUBLISH_ENABLED debe ser true o false.',
    );
  const rawPort = env.PRICING_SVC_PORT ?? env.PORT;
  const port = Number(rawPort);
  if (
    !rawPort ||
    !/^\d+$/.test(rawPort) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new InvalidPricingConfig(
      'PRICING_SVC_PORT (o PORT) debe ser un entero entre 1 y 65535.',
    );
  }
  const databaseUrl = env.DATABASE_URL;
  let url: URL;
  try {
    if (
      !databaseUrl ||
      databaseUrl !== databaseUrl.trim() ||
      /\s/.test(databaseUrl)
    )
      throw new Error();
    url = new URL(databaseUrl);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.hostname ||
      !url.username ||
      url.pathname.length <= 1 ||
      url.pathname.slice(1).includes('/') ||
      url.hash ||
      (url.port &&
        (!/^\d+$/.test(url.port) ||
          Number(url.port) < 1 ||
          Number(url.port) > 65535))
    )
      throw new Error();
  } catch {
    throw new InvalidPricingConfig(
      'DATABASE_URL debe incluir host, usuario y base PostgreSQL válidos.',
    );
  }
  // No dejar que el parser de pg reemplace ssl o el host validado desde la URL.
  for (const key of url.searchParams.keys()) {
    if (
      !['sslmode', 'sslrootcert'].includes(key) ||
      url.searchParams.getAll(key).length !== 1
    ) {
      throw new InvalidPricingConfig(
        'DATABASE_URL solo permite parámetros sslmode y sslrootcert únicos.',
      );
    }
  }
  if (
    env.NODE_TLS_REJECT_UNAUTHORIZED === '0' ||
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
  ) {
    throw new InvalidPricingConfig(
      'La validación TLS global debe permanecer habilitada.',
    );
  }
  const mode = url.searchParams.get('sslmode') ?? env.PGSSLMODE;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(
    url.hostname.toLowerCase(),
  );
  const allowPlaintext =
    nodeEnv !== 'production' &&
    local &&
    (mode === undefined || mode === 'disable');
  let databaseSsl: PricingConfig['databaseSsl'] = false;
  if (!allowPlaintext) {
    if (mode !== 'verify-full') {
      throw new InvalidPricingConfig(
        'DATABASE_URL requiere sslmode=verify-full fuera de pruebas locales aisladas.',
      );
    }
    databaseSsl = { rejectUnauthorized: true, checkServerIdentity };
    const caPath = url.searchParams.get('sslrootcert') ?? env.PGSSLROOTCERT;
    if (caPath !== undefined) {
      try {
        const ca = readFileSync(caPath, 'utf8');
        new X509Certificate(ca);
        databaseSsl.ca = ca;
      } catch {
        throw new InvalidPricingConfig(
          'PGSSLROOTCERT/sslrootcert debe contener una CA legible.',
        );
      }
    }
  }
  url.search = '';
  let auth: PricingConfig['auth'];
  const authIssuer =
    securityMode === 'SIMULATED_AUTH'
      ? env.SIMULATED_AUTH_ISSUER
      : env.AUTH_ISSUER;
  const authJwksUrl =
    securityMode === 'SIMULATED_AUTH'
      ? env.SIMULATED_AUTH_JWKS_URL
      : env.AUTH_JWKS_URL;
  if (
    securityMode === 'SIMULATED_AUTH' &&
    (!authIssuer || !authJwksUrl || authIssuer === env.AUTH_ISSUER)
  )
    throw new InvalidPricingConfig(
      'SIMULATED_AUTH requiere issuer y JWKS independientes de G7.',
    );
  if (authIssuer !== undefined || authJwksUrl !== undefined) {
    try {
      for (const value of [authIssuer, authJwksUrl]) {
        if (!value || value !== value.trim()) throw new Error();
        const endpoint = new URL(value);
        if (
          endpoint.username ||
          endpoint.password ||
          endpoint.hash ||
          (endpoint.protocol !== 'https:' &&
            !(
              nodeEnv === 'test' &&
              endpoint.protocol === 'http:' &&
              ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)
            ))
        )
          throw new Error();
      }
      auth = { issuer: authIssuer!, jwksUrl: authJwksUrl! };
    } catch {
      throw new InvalidPricingConfig(
        'AUTH_ISSUER y AUTH_JWKS_URL deben ser URLs seguras válidas.',
      );
    }
  }
  let serviceToken: PricingConfig['serviceToken'];
  if (
    env.PRICING_SERVICE_TOKEN_URL !== undefined ||
    env.PRICING_SERVICE_CLIENT_SECRET !== undefined
  ) {
    try {
      const endpoint = new URL(env.PRICING_SERVICE_TOKEN_URL!);
      const issuer = new URL(authIssuer!);
      const testLoopback =
        nodeEnv === 'test' &&
        endpoint.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
      if (
        !env.PRICING_SERVICE_CLIENT_SECRET?.trim() ||
        endpoint.username ||
        endpoint.password ||
        endpoint.hash ||
        endpoint.search ||
        endpoint.pathname !== '/api/v1/auth/token' ||
        endpoint.origin !== issuer.origin ||
        (endpoint.protocol !== 'https:' && !testLoopback) ||
        !auth
      )
        throw new Error();
      serviceToken = {
        url: endpoint.toString(),
        secret: env.PRICING_SERVICE_CLIENT_SECRET!,
      };
    } catch {
      throw new InvalidPricingConfig(
        'Credenciales G7 requieren secreto, issuer/JWKS y endpoint seguro /api/v1/auth/token del issuer.',
      );
    }
  }
  let catalogUrl: string | undefined;
  if (env.PRICING_CATALOG_URL !== undefined) {
    try {
      const endpoint = new URL(env.PRICING_CATALOG_URL);
      const privateHttp =
        endpoint.protocol === 'http:' &&
        nodeEnv === 'test' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
      if (
        env.PRICING_CATALOG_URL !== env.PRICING_CATALOG_URL.trim() ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.pathname !== '/' ||
        (endpoint.protocol !== 'https:' && !privateHttp)
      )
        throw new Error();
      catalogUrl = endpoint.origin;
    } catch {
      throw new InvalidPricingConfig(
        'PRICING_CATALOG_URL requiere origen HTTPS; HTTP solo en Catalog privado demo o loopback test.',
      );
    }
  }
  const amqpUrl =
    env.PRICING_AMQP_URL === undefined
      ? undefined
      : validateAmqpUrl(env.PRICING_AMQP_URL, nodeEnv);
  const priceChangedPublishingEnabled = priceChangedFlag === 'true';
  if (priceChangedPublishingEnabled && !amqpUrl && !serviceBus)
    throw new InvalidPricingConfig(
      'La publicación de cambios de precio requiere PRICING_AMQP_URL.',
    );
  return {
    ...(serviceBus ? { serviceBus } : {}),
    securityMode: securityMode as PricingConfig['securityMode'],
    publicOperations: Object.freeze(publicOperations),
    nodeEnv,
    port,
    databaseUrl: url.toString(),
    databaseSsl,
    pool: pricingPoolFromEnvironment(env),
    ...(amqpUrl ? { amqpUrl } : {}),
    ...(priceChangedPublishingEnabled
      ? { priceChangedPublishingEnabled: true }
      : {}),
    ...(catalogUrl ? { catalogUrl } : {}),
    ...(serviceToken ? { serviceToken } : {}),
    ...(auth ? { auth } : {}),
  };
}

export function validateAmqpUrl(value: string, environment: string): string {
  try {
    const url = new URL(value);
    if (
      value !== value.trim() ||
      url.hash ||
      url.search ||
      !url.username ||
      !url.password ||
      !['amqp:', 'amqps:'].includes(url.protocol) ||
      (url.protocol !== 'amqps:' &&
        (environment === 'production' ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
    )
      throw new Error();
    url.searchParams.set('heartbeat', '5');
    return url.toString();
  } catch {
    throw new InvalidPricingConfig(
      'PRICING_AMQP_URL debe ser AMQPS; AMQP solo en loopback de pruebas.',
    );
  }
}
