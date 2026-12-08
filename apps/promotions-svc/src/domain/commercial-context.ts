import type { RecommendationCandidate } from './promotion-rules.js';
export interface BasketRequest {
  channel_id: string;
  lines: { sku: string; quantity: number; product_id?: string | null }[];
  at?: string | null;
  coupon_code?: string | null;
  customer_ref?: string | null;
}
export interface ResolvedLine {
  sku: string;
  productId: string;
  quantity: number;
  regular: string;
  offer: string | null;
  currency: string;
  active: boolean;
  channelEligible: boolean;
}
export interface ResolvedBasket {
  lines: ResolvedLine[];
}
export interface CommercialPendingStage {
  operation: string;
  upstream: string;
  stage: string;
}
// Request metadata is separate from commercial DTOs and credentials. Callers
// capture one instant and correlation for all dependency reads of a response.
export interface CommercialReadContext {
  correlationId: string;
  at: string;
  /** Monotonic deadline shared by the evaluation and all commercial reads. */
  deadlineAt?: number;
  deadlineMs?: number;
  /** Per-call entries; concurrent dependency reads never overwrite one another. */
  pendingStages?: Map<string, CommercialPendingStage>;
  observe?: (event: {
    operation: string;
    upstream?: string;
    stage: string;
    durationMs: number;
    outcome:
      | 'success'
      | 'http_error'
      | 'input_error'
      | 'internal_error'
      | 'timeout'
      | 'cancelled';
    status?: number;
    errorCode?: string;
    deadlineMs?: number;
    budgetRemainingMs?: number;
    exhaustedStage?: string;
    pendingStageCount?: number;
    pendingStages?: string[];
    pendingOperations?: string[];
    pendingUpstreams?: string[];
    skuCount?: number;
    batchCount?: number;
  }) => void;
}
export interface CommercialContext {
  basket(
    request: BasketRequest,
    at: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ): Promise<ResolvedBasket>;
  recommendationOrigin(
    productId: string,
    channel: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ): Promise<{ active: boolean; channelEligible: boolean; categoryId: string }>;
  recommendationProducts(
    ids: readonly string[],
    channel: string,
    signal?: AbortSignal,
    context?: CommercialReadContext,
  ): Promise<
    ReadonlyMap<
      string,
      Pick<
        RecommendationCandidate,
        'active' | 'channelEligible' | 'availability' | 'currentPrice'
      > | null
    >
  >;
}
export const COMMERCIAL_CONTEXT = Symbol('COMMERCIAL_CONTEXT');
export class CommercialInputError extends Error {
  constructor() {
    super('INCONSISTENT_BASKET_REFERENCE');
  }
}
export class CommercialDependencyError extends Error {
  constructor(
    readonly operation: string,
    readonly owner: string,
    readonly unblock: string,
  ) {
    super('COMMERCIAL_CONTEXT_UNAVAILABLE');
  }
}

export class CommercialTimeoutError extends CommercialDependencyError {}
// Explicit integration gate, never substituted with production arrays or invented snapshot fields.
// HTTP DTOs exist and a candidate client is implemented in infrastructure/http,
// but current service allowlists do not authorize Promotions. Async event payloads
// remain GenericData; multi-SKU recommendations additionally require D-REC-01/02.
// An authorized, tested integration must replace this provider explicitly.
export const blockedCommercialContext: CommercialContext = {
  basket: async () => {
    throw new CommercialDependencyError(
      'evaluarPromociones/validarCupon',
      'Catálogo/Pricing + integración G6',
      'adaptador con identidad autorizada, precios vigentes SKU/canal y elegibilidad verificable',
    );
  },
  recommendationOrigin: async () => {
    throw new CommercialDependencyError(
      'obtenerRecomendaciones',
      'Catálogo + integración G6',
      'adaptador contractual autenticado para origen/categoría y elegibilidad de canal',
    );
  },
  recommendationProducts: async () => {
    throw new CommercialDependencyError(
      'obtenerRecomendaciones',
      'Catálogo/Pricing/Inventario + arquitectura G6',
      'adaptador autenticado para productos simples; en productos con múltiples SKU resolver D-REC-01/02 sin agregarlos por inferencia',
    );
  },
};
