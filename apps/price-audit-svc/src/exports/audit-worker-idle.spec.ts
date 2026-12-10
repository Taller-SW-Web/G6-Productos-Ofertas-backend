import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuditConfig } from '../config/environment.js';
import { AuditDatabase } from '../persistence/audit.database.js';
import { AuditRepository } from '../persistence/audit.repository.js';
import { SupabaseAuditExportStorage } from './audit-export-storage.js';
import { AuditFileExportWorker } from './audit-file-worker.js';

const config: AuditConfig = {
  nodeEnv: 'test',
  securityMode: 'G7_AUTHENTICATED',
  port: 3003,
  hotRetentionMonths: 24,
  archiveRetentionYears: 5,
  databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unused',
  databaseSsl: false,
  exportStorage: {
    url: 'http://127.0.0.1:1',
    key: 'fixture',
    bucket: 'price-audit-exports',
  },
};
let worker: AuditFileExportWorker;
let database: AuditDatabase;
function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  database = new AuditDatabase(config);
  const repository = new AuditRepository(database);
  const pending = vi
    .spyOn(repository, 'hasPendingExports')
    .mockResolvedValue(false);
  const process = vi
    .spyOn(repository, 'processExport')
    .mockResolvedValue(false);
  const ready = vi
    .spyOn(SupabaseAuditExportStorage.prototype, 'ready')
    .mockResolvedValue(true);
  const orphans = vi
    .spyOn(SupabaseAuditExportStorage.prototype, 'orphans')
    .mockResolvedValue([]);
  worker = new AuditFileExportWorker(config, repository);
  return { pending, process, ready, orphans };
}
afterEach(async () => {
  await worker?.onApplicationShutdown();
  await database?.onApplicationShutdown();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
describe('P2: worker remoto sin exportaciones reclamables', () => {
  it('sondea SQL cada 3s sin consultar disponibilidad ni reclamar; conserva el barrido por minuto', async () => {
    const { pending, process, ready, orphans } = fixture();
    await worker.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending).toHaveBeenCalledTimes(21);
    expect(ready).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect(orphans).toHaveBeenCalledTimes(2);
  });
  it('consulta disponibilidad fresca cuando llega trabajo y no reclama durante una caída', async () => {
    const { pending, process, ready } = fixture();
    await worker.onApplicationBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).not.toHaveBeenCalled();
    pending.mockResolvedValue(true);
    ready.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(process).not.toHaveBeenCalled();
    ready.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(process).toHaveBeenCalledTimes(1);
    ready.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(ready).toHaveBeenCalledTimes(3);
    expect(process).toHaveBeenCalledTimes(1);
  });
});
