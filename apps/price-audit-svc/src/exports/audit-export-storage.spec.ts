import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SupabaseAuditExportStorage,
  AUDIT_MAX_BYTES,
} from './audit-export-storage.js';

const config = {
  url: 'https://storage.invalid',
  key: 'server-only-fixture',
  bucket: 'price-audit-exports',
};
const job = '11111111-1111-4111-8111-111111111111';
const artifact = '22222222-2222-4222-8222-222222222222';
afterEach(() => vi.unstubAllGlobals());
describe('Storage privado de Auditoría', () => {
  it.each(['sb_secret_local-fixture', 'legacy-server-fixture'])(
    'usa headers correctos según tipo de clave (%s)',
    async (key) => {
      const fetcher = vi
        .fn()
        .mockResolvedValue(Response.json({ id: config.bucket, public: false }));
      vi.stubGlobal('fetch', fetcher);
      expect(
        await new SupabaseAuditExportStorage({ ...config, key }).ready(),
      ).toBe(true);
      const headers = fetcher.mock.calls[0]![1].headers as Headers;
      expect(headers.get('apikey')).toBe(key);
      expect(headers.get('Authorization')).toBe(
        key.startsWith('sb_secret_') ? null : `Bearer ${key}`,
      );
    },
  );
  it('confirma bucket privado y rechaza el público o no disponible', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ id: config.bucket, public: false }),
      )
      .mockResolvedValueOnce(Response.json({ id: config.bucket, public: true }))
      .mockRejectedValueOnce(new Error('secret'));
    vi.stubGlobal('fetch', fetcher);
    const storage = new SupabaseAuditExportStorage(config);
    expect(await storage.ready()).toBe(true);
    expect(await storage.ready()).toBe(false);
    expect(await storage.ready()).toBe(false);
  });
  it('sube de forma inmutable y descarga por referencia validada, sin URL pública', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ Key: 'ok' }))
      .mockResolvedValueOnce(new Response('áéíóúñ'));
    vi.stubGlobal('fetch', fetcher);
    const storage = new SupabaseAuditExportStorage(config);
    const key = storage.key(job, artifact, 'CSV');
    await storage.put(key, Buffer.from('áéíóúñ'), 'text/csv');
    expect(fetcher.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      redirect: 'error',
    });
    const headers = fetcher.mock.calls[0]![1].headers as Headers;
    expect(headers.get('x-upsert')).toBe('false');
    expect(headers.get('apikey')).toBe(config.key);
    expect((await storage.get(key)).toString()).toBe('áéíóúñ');
    expect(fetcher.mock.calls[1]![0]).toContain(
      '/object/authenticated/price-audit-exports/',
    );
    expect(() => storage.key('../foreign', artifact, 'CSV')).toThrow(
      'REFERENCE_INVALID',
    );
    await expect(storage.get('https://foreign.invalid/file')).rejects.toThrow(
      'REFERENCE_INVALID',
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('no considera confirmada una subida fallida o un timeout y sanea el error', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockRejectedValueOnce(new Error('credential'))
        .mockResolvedValueOnce(new Response('', { status: 500 })),
    );
    const storage = new SupabaseAuditExportStorage(config);
    const key = storage.key(job, artifact, 'PDF');
    await expect(
      storage.put(key, Buffer.from('pdf'), 'application/pdf'),
    ).rejects.toThrow('AUDIT_STORAGE_UNAVAILABLE');
    await expect(
      storage.put(key, Buffer.from('pdf'), 'application/pdf'),
    ).rejects.toThrow('AUDIT_STORAGE_UNAVAILABLE');
  });
  it('limita bytes tanto de subida como de descarga', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response(new Uint8Array(AUDIT_MAX_BYTES + 1)));
    vi.stubGlobal('fetch', fetcher);
    const storage = new SupabaseAuditExportStorage(config),
      key = storage.key(job, artifact, 'CSV');
    await expect(
      storage.put(key, Buffer.alloc(AUDIT_MAX_BYTES + 1), 'text/csv'),
    ).rejects.toThrow('TOO_LARGE');
    expect(fetcher).not.toHaveBeenCalled();
    await expect(storage.get(key)).rejects.toThrow('TOO_LARGE');
  });
});
