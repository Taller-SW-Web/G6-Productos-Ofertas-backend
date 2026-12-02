import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import {
  bulkExportPath,
  internalBulkExportGuard,
  type BulkExportPriceTarget,
} from '#g6-internal-http';
import { CommercialPrices, parseCommercialQuery } from './commercial-prices.js';
import { uuid } from './pricing-read.guard.js';
import { PricingPersistenceError } from '../persistence/persistence.error.js';

@Controller(bulkExportPath)
@UseGuards(internalBulkExportGuard('pricing'))
export class PricingBulkExportController {
  constructor(private readonly prices: CommercialPrices) {}

  @Post('precios')
  @HttpCode(200)
  async readPrices(@Body() body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException();
    const input = body as Record<string, unknown>;
    if (
      Object.keys(input).length !== 2 ||
      typeof input.at !== 'string' ||
      !Array.isArray(input.targets) ||
      input.targets.length < 1 ||
      input.targets.length > 100
    )
      throw new BadRequestException();
    let at: Date;
    try {
      at = parseCommercialQuery({ at: input.at }).at;
    } catch {
      throw new BadRequestException();
    }
    const seen = new Set<string>();
    const targets = input.targets.map(
      (value: unknown): BulkExportPriceTarget => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new BadRequestException();
        const { sku, productId, isVariant } = value as Record<string, unknown>;
        if (
          Object.keys(value).length !== 3 ||
          typeof sku !== 'string' ||
          !sku.trim() ||
          sku.length > 128 ||
          sku.includes('\0') ||
          seen.has(sku) ||
          typeof productId !== 'string' ||
          !uuid.test(productId) ||
          typeof isVariant !== 'boolean'
        )
          throw new BadRequestException();
        seen.add(sku);
        return { sku, productId, isVariant };
      },
    );
    try {
      return await this.prices.exportAt(targets, at);
    } catch (error) {
      if (error instanceof PricingPersistenceError)
        throw new ServiceUnavailableException();
      throw error;
    }
  }
}
