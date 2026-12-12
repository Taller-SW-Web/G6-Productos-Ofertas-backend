import { Injectable } from '@nestjs/common';
import { ProblemDetailsException } from '../errors/inventory.errors.js';

export type ManualStockEligibility =
  | {
      kind: 'SIMPLE';
      productEstado: 'ACTIVO' | 'BORRADOR';
    }
  | {
      kind: 'VARIANT';
      productEstado: 'ACTIVO' | 'BORRADOR';
      variantStatus: 'ACTIVA' | 'BORRADOR';
    };

const MAX_VARIANT_PAGES = 100;
const VARIANT_PAGE_SIZE = 100;

function unavailable(correlationId: string): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/servicio-no-disponible',
    title: 'Catálogo no disponible para validar el ajuste manual de stock',
    status: 503,
    code: 'SERVICIO_NO_DISPONIBLE',
    correlationId,
  });
}

function notFound(
  title: string,
  correlationId: string,
): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/sku-no-encontrado',
    title,
    status: 404,
    code: 'SKU_NO_ENCONTRADO',
    correlationId,
  });
}

function notEligible(
  title: string,
  correlationId: string,
): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/sku-no-elegible-ajuste',
    title,
    status: 422,
    code: 'SKU_NO_ELEGIBLE_AJUSTE',
    correlationId,
  });
}

@Injectable()
export class ManualStockAdjustmentCatalogService {
  async assertEligible(
    productId: string,
    sku: string,
    authorization: string,
    correlationId: string,
  ): Promise<ManualStockEligibility> {
    const product = await this.read(
      `/api/v1/productos/administracion/${productId}`,
      authorization,
      correlationId,
    );

    if (
      product.productId !== productId ||
      typeof product.tieneVariantes !== 'boolean' ||
      typeof product.estado !== 'string' ||
      typeof product.skuBase !== 'string'
    ) {
      throw unavailable(correlationId);
    }

    if (product.estado !== 'ACTIVO' && product.estado !== 'BORRADOR') {
      throw notEligible(
        'El producto debe estar en estado ACTIVO o BORRADOR elegible para ajustar stock',
        correlationId,
      );
    }

    const productEstado = product.estado;

    if (product.tieneVariantes === false) {
      if (product.skuBase !== sku) {
        throw notFound(
          'El SKU no existe para el producto indicado',
          correlationId,
        );
      }
      return { kind: 'SIMPLE', productEstado };
    }

    if (product.skuBase === sku) {
      throw notEligible(
        'El SKU padre de un producto con variantes no es elegible para ajuste manual',
        correlationId,
      );
    }

    let page = 1;
    let totalPages = 1;
    while (page <= totalPages) {
      if (page > MAX_VARIANT_PAGES) {
        throw unavailable(correlationId);
      }
      const response = await this.read(
        `/api/v1/productos/${productId}/variantes?pagina=${page}&tamanio=${VARIANT_PAGE_SIZE}`,
        authorization,
        correlationId,
      );
      if (
        !Array.isArray(response.items) ||
        !response.meta ||
        typeof response.meta !== 'object' ||
        Array.isArray(response.meta)
      ) {
        throw unavailable(correlationId);
      }
      const meta = response.meta as Record<string, unknown>;
      if (
        typeof meta.pagina !== 'number' ||
        meta.pagina !== page ||
        typeof meta.totalPaginas !== 'number' ||
        !Number.isInteger(meta.totalPaginas) ||
        meta.totalPaginas < 0
      ) {
        throw unavailable(correlationId);
      }
      totalPages = meta.totalPaginas;

      for (const rawItem of response.items) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          throw unavailable(correlationId);
        }
        const item = rawItem as Record<string, unknown>;
        if (typeof item.sku !== 'string') {
          throw unavailable(correlationId);
        }
        if (item.sku === sku) {
          const status = item.status;
          if (status === 'ACTIVA' || status === 'BORRADOR') {
            return {
              kind: 'VARIANT',
              productEstado,
              variantStatus: status,
            };
          }
          throw notEligible(
            'La variante debe estar en estado ACTIVA o BORRADOR elegible para ajustar stock',
            correlationId,
          );
        }
      }
      if (totalPages === 0) break;
      page += 1;
    }

    throw notFound(
      'El SKU no corresponde a ninguna variante del producto indicado',
      correlationId,
    );
  }

  private async read(
    path: string,
    authorization: string,
    correlationId: string,
  ): Promise<Record<string, unknown>> {
    try {
      const origin = new URL(process.env.INVENTORY_CATALOG_ORIGIN ?? '');
      if (
        !['https:', 'http:'].includes(origin.protocol) ||
        origin.username ||
        origin.password ||
        origin.pathname !== '/' ||
        origin.search ||
        origin.hash
      ) {
        throw unavailable(correlationId);
      }
      const response = await fetch(new URL(path, origin), {
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
        headers: { authorization, 'x-correlation-id': correlationId },
      });
      if (response.status === 404) {
        throw notFound(
          'El producto o SKU no existe en Catálogo',
          correlationId,
        );
      }
      if (!response.ok) throw unavailable(correlationId);
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw unavailable(correlationId);
      }
      return body as Record<string, unknown>;
    } catch (error) {
      if (error instanceof ProblemDetailsException) throw error;
      throw unavailable(correlationId);
    }
  }
}
