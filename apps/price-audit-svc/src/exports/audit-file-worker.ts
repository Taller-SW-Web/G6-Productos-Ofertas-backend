import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { SupabaseAuditExportStorage } from './audit-export-storage.js';
import { PRICE_AUDIT_CONFIG, type AuditConfig } from '../config/environment.js';
import { AuditRepository } from '../persistence/audit.repository.js';
import type { auditLog, exportJobs } from '../persistence/audit.schema.js';
import type { AuditExportWorker } from '../http/audit.controller.js';
import { AuditHttpError } from '../http/audit-http.error.js';
import { assertExportLimit, uuid } from '../domain/audit.js';

type Row = typeof auditLog.$inferSelect;
const maxBytes = 32 * 1024 * 1024;
const columns = [
  'id_auditoria',
  'sku',
  'product_id',
  'tipo_precio',
  'precio_anterior',
  'precio_nuevo',
  'variacion_porcentual',
  'tipo_operacion',
  'canal_origen',
  'motivo_cambio',
  'batch_id',
  'usuario_id',
  'usuario_email',
  'ip_origen',
  'timestamp',
  'target_type',
];
const values = (row: Row): string[] => [
  row.id,
  row.sku ?? '',
  row.productId,
  row.priceType,
  row.previous ?? 'Sin precio anterior',
  row.next ?? 'Sin oferta',
  row.variation ?? 'No aplicable',
  row.operation,
  row.channel ?? '',
  row.reason,
  row.batchId ?? '',
  row.userId ?? '',
  row.email ?? '',
  row.ip ?? '',
  row.at.toISOString(),
  row.targetType,
];

export function renderCsv(rows: Row[]): Buffer {
  assertExportLimit('CSV', rows.length);
  const escape = (value: string, index: number) =>
    '"' +
    (![4, 5, 6].includes(index) && /^[\s]*[=+\-@\t\r\n]/u.test(value)
      ? "'" + value
      : value
    ).replaceAll('"', '""') +
    '"';
  return Buffer.from(
    '\uFEFF' +
      [columns, ...rows.map(values)]
        .map((row) => row.map(escape).join(','))
        .join('\r\n') +
      '\r\n',
  );
}

