import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { INVENTORY_CAPABILITIES } from '../auth/auth.constants.js';
import { RequireCapability } from '../auth/auth.decorators.js';
import { UserAuthGuard } from '../auth/user-auth.guard.js';
import { ProblemDetailsException } from '../errors/inventory.errors.js';
import {
  ManualStockAdjustmentService,
  type ManualStockAdjustmentResult,
} from './manual-stock-adjustment.service.js';

@Controller('api/v1/inventario/administracion/ajustes-stock')
@UseGuards(UserAuthGuard)
export class ManualStockAdjustmentController {
  constructor(
    private readonly manualAdjustment: ManualStockAdjustmentService,
  ) {}

  @Post()
  @HttpCode(200)
  @RequireCapability(INVENTORY_CAPABILITIES.STOCK_INICIAL_REGISTRAR)
  adjust(
    @Body() body: unknown,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Req()
    request: { user?: { sub?: string }; headers: { authorization?: string } },
  ): Promise<ManualStockAdjustmentResult> {
    if (!request.user?.sub || !request.headers.authorization) {
      throw ProblemDetailsException.tokenInvalido(
        'Se requiere la identidad del gestor.',
        correlationId,
      );
    }
    return this.manualAdjustment.adjust(
      body,
      key,
      request.user.sub,
      request.headers.authorization,
      correlationId,
    );
  }
}
