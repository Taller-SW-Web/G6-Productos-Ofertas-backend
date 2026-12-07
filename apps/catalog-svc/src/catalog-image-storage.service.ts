import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { CatalogImageMimeType } from './catalog-image.validator.js';

const STORAGE_TIMEOUT_MS = 10_000;
const SAFE_OBJECT_PATH =
  /^products\/[a-f0-9]{16}\/[0-9a-f-]{36}\.(png|jpg|webp)$/;

type StorageConfig =
  | {
      mode: 'supabase';
      url: string;
      key: string;
      bucket: string;
    }
  | {
      mode: 'local';
      dir: string;
      publicBaseUrl: string;
    };

@Injectable()
export class CatalogImageStorageService {
  constructor(
    @Optional()
    @Inject('CATALOG_IMAGE_STORAGE_CONFIG')
    private readonly configured?: StorageConfig,
  ) {}

  private resolveConfig(): StorageConfig {
    if (this.configured) return this.configured;
    const localDir = process.env.CATALOG_IMAGE_LOCAL_DIR?.trim();
    const localBase = process.env.CATALOG_IMAGE_PUBLIC_BASE_URL?.trim();
    if (localDir || localBase) {
      const parsed = localBase ? URL.parse(localBase) : null;
      if (
        !localDir ||
        !isAbsolute(localDir) ||
        !parsed ||
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        !parsed.pathname.endsWith('/')
      ) {
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      }
      return {
        mode: 'local',
        dir: resolve(localDir),
        publicBaseUrl: parsed.href,
      };
    }

    const url = process.env.SUPABASE_URL?.trim();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    const bucket =
      process.env.CATALOG_IMAGE_BUCKET?.trim() || 'catalog-products';
    if (!url || !key || !bucket) {
      throw new ServiceUnavailableException({
        code: 'SERVICIO_NO_DISPONIBLE',
      });
    }
    return {
      mode: 'supabase',
      url: url.replace(/\/$/, ''),
      key,
      bucket,
    };
  }

  private assertSafeObjectPath(objectPath: string): void {
    if (!SAFE_OBJECT_PATH.test(objectPath) || objectPath.includes('..')) {
      throw new ServiceUnavailableException({
        code: 'SERVICIO_NO_DISPONIBLE',
      });
    }
  }

  buildPublicUrl(objectPath: string): string {
    this.assertSafeObjectPath(objectPath);
    const config = this.resolveConfig();
    if (config.mode === 'local') {
      return new URL(objectPath, config.publicBaseUrl).href;
    }
    const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
    return `${config.url}/storage/v1/object/public/${encodeURIComponent(config.bucket)}/${encodedPath}`;
  }

  async putObject(input: {
    objectPath: string;
    bytes: Buffer;
    mimeType: CatalogImageMimeType;
  }): Promise<{ publicUrl: string }> {
    this.assertSafeObjectPath(input.objectPath);
    const config = this.resolveConfig();
    const publicUrl = this.buildPublicUrl(input.objectPath);
    if (config.mode === 'local') {
      const target = resolve(config.dir, input.objectPath);
      if (!target.startsWith(config.dir)) {
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      }
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, input.bytes, { flag: 'wx', mode: 0o644 });
        await rename(temp, target);
      } catch {
        await rm(temp, { force: true }).catch(() => undefined);
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      }
      return { publicUrl };
    }

    const encodedPath = input.objectPath
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    const objectUrl = `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodedPath}`;
    try {
      const response = await fetch(objectUrl, {
        method: 'POST',
        headers: {
          apikey: config.key,
          authorization: `Bearer ${config.key}`,
          'content-type': input.mimeType,
          'cache-control': 'public, max-age=31536000, immutable',
          'x-upsert': 'false',
        },
        body: new Uint8Array(input.bytes),
        signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new ServiceUnavailableException({
          code: 'SERVICIO_NO_DISPONIBLE',
        });
      }
      return { publicUrl };
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException({
        code: 'SERVICIO_NO_DISPONIBLE',
      });
    }
  }

  async exists(objectPath: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (!SAFE_OBJECT_PATH.test(objectPath)) return false;
    let config: StorageConfig;
    try {
      config = this.resolveConfig();
    } catch {
      return false;
    }
    if (config.mode === 'local') {
      const target = resolve(config.dir, objectPath);
      if (!target.startsWith(config.dir)) return false;
      try {
        await access(target, constants.R_OK);
        return true;
      } catch {
        return false;
      }
    }
    const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
    const objectUrl = `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodedPath}`;
    try {
      const response = await fetch(objectUrl, {
        method: 'HEAD',
        headers: {
          apikey: config.key,
          authorization: `Bearer ${config.key}`,
          'cache-control': 'no-cache',
        },
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(STORAGE_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async removeObject(objectPath: string): Promise<boolean> {
    this.assertSafeObjectPath(objectPath);
    const config = this.resolveConfig();
    if (config.mode === 'local') {
      const target = resolve(config.dir, objectPath);
      if (!target.startsWith(config.dir)) {
        return false;
      }
      try {
        await rm(target);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
      }
    }
    const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
    const objectUrl = `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${encodedPath}`;
    try {
      const response = await fetch(objectUrl, {
        method: 'DELETE',
        headers: {
          apikey: config.key,
          authorization: `Bearer ${config.key}`,
        },
        signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS),
      });
      return response.ok || response.status === 404;
    } catch {
      return false;
    }
  }
}