export async function renderPdf(rows: Row[], font: string): Promise<Buffer> {
  assertExportLimit('PDF', rows.length);
  const margin = 36;
  const pageWidth = 841.89;
  const pageHeight = 595.28;
  const contentWidth = pageWidth - margin * 2;
  const contentBottom = pageHeight - 54;
  const generatedAt = new Date().toISOString();

  const document = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin,
    bufferPages: true,
    autoFirstPage: false,
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  const finished = new Promise<Buffer>((resolve, reject) => {
    document.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes)
        document.destroy(new Error('Exportación demasiado grande.'));
      else chunks.push(chunk);
    });
    document.on('error', reject);
    document.on('end', () => resolve(Buffer.concat(chunks)));
  });

  // La fuente TTF explícita conserva acentos y caracteres Unicode en todas las páginas.
  try {
    document.registerFont('audit', font).font('audit');

    const startPage = (subtitle: string) => {
      document.addPage();
      document.save();
      document.rect(margin, 28, contentWidth, 42).fill('#0f172a');
      document
        .fillColor('#ffffff')
        .fontSize(13)
        .text('Productos y Ofertas — Auditoría de Precios', margin + 12, 37, {
          width: 440,
          lineBreak: false,
        });
      document
        .fontSize(8.5)
        .text(`${rows.length} registros · ${generatedAt}`, margin + 450, 40, {
          width: contentWidth - 462,
          align: 'right',
          lineBreak: false,
        });
      document.restore();
      document.fillColor('#334155').fontSize(10.5).text(subtitle, margin, 80, {
        width: contentWidth,
        lineBreak: false,
      });
      document.fillColor('#0f172a');
      document.y = 98;
    };

    if (rows.length === 0) {
      startPage('Resumen tabular de auditoría');
      document.save();
      document
        .roundedRect(margin, 110, contentWidth, 48, 4)
        .fillAndStroke('#f8fafc', '#cbd5e1');
      document.restore();
      document
        .fillColor('#334155')
        .fontSize(10)
        .text(
          'Sin registros de auditoría para los filtros seleccionados.',
          margin + 14,
          128,
          { width: contentWidth - 28 },
        );
    } else {
      const tableCols = [
        { label: '#', width: 28, align: 'left' as const },
        { label: 'Fecha (UTC)', width: 108, align: 'left' as const },
        { label: 'SKU', width: 82, align: 'left' as const },
        { label: 'Tipo', width: 56, align: 'left' as const },
        { label: 'Anterior', width: 62, align: 'right' as const },
        { label: 'Nuevo', width: 62, align: 'right' as const },
        { label: 'Var. %', width: 48, align: 'right' as const },
        { label: 'Operación', width: 84, align: 'left' as const },
        { label: 'Canal', width: 72, align: 'left' as const },
        { label: 'Usuario / Email', width: 167.89, align: 'left' as const },
      ];
      const rowHeight = 20;
      const drawTableHeader = () => {
        const y = document.y;
        document.save();
        document.rect(margin, y, contentWidth, 21).fill('#334155');
        document.restore();
        document.fillColor('#ffffff').fontSize(8);
        let x = margin;
        for (const col of tableCols) {
          document.text(col.label, x + 4, y + 6, {
            width: col.width - 8,
            align: col.align,
            lineBreak: false,
            ellipsis: true,
          });
          x += col.width;
        }
        document.fillColor('#0f172a');
        document.y = y + 21;
      };

      startPage('Resumen tabular de auditoría');
      drawTableHeader();
      for (const [index, row] of rows.entries()) {
        if (document.y + rowHeight > contentBottom) {
          startPage('Resumen tabular de auditoría (continuación)');
          drawTableHeader();
        }
        const y = document.y;
        document.save();
        document
          .rect(margin, y, contentWidth, rowHeight)
          .fill(index % 2 === 1 ? '#f8fafc' : '#ffffff');
        document
          .moveTo(margin, y + rowHeight)
          .lineTo(margin + contentWidth, y + rowHeight)
          .strokeColor('#e2e8f0')
          .lineWidth(0.5)
          .stroke();
        document.restore();

        const cells = [
          String(index + 1),
          row.at.toISOString().replace('T', ' ').slice(0, 19),
          row.sku ?? row.productId,
          row.priceType,
          row.previous ?? '—',
          row.next ?? '—',
          row.variation ?? '—',
          row.operation,
          row.channel ?? 'GLOBAL',
          row.email ?? row.userId ?? 'No informado',
        ];
        document.fillColor('#0f172a').fontSize(7.8);
        let x = margin;
        for (let i = 0; i < tableCols.length; i++) {
          const col = tableCols[i]!;
          document.text(cells[i]!, x + 4, y + 6, {
            width: col.width - 8,
            align: col.align,
            lineBreak: false,
            ellipsis: true,
          });
          x += col.width;
        }
        document.y = y + rowHeight;
      }

      if (document.y + 80 > contentBottom) {
        startPage('Detalle completo por registro');
      } else {
        document.y += 14;
        document
          .fillColor('#334155')
          .fontSize(10.5)
          .text('Detalle completo por registro', margin, document.y, {
            width: contentWidth,
            lineBreak: false,
          });
        document.y += 18;
      }

      const splitLongLine = (text: string, maxChars = 420): string[] => {
        if (text.length <= maxChars) return [text];
        const parts: string[] = [];
        let remaining = text;
        while (remaining.length > maxChars) {
          let cut = remaining.lastIndexOf(' ', maxChars);
          if (cut < Math.floor(maxChars * 0.5)) cut = maxChars;
          parts.push(remaining.slice(0, cut));
          remaining = remaining.slice(cut).trimStart();
        }
        if (remaining.length) parts.push(remaining);
        return parts;
      };

      for (const [index, row] of rows.entries()) {
        const fields = values(row);
        const headerText = `Registro #${index + 1} · ${row.sku ?? row.productId} · ${row.operation} · ${row.at.toISOString()}`;
        if (document.y + 38 > contentBottom) {
          startPage('Detalle completo por registro (continuación)');
        }
        const cardY = document.y;
        document.save();
        document.rect(margin, cardY, contentWidth, 20).fill('#e2e8f0');
        document.restore();
        document
          .fillColor('#0f172a')
          .fontSize(9)
          .text(headerText, margin + 8, cardY + 5, {
            width: contentWidth - 16,
            lineBreak: false,
            ellipsis: true,
          });
        document.y = cardY + 24;

        document.fontSize(8.2);
        for (const [i, value] of fields.entries()) {
          const fullText = `${columns[i]}: ${value || 'No informado'}`;
          for (const segment of splitLongLine(fullText)) {
            const h = Math.max(
              11,
              document.heightOfString(segment, { width: contentWidth - 16 }),
            );
            if (document.y + h > contentBottom) {
              startPage('Detalle completo por registro (continuación)');
              document.fontSize(8.2);
            }
            document
              .fillColor('#1e293b')
              .text(segment, margin + 8, document.y, {
                width: contentWidth - 16,
              });
          }
        }
        document.y += 8;
      }
    }

    const range = document.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      document.switchToPage(i);
      document.page.margins.bottom = 0;
      document.save();
      document
        .moveTo(margin, pageHeight - 44)
        .lineTo(margin + contentWidth, pageHeight - 44)
        .strokeColor('#cbd5e1')
        .lineWidth(0.5)
        .stroke();
      document.restore();
      document
        .fillColor('#64748b')
        .fontSize(8)
        .text(
          'Productos y Ofertas · Reporte oficial de auditoría de precios',
          margin,
          pageHeight - 36,
          { width: 420, lineBreak: false },
        )
        .text(
          `Página ${i + 1} de ${range.count}`,
          margin + 420,
          pageHeight - 36,
          { width: contentWidth - 420, align: 'right', lineBreak: false },
        );
    }
    document.end();
  } catch (error) {
    document.destroy(
      error instanceof Error ? error : new Error('PDF no disponible.'),
    );
  }
  return finished;
}

