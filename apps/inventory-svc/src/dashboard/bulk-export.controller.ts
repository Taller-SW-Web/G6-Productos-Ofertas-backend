import {
  BadRequestException,
  Controller,
  Get,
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
}
