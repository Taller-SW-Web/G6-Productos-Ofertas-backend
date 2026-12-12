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

function rejection(
  status: 404 | 422,
  code: string,
  title: string,
  correlationId: string,
): ProblemDetailsException {
  return new ProblemDetailsException({
    type: '/errores/' + code.toLowerCase().replaceAll('_', '-'),
    title,
    status,
    code,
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
    // Read the product last, even if preparation is unavailable.
    const preparation = await this.read(
      `/api/v1/productos/${productId}/preparacion`,
      authorization,
      correlationId,
    ).catch((error: unknown) => {
      if (
        error instanceof ProblemDetailsException &&
        error.problem.status === 503
      )
        return undefined;
      throw error;
    });
    const product = await this.read(
      `/api/v1/productos/administracion/${productId}`,
      authorization,
      correlationId,
    );
    if (
      product.productId !== productId ||
      (preparation && preparation.product_id !== productId)
    )
      throw unavailable(correlationId);
    if (
      product.tieneVariantes === true ||
      preparation?.tiene_variantes === true
    )
      throw rejection(
        422,
        'SKU_NO_ELEGIBLE_STOCK_INICIAL',
        'La entrada manual requiere un producto simple',
        correlationId,
      );
    if (
      product.tieneVariantes !== false ||
      (preparation && preparation.tiene_variantes !== false)
    )
      throw unavailable(correlationId);
    if (product.skuBase !== sku)
      throw rejection(
        404,
        'SKU_NO_ENCONTRADO',
        'El SKU no existe para el producto indicado',
        correlationId,
      );
    if (product.estado !== 'BORRADOR')
      throw rejection(
        422,
        'PRODUCTO_NO_BORRADOR',
        'El producto debe estar en borrador',
        correlationId,
      );
    if (!preparation) throw unavailable(correlationId);
    if (
      !preparation.inventario ||
      typeof preparation.inventario !== 'object' ||
      Reflect.get(preparation.inventario, 'status') !== 'COMPLETED'
    )
      throw rejection(
        422,
        'SKU_NO_PREPARADO',
        'El SKU aún no está preparado en Inventario',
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
      if (response.status === 404)
        throw rejection(
          404,
          'SKU_NO_ENCONTRADO',
          'El SKU no existe para el producto indicado',
          correlationId,
        );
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