@Injectable()
export class AuditFileExportWorker
  implements AuditExportWorker, OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly storage?: SupabaseAuditExportStorage;
  private timer?: ReturnType<typeof setInterval>;
  private lastOrphanSweepAt = 0;
  private active?: Promise<void>;
  private closing = false;
  private readonly logger = new Logger(AuditFileExportWorker.name);
  constructor(
    @Inject(PRICE_AUDIT_CONFIG) private readonly config: AuditConfig,
    @Inject(AuditRepository) private readonly repository: AuditRepository,
  ) {
    if (config.exportStorage)
      this.storage = new SupabaseAuditExportStorage(config.exportStorage);
  }
  supports(format: string) {
    return Boolean(
      (this.storage || this.config.exportDirectory) &&
      (format === 'CSV' || (format === 'PDF' && this.config.exportFont)),
    );
  }
  async ready() {
    if (this.storage) {
      try {
        if (this.config.exportFont)
          await access(this.config.exportFont, constants.R_OK);
        return await this.storage.ready();
      } catch {
        return false;
      }
    }
    if (!this.config.exportDirectory) return true;
    try {
      await access(
        this.config.exportDirectory,
        constants.R_OK | constants.W_OK,
      );
      if (this.config.exportFont)
        await access(this.config.exportFont, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }
  async onApplicationBootstrap() {
    if (!this.storage && !this.config.exportDirectory) return;
    if (!this.storage) {
      await mkdir(this.config.exportDirectory!, {
        recursive: true,
        mode: 0o700,
      });
      await access(
        this.config.exportDirectory!,
        constants.R_OK | constants.W_OK,
      );
      if (this.config.exportFont)
        await access(this.config.exportFont, constants.R_OK);
    }
    this.timer = setInterval(() => this.wake(), 3000);
    this.timer.unref();
    this.wake();
  }
  wake() {
    if (
      this.active ||
      this.closing ||
      (!this.storage && !this.config.exportDirectory)
    )
      return;
    this.active = this.run()
      .catch(() =>
        this.logger.warn(
          'Exportaciones de auditoría temporalmente no disponibles.',
        ),
      )
      .finally(() => {
        this.active = undefined;
      });
  }
  private async run() {
    // Probe SQL before remote readiness, without claiming a job or caching privacy.
    const pending =
      !this.storage || (await this.repository.hasPendingExports());
    if (pending && this.storage && !(await this.storage.ready())) return;
    for (let i = 0; pending && i < 10 && !this.closing; i++) {
      if (
        !(await this.repository.processExport(async (job, rows) => {
          if (!this.supports(job.format))
            throw new Error('Formato no disponible.');
          const data =
            job.format === 'CSV'
              ? renderCsv(rows)
              : await renderPdf(rows, this.config.exportFont!);
          if (data.length > maxBytes)
            throw new Error('Exportación demasiado grande.');
          const artifactId = randomUUID();
          if (this.storage) {
            const key = this.storage.key(job.id, artifactId, job.format);
            await this.storage.put(
              key,
              data,
              job.format === 'CSV' ? 'text/csv' : 'application/pdf',
            );
            return {
              artifactId,
              reference: `audit-storage:${artifactId}`,
              discard: () => this.storage!.remove(key),
            };
          }
          const path = this.path(job, artifactId);
          const temporary = path + '.' + randomUUID() + '.tmp';
          try {
            await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
            await rename(temporary, path);
          } finally {
            await rm(temporary, { force: true });
          }
          return {
            artifactId,
            discard: () => rm(path, { force: true }),
          };
        }))
      )
        break;
    }
    if (Date.now() - this.lastOrphanSweepAt >= 60_000) {
      try {
        await this.cleanupOrphanedArtifacts();
        this.lastOrphanSweepAt = Date.now();
      } catch {
        this.logger.warn('No se pudieron limpiar artefactos huérfanos.');
      }
    }
  }
  async cleanupOrphanedArtifacts(): Promise<number> {
    if (this.storage) {
      const candidates = await this.storage.orphans();
      if (!candidates.length) return 0;
      const jobs = new Map(
        (
          await this.repository.exportArtifactJobs(
            candidates.map((c) => c.jobId),
          )
        ).map((j) => [j.id, j]),
      );
      let removed = 0;
      for (const candidate of candidates) {
        const job = jobs.get(candidate.jobId);
        // Retain in-flight and referenced objects, including ambiguous COMMIT results.
        if (
          job?.status === 'PROCESSING' ||
          job?.downloadUrl === `audit-storage:${candidate.artifactId}`
        )
          continue;
        await this.storage.remove(candidate.key);
        removed++;
      }
      return removed;
    }
    const directory = this.config.exportDirectory;
    if (!directory) return 0;
    const orphanAge = 15 * 60 * 1000;
    const uuidPart =
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
    const completeArtifact = new RegExp(
      `^(${uuidPart})\\.(${uuidPart})\\.(csv|pdf)$`,
      'i',
    );
    const temporaryArtifact = new RegExp(
      `^(${uuidPart})\\.(${uuidPart})\\.(csv|pdf)\\.(${uuidPart})\\.tmp$`,
      'i',
    );
    const candidates: Array<{
      name: string;
      jobId: string;
      artifactId?: string;
      temporary: boolean;
      modifiedAt: number;
    }> = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const complete = completeArtifact.exec(entry.name);
      const temporary = temporaryArtifact.exec(entry.name);
      if (!complete && !temporary) continue;
      const modifiedAt = (await stat(join(directory, entry.name))).mtimeMs;
      if (Date.now() - modifiedAt < orphanAge) continue;
      candidates.push({
        name: entry.name,
        jobId: (complete ?? temporary)![1]!,
        ...(!temporary ? { artifactId: complete![2]! } : {}),
        temporary: Boolean(temporary),
        modifiedAt,
      });
    }
    candidates.sort((left, right) => left.modifiedAt - right.modifiedAt);
    const batch = candidates.slice(0, 500);
    if (!batch.length) return 0;
    const jobs = new Map<
      string,
      Awaited<ReturnType<AuditRepository['exportArtifactJobs']>>[number]
    >();
    for (let offset = 0; offset < batch.length; offset += 500) {
      const rows = await this.repository.exportArtifactJobs(
        batch.slice(offset, offset + 500).map((candidate) => candidate.jobId),
      );
      for (const row of rows) jobs.set(row.id, row);
    }
    let removed = 0;
    for (const candidate of batch) {
      const job = jobs.get(candidate.jobId);
      if (!job || job.status !== 'PROCESSING') {
        if (
          candidate.temporary ||
          job?.downloadUrl !== `audit-artifact:${candidate.artifactId}`
        ) {
          await rm(join(directory, candidate.name), { force: true });
          removed++;
        }
      }
    }
    return removed;
  }
  private path(job: typeof exportJobs.$inferSelect, artifactId: string) {
    if (
      !this.config.exportDirectory ||
      !uuid.test(job.id) ||
      !uuid.test(artifactId) ||
      !['CSV', 'PDF'].includes(job.format)
    )
      throw new AuditHttpError(503, 'SERVICIO_NO_DISPONIBLE');
    return join(
      this.config.exportDirectory,
      `${job.id}.${artifactId}.${job.format.toLowerCase()}`,
    );
  }
  private downloadPath(job: typeof exportJobs.$inferSelect) {
    const artifact = /^audit-artifact:([0-9a-f-]{36})$/i.exec(
      job.downloadUrl ?? '',
    )?.[1];
    if (artifact && uuid.test(artifact)) return this.path(job, artifact);
    if (
      job.downloadUrl !== null ||
      !this.config.exportDirectory ||
      !uuid.test(job.id) ||
      !['CSV', 'PDF'].includes(job.format)
    )
      throw new AuditHttpError(503, 'SERVICIO_NO_DISPONIBLE');
    // Keep compatibility with files completed before artifact references were persisted.
    return join(
      this.config.exportDirectory,
      `${job.id}.${job.format.toLowerCase()}`,
    );
  }
  async download(job: typeof exportJobs.$inferSelect) {
    if (job.status !== 'COMPLETED')
      throw new AuditHttpError(503, 'SERVICIO_NO_DISPONIBLE');
    try {
      const remoteArtifact = /^audit-storage:([0-9a-f-]{36})$/i.exec(
        job.downloadUrl ?? '',
      )?.[1];
      if (remoteArtifact) {
        if (!this.storage) throw new Error();
        const data = await this.storage.get(
          this.storage.key(job.id, remoteArtifact, job.format),
        );
        return {
          data,
          contentType:
            job.format === 'CSV'
              ? ('text/csv' as const)
              : ('application/pdf' as const),
        };
      }
      const path = this.downloadPath(job);
      if ((await stat(path)).size > maxBytes) throw new Error();
      const data = await readFile(path);
      if (data.length > maxBytes) throw new Error();
      return {
        data,
        contentType:
          job.format === 'CSV'
            ? ('text/csv' as const)
            : ('application/pdf' as const),
      };
    } catch {
      throw new AuditHttpError(503, 'SERVICIO_NO_DISPONIBLE');
    }
  }
  async onApplicationShutdown() {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }
}
