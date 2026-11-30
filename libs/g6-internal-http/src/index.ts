import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
  type Type,
} from '@nestjs/common';

const issuer = 'g6-internal';
const subject = 'bulk-svc';
const ttl = 90;
const leeway = 5;
const keyIdPattern = /^[A-Za-z0-9_-]{1,64}$/;

export const bulkExportAudience = {
  catalog: 'g6-catalog',
  pricing: 'g6-pricing',
  inventory: 'g6-inventory',
} as const;
export type BulkExportDomain = keyof typeof bulkExportAudience;

const permission = {
  catalog: 'bulk-export:catalog:read',
  pricing: 'bulk-export:pricing:read',
  inventory: 'bulk-export:inventory:read',
} as const;

export const bulkExportPath = '/internal/v1/bulk-export';

export interface BulkExportPriceTarget {
  sku: string;
  productId: string;
  isVariant: boolean;
}

function rsa(key: KeyObject): KeyObject {
  if (
    key.asymmetricKeyType !== 'rsa' ||
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048
  )
    throw new Error(
      'G6 internal export requires an RSA key of at least 2048 bits',
    );
  return key;
}

function claimsObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid claims');
  return value as Record<string, unknown>;
}

const encode = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = (part: string) =>
  claimsObject(JSON.parse(Buffer.from(part, 'base64url').toString('utf8')));

export function bulkExportSigner(kid: string, pem: string) {
  if (!keyIdPattern.test(kid))
    throw new Error('Invalid G6 internal export key id');
  const key = rsa(createPrivateKey(pem));
  const header = encode({ alg: 'RS256', typ: 'JWT', kid });
  return (domain: BulkExportDomain): string => {
    const now = Math.floor(Date.now() / 1000);
    const body = encode({
      iss: issuer,
      sub: subject,
      aud: bulkExportAudience[domain],
      scope: permission[domain],
      iat: now,
      nbf: now,
      exp: now + ttl,
      jti: randomUUID(),
    });
    const input = header + '.' + body;
    return (
      input +
      '.' +
      sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')
    );
  };
}

export function bulkExportPublicKeys(
  raw: string,
): ReadonlyMap<string, KeyObject> {
  const entries = Object.entries(claimsObject(JSON.parse(raw)));
  if (!entries.length || entries.length > 8)
    throw new Error('Configure one to eight G6 internal export public keys');
  return new Map(
    entries.map(([id, pem]) => {
      if (
        !keyIdPattern.test(id) ||
        typeof pem !== 'string' ||
        !pem.startsWith('-----BEGIN PUBLIC KEY-----')
      )
        throw new Error('Invalid G6 internal export public key');
      return [id, rsa(createPublicKey(pem))];
    }),
  );
}

export function checkBulkExportAuthorization(
  authorization: unknown,
  domain: BulkExportDomain,
  keys: ReadonlyMap<string, KeyObject>,
): void {
  const unauthorized = () => new UnauthorizedException();
  if (typeof authorization !== 'string' || authorization.length > 4096)
    throw unauthorized();
  const match =
    /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(
      authorization,
    );
  if (!match) throw unauthorized();
  const [, header, body, signature] = match;
  let claims: Record<string, unknown>;
  try {
    const metadata = decode(header);
    const key = typeof metadata.kid === 'string' && keys.get(metadata.kid);
    if (
      Object.keys(metadata).length !== 3 ||
      metadata.alg !== 'RS256' ||
      metadata.typ !== 'JWT' ||
      !key ||
      !verify(
        'RSA-SHA256',
        Buffer.from(header + '.' + body),
        key,
        Buffer.from(signature, 'base64url'),
      )
    )
      throw unauthorized();
    claims = decode(body);
  } catch {
    throw unauthorized();
  }
  const now = Math.floor(Date.now() / 1000);
  const { iat, nbf, exp } = claims;
  if (
    claims.iss !== issuer ||
    claims.sub !== subject ||
    claims.aud !== bulkExportAudience[domain] ||
    typeof claims.jti !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      claims.jti,
    ) ||
    typeof iat !== 'number' ||
    !Number.isSafeInteger(iat) ||
    typeof nbf !== 'number' ||
    !Number.isSafeInteger(nbf) ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    iat > now + leeway ||
    nbf > now + leeway ||
    nbf < iat ||
    nbf >= exp ||
    exp <= now ||
    exp - iat > ttl
  )
    throw unauthorized();
  if (claims.scope !== permission[domain]) throw new ForbiddenException();
}

export function internalBulkExportGuard(
  domain: BulkExportDomain,
): Type<CanActivate> {
  @Injectable()
  class InternalBulkExportGuard implements CanActivate {
    private readonly keys: ReadonlyMap<string, KeyObject> | undefined;

    constructor() {
      const raw = process.env.G6_INTERNAL_BULK_EXPORT_PUBLIC_KEYS;
      if (!raw) return;
      try {
        this.keys = bulkExportPublicKeys(raw);
      } catch {
        new Logger(InternalBulkExportGuard.name).error(
          'Configuración de claves públicas de exportación interna inválida.',
        );
      }
    }
    canActivate(context: ExecutionContext): boolean {
      if (!this.keys) throw new ServiceUnavailableException();
      const request = context
        .switchToHttp()
        .getRequest<{ headers: { authorization?: string } }>();
      checkBulkExportAuthorization(
        request.headers.authorization,
        domain,
        this.keys,
      );
      return true;
    }
  }
  return InternalBulkExportGuard;
}
