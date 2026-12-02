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
  products(@Query() query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio'))
      throw new BadRequestException();
    return this.commercial.list(
      parseProductQuery({ ...query, estado: 'ACTIVO' }, false, false),
    );
  }

  @Post('variantes')
  @HttpCode(200)
  selectedVariants(
    @Query() query: Record<string, unknown>,
    @Body() body: { productIds?: unknown } | undefined,
  ) {
    const productIds = body?.productIds;
    if (
      Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio') ||
      !body ||
      Object.keys(body).length !== 1 ||
      !Array.isArray(productIds) ||
      productIds.length < 1 ||
      productIds.length > 100 ||
      productIds.some((id) => typeof id !== 'string' || !UUID.test(id)) ||
      new Set(productIds).size !== productIds.length
    ) {
      throw new BadRequestException();
    }
    return this.queries.exportVariantIdentities(productIds, query);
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
