import {
  BadRequestException,
  Catch,
  Controller,
  Headers,
  HttpCode,
  HttpException,
  Post,
  Req,
  UploadedFile,
  UseFilters,
  UseGuards,
  UseInterceptors,
  type ArgumentsHost,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import {
  CatalogAuthGuard,
  RequireCatalogIdentity,
  type CatalogPrincipal,
} from './catalog-auth.js';
import { CATALOG_IMAGE_MAX_BYTES } from './catalog-image.validator.js';
import { CatalogImageService } from './catalog-image.service.js';
import { correlationId, isCorrelationId } from './correlation.js';
import { ProblemFilter } from './problem.filter.js';

@Catch()
class CatalogImageUploadFilter extends ProblemFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'LIMIT_FILE_SIZE'
    ) {
      super.catch(
        new HttpException({ code: 'ARCHIVO_EXCEDE_LIMITE' }, 413),
        host,
      );
      return;
    }
    if (error instanceof HttpException && error.getStatus() === 413) {
      super.catch(
        new HttpException({ code: 'ARCHIVO_EXCEDE_LIMITE' }, 413),
        host,
      );
      return;
    }
    super.catch(error, host);
  }
}

@Controller('api/v1/productos/imagenes')
@UseGuards(CatalogAuthGuard)
@RequireCatalogIdentity({
  restrictedDemo: true,
  identity: 'user',
  roles: ['GESTOR_COMERCIAL'],
})
@UseFilters(CatalogImageUploadFilter)
export class CatalogImageController {
  constructor(private readonly images: CatalogImageService) {}

  @Post()
  @HttpCode(201)
  @UseInterceptors(
    FileInterceptor('archivo', {
      limits: {
        fileSize: CATALOG_IMAGE_MAX_BYTES + 1,
        files: 1,
      },
    }),
  )
  uploadImage(
    @UploadedFile()
    file: { buffer?: Buffer; mimetype?: string } | undefined,
    @Req() request: Request & { catalogPrincipal?: CatalogPrincipal },
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-correlation-id') corr?: string,
  ) {
    if (corr !== undefined && !isCorrelationId(corr)) {
      throw new BadRequestException();
    }
    correlationId(corr);
    const actorSub =
      request.catalogPrincipal?.kind === 'user'
        ? request.catalogPrincipal.subject
        : '';
    return this.images.upload({
      file,
      actorSub,
      idempotencyKey,
    });
  }
}
