import { Injectable } from '@nestjs/common';
import { ProblemDetailsException } from '../errors/inventory.errors.js';

function unavailable(correlationId: string): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/servicio-no-disponible',
    title: 'Catálogo no disponible para validar el stock inicial',
    status: 503,
    code: 'SERVICIO_NO_DISPONIBLE',
    correlationId,
  });
}

function ineligible(correlationId: string): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/sku-no-elegible-stock-inicial',
    title: 'SKU no elegible para stock inicial',
    status: 422,
    code: 'SKU_NO_ELEGIBLE_STOCK_INICIAL',
    correlationId,
  });
}

@Injectable()
export class StockInitialCatalogService {
  async assertPreparedDraft(
    productId: string,
    sku: string,
    authorization: string,
    correlationId: string,
  ): Promise<void> {
    // Read the product last. Its status at this read is the validation point.
    const preparation = await this.read(
      `/api/v1/productos/${productId}/preparacion`,
      authorization,
      correlationId,
    );
    if (
      preparation.product_id !== productId ||
      preparation.tiene_variantes !== false ||
      !preparation.inventario ||
      typeof preparation.inventario !== 'object' ||
      Reflect.get(preparation.inventario, 'status') !== 'COMPLETED'
    ) {
      throw ineligible(correlationId);
    }

    const product = await this.read(
      `/api/v1/productos/administracion/${productId}`,
      authorization,
      correlationId,
    );
    if (
      product.productId !== productId ||
      product.skuBase !== sku ||
      product.tieneVariantes !== false ||
      product.estado !== 'BORRADOR'
    ) {
      throw ineligible(correlationId);
    }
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
      if (response.status === 404) throw ineligible(correlationId);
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
