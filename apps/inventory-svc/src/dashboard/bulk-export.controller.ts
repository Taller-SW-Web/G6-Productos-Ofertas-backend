import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { bulkExportPath, internalBulkExportGuard } from '#g6-internal-http';
import { DashboardService } from './dashboard.service.js';

@Controller(bulkExportPath)
@UseGuards(internalBulkExportGuard('inventory'))
export class InventoryBulkExportController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('saldos')
  balances(@Query() query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio'))
      throw new BadRequestException();
    return this.dashboard.listarSaldosFisicos(query);
  }

  @Post('saldos')
  @HttpCode(200)
  selectedBalances(
    @Query() query: Record<string, unknown>,
    @Body() body: { skus?: unknown } | undefined,
  ) {
    const skus = body?.skus;
    if (
      Object.keys(query).some((key) => key !== 'pagina' && key !== 'tamanio') ||
      !body ||
      Object.keys(body).length !== 1 ||
      !Array.isArray(skus) ||
      skus.length < 1 ||
      skus.length > 100 ||
      skus.some(
        (sku) =>
          typeof sku !== 'string' ||
          !sku.trim() ||
          sku.length > 256 ||
          sku.includes('\0'),
      ) ||
      new Set(skus).size !== skus.length
    ) {
      throw new BadRequestException();
    }
    return this.dashboard.listarSaldosFisicos(query, undefined, skus);
  }
}
