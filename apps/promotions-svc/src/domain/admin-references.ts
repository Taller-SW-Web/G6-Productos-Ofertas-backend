import { CommercialDependencyError } from './commercial-context.js';

export interface AdminReferenceRequest {
  products: readonly string[];
  skus: readonly string[];
  categories: readonly string[];
}
export interface ActiveAdminReferences {
  products: ReadonlySet<string>;
  skus: ReadonlySet<string>;
  categories: ReadonlySet<string>;
}
// OpenAPI defines typed Catalog/Taxonomy reads, but their current service
// allowlists do not authorize Promotions, and administrative variants require
// userBearer. Frontend selections cannot replace independent backend checks.
export interface AdminReferences {
  verify(
    request: AdminReferenceRequest,
    signal: AbortSignal,
  ): Promise<ActiveAdminReferences>;
}
export const ADMIN_REFERENCE_CONCURRENCY = 12;
export const ADMIN_REFERENCE_BASE_TIMEOUT_MS = 4_000;
export const ADMIN_REFERENCE_ROUND_TIMEOUT_MS = 1_500;
export const ADMIN_REFERENCE_MAX_TIMEOUT_MS = 30_000;

export function adminReferenceDeadlineMs(
  request: AdminReferenceRequest,
): number {
  const products = new Set(request.products).size;
  const skus = new Set(request.skus).size;
  const categories = new Set(request.categories).size;
  const rounds = Math.max(
    Math.ceil(products / ADMIN_REFERENCE_CONCURRENCY),
    Math.ceil(skus / ADMIN_REFERENCE_CONCURRENCY),
    Math.ceil(categories / ADMIN_REFERENCE_CONCURRENCY),
  );
  if (rounds <= 2) return ADMIN_REFERENCE_BASE_TIMEOUT_MS;
  return Math.min(
    ADMIN_REFERENCE_MAX_TIMEOUT_MS,
    ADMIN_REFERENCE_BASE_TIMEOUT_MS +
      (rounds - 2) * ADMIN_REFERENCE_ROUND_TIMEOUT_MS,
  );
}

export const ADMIN_REFERENCES = Symbol('ADMIN_REFERENCES');
export const blockedAdminReferences: AdminReferences = {
  verify: async () => {
    throw new CommercialDependencyError(
      'referencias administrativas',
      'Catálogo + integración G6/G7',
      'adaptador autorizado que verifique existencia y actividad de productos, SKU y categorías',
    );
  },
};
