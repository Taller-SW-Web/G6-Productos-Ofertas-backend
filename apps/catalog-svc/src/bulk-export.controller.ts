import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { bulkExportPath, internalBulkExportGuard } from '#g6-internal-http';
import { CommercialService } from './commercial.service.js';
import { CatalogQueryService } from './catalog-query.service.js';
import { parseProductQuery } from './catalog-query.js';
import { UUID } from './catalog-messages.js';

@Controller(bulkExportPath)
@UseGuards(internalBulkExportGuard('catalog'))
export class CatalogBulkExportController {
  constructor(
    private readonly commercial: CommercialService,
    private readonly queries: CatalogQueryService,
  ) {}

  @Get('productos')
  async products(@Query() query: Record<string, unknown>) {
    const adminKeys = new Set([
      'modo',
      'q',
      'estado',
      'tieneVariantes',
      'categoriaId',
      'marcaId',
      'tipoProductoIdsIncluidos',
      'tipoProductoIdsExcluidos',
    ]);
    if (
      Object.keys(query).some(
        (key) => key !== 'pagina' && key !== 'tamanio' && !adminKeys.has(key),
      )
    )
      throw new BadRequestException();
    if (query.modo !== undefined && query.modo !== 'admin')
      throw new BadRequestException();
    const useAdmin = Object.keys(query).some((key) => adminKeys.has(key));
    if (!useAdmin) {
      return this.commercial.list(
        parseProductQuery({ ...query, estado: 'ACTIVO' }, false, false),
      );
    }
    const { modo: _modo, ...adminQuery } = query;
    const page = await this.queries.listAdminProducts(adminQuery);
    return {
      items: page.items.map((item) => ({
        product_id: item.productId,
        sku_base: item.skuBase,
        name: item.nombre,
        description: item.descripcion,
        categoria_id: item.categoriaId,
        marca_id: item.marcaId,
        tipo_producto_id: item.tipoProductoId,
        tiene_variantes: item.tieneVariantes,
      })),
      pagina: page.meta.pagina,
      tamanio: page.meta.tamanio,
      total: page.meta.total,
    };
  }

  @Post('variantes')
  @HttpCode(200)
  selectedVariants(
    @Query() query: Record<string, unknown>,
    @Body()
    body: { productIds?: unknown; includeAllStates?: unknown } | undefined,
  ) {
    const productIds = body?.productIds;
    const includeAllStates = body?.includeAllStates;
    const keys = body ? Object.keys(body) : [];
    if (
      Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio') ||
      !body ||
      keys.some(
        (key) => key !== 'productIds' && key !== 'includeAllStates',
      ) ||
      (includeAllStates !== undefined &&
        typeof includeAllStates !== 'boolean') ||
      !Array.isArray(productIds) ||
      productIds.length < 1 ||
      productIds.length > 100 ||
      productIds.some((id) => typeof id !== 'string' || !UUID.test(id)) ||
      new Set(productIds).size !== productIds.length
    ) {
      throw new BadRequestException();
    }
    return this.queries.exportVariantIdentities(
      productIds,
      query,
      Boolean(includeAllStates),
    );
  }

  @Get('productos/:productId/variantes')
  variants(
    @Param('productId') productId: string,
    @Query() query: Record<string, unknown>,
  ) {
    if (
      !UUID.test(productId) ||
      Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio')
    )
      throw new BadRequestException();
    return this.queries.variants(
      productId,
      { ...query, estado: 'ACTIVA' },
      true,
    );
  }
}
