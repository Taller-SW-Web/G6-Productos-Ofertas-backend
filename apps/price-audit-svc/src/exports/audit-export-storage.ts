import type { AuditConfig } from '../config/environment.js';
import { uuid } from '../domain/audit.js';

export const AUDIT_MAX_BYTES = 32 * 1024 * 1024;
const objectPattern = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.(csv|pdf)$/i;

/** Server-only private Storage. Immutable keys identify both the job and attempt. */
export class SupabaseAuditExportStorage {
  private sweepOffset = 0;
  constructor(
    private readonly config: NonNullable<AuditConfig['exportStorage']>,
  ) {}

  key(jobId: string, artifactId: string, format: string): string {
    if (
      !uuid.test(jobId) ||
      !uuid.test(artifactId) ||
      !['CSV', 'PDF'].includes(format)
    )
      throw new Error('AUDIT_STORAGE_REFERENCE_INVALID');
    return `${jobId}.${artifactId}.${format.toLowerCase()}`;
  }
  private validate(key: string) {
    const parts = objectPattern.exec(key);
    if (!parts || !uuid.test(parts[1]!) || !uuid.test(parts[2]!))
      throw new Error('AUDIT_STORAGE_REFERENCE_INVALID');
  }
  private async request(path: string, init: RequestInit = {}) {
    try {
      const headers = new Headers(init.headers);
      headers.set('apikey', this.config.key);
      // Opaque server keys are not JWTs. Supabase resolves apikey to service_role.
      if (this.config.key.startsWith('sb_secret_'))
        headers.delete('Authorization');
      else headers.set('Authorization', `Bearer ${this.config.key}`);
      const response = await fetch(`${this.config.url}/storage/v1/${path}`, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      return response;
    } catch {
      throw new Error('AUDIT_STORAGE_UNAVAILABLE');
    }
  }
  private async bytes(response: Response, limit: number): Promise<Buffer> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('AUDIT_STORAGE_EMPTY_RESPONSE');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > limit) throw new Error('AUDIT_STORAGE_TOO_LARGE');
        chunks.push(part.value);
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks);
  }
  async ready(): Promise<boolean> {
    try {
      const response = await this.request(`bucket/${this.config.bucket}`);
      const bucket: unknown = JSON.parse(
        (await this.bytes(response, 64 * 1024)).toString('utf8'),
      );
      return (
        typeof bucket === 'object' &&
        bucket !== null &&
        'public' in bucket &&
        bucket.public === false &&
        'id' in bucket &&
        bucket.id === this.config.bucket
      );
    } catch {
      return false;
    }
  }
  async put(
    key: string,
    data: Buffer,
    contentType: 'text/csv' | 'application/pdf',
  ): Promise<void> {
    this.validate(key);
    if (data.length > AUDIT_MAX_BYTES)
      throw new Error('AUDIT_STORAGE_TOO_LARGE');
    const response = await this.request(`object/${this.config.bucket}/${key}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType, 'x-upsert': 'false' },
      body: new Uint8Array(data),
    });
    await response.body?.cancel();
  }
  async get(key: string): Promise<Buffer> {
    this.validate(key);
    return this.bytes(
      await this.request(`object/authenticated/${this.config.bucket}/${key}`),
      AUDIT_MAX_BYTES,
    );
  }
  async remove(key: string): Promise<void> {
    this.validate(key);
    const response = await this.request(`object/${this.config.bucket}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [key] }),
    });
    await response.body?.cancel();
  }
  async orphans(): Promise<
    Array<{ key: string; jobId: string; artifactId: string }>
  > {
    const response = await this.request(`object/list/${this.config.bucket}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prefix: '',
        limit: 500,
        offset: this.sweepOffset,
        sortBy: { column: 'updated_at', order: 'asc' },
      }),
    });
    const rows: unknown = JSON.parse(
      (await this.bytes(response, 1024 * 1024)).toString('utf8'),
    );
    if (!Array.isArray(rows)) throw new Error('AUDIT_STORAGE_LIST_INVALID');
    this.sweepOffset = rows.length === 500 ? this.sweepOffset + rows.length : 0;
    return rows.flatMap((row: unknown) => {
      if (
        typeof row !== 'object' ||
        row === null ||
        !('name' in row) ||
        typeof row.name !== 'string' ||
        !('updated_at' in row) ||
        typeof row.updated_at !== 'string'
      )
        return [];
      const match = objectPattern.exec(row.name);
      const modified = Date.parse(row.updated_at);
      if (
        !match ||
        !uuid.test(match[1]!) ||
        !uuid.test(match[2]!) ||
        !Number.isFinite(modified) ||
        Date.now() - modified < 15 * 60 * 1000
      )
        return [];
      return [{ key: row.name, jobId: match[1]!, artifactId: match[2]! }];
    });
  }
}
