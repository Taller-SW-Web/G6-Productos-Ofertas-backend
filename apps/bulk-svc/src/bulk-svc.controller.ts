import {
  Controller,
  Get,
  Post,
  Param,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  Res,
  Headers,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UnauthorizedException,
  Body,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { createHash } from 'node:crypto';
import { BulkSvcService } from './bulk-svc.service.js';
import { BulkReadinessService } from './health/bulk-readiness.service.js';
import { BulkImportService, prepareBulkUpload } from './bulk-import.service.js';
import { BulkStorageService } from './storage/bulk-storage.service.js';
import { BulkUserBearerGuard } from './auth/bulk-user-bearer.guard.js';
import type { BulkAuthenticatedRequest } from './auth/bulk-user-bearer.guard.js';
import { BulkExportService } from './bulk-export.service.js';
import { BulkContentService } from './bulk-content.service.js';
import { BulkServiceBearerGuard } from './auth/bulk-service-bearer.guard.js';
import {
  createBulkTemplateCsv,
  createBulkTemplateExampleCsv,
  createBulkTemplateExampleXlsx,
  createBulkTemplateXlsx,
  parseBulkTemplate,
} from './domain/bulk-template-v2.js';
import { BulkDomainError } from './domain/bulk.domain-error.js';

@Controller()
export class BulkSvcController {
  constructor(
    private readonly service: BulkSvcService,
    private readonly readiness: BulkReadinessService,
    private readonly imports: BulkImportService,
    private readonly storage: BulkStorageService,
    private readonly exports: BulkExportService,
    private readonly contents: BulkContentService,
  ) {}

  @UseGuards(BulkServiceBearerGuard)
  @Get('interno/carga-masiva/contenidos/:contentId')
  async obtenerContenidoInterno(
    @Param('contentId') contentId: string,
    @Res() response: Response,
  ) {
    const result = await this.contents.download(contentId);
    response.setHeader('Content-Type', 'application/json');
    response.setHeader('Content-Length', String(result.bytes.length));
    response.setHeader('X-Content-SHA256', result.sha256);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Vary', 'Authorization');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    return response.status(200).send(result.bytes);
  }

  @Get('health') getHealth() {
    return this.service.getHealth();
  }

  @Get('health/readiness') async getReadiness(
    @Req() _request: Request,
    @Res() response: Response,
  ) {
    const result = await this.readiness.probe();
    return response
      .status(result.ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({
        status: result.ready ? 'ready' : 'not_ready',
        service: 'bulk-svc',
        reason: result.reason,
      });
  }

  @Get('health/ready') async getReady(
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.getReadiness(request, response);
  }

  @Get('health/readiness/reads') async getReadReadiness(
    @Res() response: Response,
  ) {
    const result = await this.readiness.probeReads(this.storage);
    return response
      .status(result.ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE)
      .json({
        status: result.ready ? 'ready' : 'not_ready',
        service: 'bulk-svc',
        reason: result.reason,
      });
  }

  @UseGuards(BulkUserBearerGuard)
  @Get('api/v1/carga-masiva/productos/plantilla')
  descargarPlantillaProductos(
    @Query('formato') format: string,
    @Query('tipo') tipo: string | undefined,
    @Res() response: Response,
  ) {
    if (format !== 'CSV' && format !== 'XLSX')
      throw new BadRequestException('VALIDACION');
    if (tipo !== undefined && tipo !== 'vacia' && tipo !== 'ejemplo')
      throw new BadRequestException('VALIDACION');
    const isExample = tipo === 'ejemplo';
    const bytes = isExample
      ? format === 'CSV'
        ? createBulkTemplateExampleCsv()
        : createBulkTemplateExampleXlsx()
      : format === 'CSV'
        ? createBulkTemplateCsv()
        : createBulkTemplateXlsx();
    response.setHeader(
      'Content-Type',
      format === 'CSV'
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const filename = isExample
      ? `plantilla-productos-ejemplo.${format.toLowerCase()}`
      : `plantilla-productos-v2.${format.toLowerCase()}`;
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`,
    );
    return response.status(200).send(bytes);
  }

  @UseGuards(BulkUserBearerGuard)
  @Post('api/v1/carga-masiva/productos/importaciones')
  @HttpCode(202)
  @UseInterceptors(
    FileInterceptor('archivo', {
      limits: {
        fileSize: 10_485_760,
        files: 1,
        fields: 2,
        fieldSize: 64,
        parts: 3,
      },
    }),
  )
  async crearImportacionGeneralProductos(
    @Req() request: BulkAuthenticatedRequest,
    @UploadedFile()
    file:
      { buffer: Buffer; originalname: string; mimetype: string } | undefined,
    @Headers('x-correlation-id') correlation: string | undefined,
    @Res() response: Response,
  ) {
    if (!file) throw new BadRequestException('ARCHIVO_INVALIDO');
    const extension = file.originalname.toLowerCase().split('.').pop();
    const format =
      extension === 'csv' ? 'CSV' : extension === 'xlsx' ? 'XLSX' : null;
    if (!format)
      throw new BulkDomainError(
        'PLANTILLA_INCOMPATIBLE',
        'El archivo debe ser CSV o XLSX.',
      );
    const rawVersion = (
      response.req as typeof response.req & { body?: Record<string, unknown> }
    ).body?.template_version;
    const version =
      rawVersion === undefined ? 2 : rawVersion === '2' ? 2 : null;
    if (version === null)
      throw new BulkDomainError(
        'PLANTILLA_INCOMPATIBLE',
        'template_version debe ser 2 cuando se informa.',
      );
    const contentHash = createHash('sha256').update(file.buffer).digest('hex');
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (correlation !== undefined && !uuidPattern.test(correlation))
      throw new BulkDomainError(
        'INVALID_INPUT',
        'X-Correlation-Id debe ser un UUID válido.',
      );
    const ownerSub = requireActorSub(request).toLowerCase();
    const correlationId =
      correlation === undefined
        ? uuidFromDigest(createHash('sha256').update(contentHash).digest('hex'))
        : correlation.toLowerCase();
    const parsed = parseBulkTemplate(file.buffer, format);
    prepareBulkUpload(parsed);
    const batchId = uuidFromDigest(
      createHash('sha256')
        .update(`bulk-import:${ownerSub}:${correlationId}`)
        .digest('hex'),
    );
    const contentRef = await this.storage.put(
      file.buffer,
      file.mimetype,
      `imports/${batchId}/${contentHash}.${extension}`,
    );
    const result = await this.imports.receiveImport({
      bytes: file.buffer,
      format,
      templateVersion: version,
      ownerSub,
      correlationId,
      contentRef,
      batchId,
      parsed,
    });
    return response.status(202).json({
      batch_id: result.batch.batchId,
      status: 'QUEUED',
      template_version: result.batch.templateVersion,
      correlation_id: correlationId,
    });
  }

  @UseGuards(BulkUserBearerGuard)
  @Get(
    'api/v1/carga-masiva/productos/importaciones/por-correlacion/:correlationId',
  )
  async conciliarImportacionGeneralPorCorrelacion(
    @Param('correlationId') correlationId: string,
    @Req() request: BulkAuthenticatedRequest,
    @Res() response: Response,
  ) {
    response.setHeader('Cache-Control', 'no-store');
    // Provisional API extension: keep disabled until the central contract is approved.
    if (process.env.BULK_CORRELATION_RECONCILIATION_ENABLED !== 'true')
      throw new BulkDomainError('BATCH_NOT_FOUND', 'El lote no existe.');
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        correlationId,
      )
    )
      throw new BulkDomainError('INVALID_INPUT', 'correlationId inválido.');
    const batch = await this.imports.findByOwnerAndCorrelation(
      requireActorSub(request).toLowerCase(),
      correlationId.toLowerCase(),
    );
    if (!batch)
      throw new BulkDomainError('BATCH_NOT_FOUND', 'El lote no existe.');
    return response.status(200).json({
      batch_id: batch.batchId,
      correlation_id: batch.correlationId,
      status: batch.status,
      template_version: 2,
    });
  }

  @UseGuards(BulkUserBearerGuard)
  @Get('api/v1/carga-masiva/productos/importaciones/:batchId')
  async obtenerImportacionGeneralProductos(
    @Param('batchId') batchId: string,
    @Req() request: BulkAuthenticatedRequest,
  ) {
    assertBatchId(batchId);
    const { batch, rows } = await this.imports.getSnapshot(
      batchId,
      requireActorSub(request),
    );
    return {
      batch_id: batch.batchId,
      status: batch.status,
      total_rows: batch.totalRows,
      completed_rows: batch.completedRows,
      failed_rows: batch.failedRows,
      needs_reconciliation: batch.needsReconciliation,
      ...(process.env.BULK_RETRY_ELIGIBILITY_ENABLED === 'true'
        ? {
            reanudacion: await this.imports.getRetryEligibility(
              batchId,
              requireActorSub(request),
            ),
          }
        : {}),
      rows: rows.map(({ row, steps }) => ({
        row_id: row.rowId,
        status: row.status,
        applied_domains: row.appliedDomains,
        failed_domain: row.failedDomain,
        needs_reconciliation: row.needsReconciliation,
        code: row.errorCode,
        detail: row.errorDetail,
        steps: steps.map((step) => ({
          dominio: step.domain,
          status: step.status,
          code: step.errorCode,
          detail: step.errorDetail,
        })),
      })),
    };
  }

  @UseGuards(BulkUserBearerGuard)
  @Get('api/v1/carga-masiva/productos/importaciones/:batchId/reporte')
  async descargarReporteImportacionGeneral(
    @Param('batchId') batchId: string,
    @Req() request: BulkAuthenticatedRequest,
    @Res() response: Response,
  ) {
    assertBatchId(batchId);
    const { rows } = await this.imports.getSnapshot(
      batchId,
      requireActorSub(request),
    );
    const failed = rows.filter(({ row }) => row.status === 'FAILED');
    const quote = (value: unknown) => {
      const text = String(value ?? '');
      const safe = /^[\t\r\n ]*[=+@-]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    const lines = [
      'row_id,status,failed_domain,code,detail',
      ...failed.map(({ row }) =>
        [
          row.rowId,
          row.status,
          row.failedDomain,
          row.errorCode,
          row.errorDetail,
        ]
          .map(quote)
          .join(','),
      ),
    ];
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="reporte-importacion-${batchId}.csv"`,
    );
    return response.status(200).send(`${lines.join('\r\n')}\r\n`);
  }

  @UseGuards(BulkUserBearerGuard)
  @Post('api/v1/carga-masiva/productos/importaciones/:batchId/reanudar')
  @HttpCode(202)
  async reanudarImportacionGeneral(
    @Param('batchId') batchId: string,
    @Req() request: BulkAuthenticatedRequest,
    @Headers('x-correlation-id') correlationId: string | undefined,
    @Body() body: unknown,
  ) {
    assertBatchId(batchId);
    if (process.env.BULK_RETRY_CATALOG_V1_ENABLED === 'true') {
      if (
        !correlationId ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          correlationId,
        )
      )
        throw new BulkDomainError(
          'INVALID_INPUT',
          'X-Correlation-Id debe ser un UUID válido.',
        );
      if (
        body !== undefined &&
        (typeof body !== 'object' ||
          body === null ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== 'motivo'))
      )
        throw new BulkDomainError(
          'INVALID_INPUT',
          'Body de reanudación inválido.',
        );
      const motivo =
        body && typeof body === 'object' && 'motivo' in body
          ? Reflect.get(body, 'motivo')
          : null;
      if (
        motivo !== null &&
        (typeof motivo !== 'string' ||
          motivo.trim().length < 1 ||
          motivo.trim().length > 256)
      )
        throw new BulkDomainError(
          'INVALID_INPUT',
          'motivo debe tener 1–256 caracteres.',
        );
      return this.imports.resumeBatch(
        batchId,
        requireActorSub(request),
        correlationId.toLowerCase(),
        typeof motivo === 'string' ? motivo.trim() : null,
      );
    }
    return this.imports.resumeBatch(batchId, requireActorSub(request));
  }

  @UseGuards(BulkUserBearerGuard)
  @Post('api/v1/carga-masiva/productos/exportaciones')
  @HttpCode(202)
  async crearExportacionGeneralProductos(
    @Body()
    body: {
      formato?: unknown;
      alcance?: unknown;
      filtros?: unknown;
    },
    @Req() request: BulkAuthenticatedRequest,
    @Headers('x-correlation-id') correlationId?: string,
  ) {
    if (
      body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).some(
        (key) => key !== 'formato' && key !== 'alcance' && key !== 'filtros',
      )
    ) {
      throw new BadRequestException('VALIDACION');
    }
    return this.exports.create(
      body?.formato as 'CSV' | 'XLSX',
      requireActorSub(request),
      correlationId === undefined
        ? undefined
        : validateExportCorrelation(correlationId),
      body?.alcance !== undefined || body?.filtros !== undefined
        ? { alcance: body.alcance, filtros: body.filtros }
        : undefined,
    );
  }

  @UseGuards(BulkUserBearerGuard)
  @Get(
    'api/v1/carga-masiva/productos/exportaciones/por-correlacion/:correlationId',
  )
  @HttpCode(200)
  async conciliarExportacionGeneralPorCorrelacion(
    @Param('correlationId') correlationId: string,
    @Req() request: BulkAuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.setHeader('Cache-Control', 'private, no-store');
    return this.exports.getByCorrelation(
      requireActorSub(request),
      validateExportCorrelation(correlationId),
    );
  }

  @UseGuards(BulkUserBearerGuard)
  @Get('api/v1/carga-masiva/productos/exportaciones/:exportId')
  async obtenerExportacionGeneralProductos(
    @Param('exportId') exportId: string,
    @Req() request: BulkAuthenticatedRequest,
  ) {
    return this.exports.get(exportId, requireActorSub(request));
  }

  @UseGuards(BulkUserBearerGuard)
  @Get('api/v1/carga-masiva/productos/exportaciones/:exportId/archivo')
  async descargarExportacionGeneralProductos(
    @Param('exportId') exportId: string,
    @Req() request: BulkAuthenticatedRequest,
    @Res() response: Response,
  ) {
    const { job, manifest } = await this.exports.download(
      exportId,
      requireActorSub(request),
    );
    const bytes = await this.storage.get(manifest.contentRef);
    response.setHeader(
      'Content-Type',
      job.format === 'CSV'
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="exportacion-productos-${job.exportId}.${job.format.toLowerCase()}"`,
    );
    return response.status(200).send(bytes);
  }
}

function assertBatchId(batchId: string): void {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      batchId,
    )
  ) {
    throw new BulkDomainError('BATCH_NOT_FOUND', 'El lote no existe.');
  }
}

function validateExportCorrelation(value: string): string {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  ) {
    throw new BulkDomainError(
      'INVALID_INPUT',
      'La correlación debe ser un UUID válido.',
    );
  }
  return value.toLowerCase();
}

function uuidFromDigest(digest: string): string {
  const value = `${digest.slice(0, 12)}4${digest.slice(13, 16)}8${digest.slice(17, 20)}${digest.slice(20, 32)}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function requireActorSub(request: BulkAuthenticatedRequest): string {
  if (!request.bulkActorSub) throw new UnauthorizedException('TOKEN_INVALIDO');
  return request.bulkActorSub;
}
