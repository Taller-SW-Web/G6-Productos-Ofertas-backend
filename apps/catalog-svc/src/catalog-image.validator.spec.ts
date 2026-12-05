import { deflateSync } from 'node:zlib';
import {
  CATALOG_IMAGE_MAX_BYTES,
  validateCatalogImageFile,
} from './catalog-image.validator.js';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, body])), 0);
  return Buffer.concat([len, typeBuf, body, crcBuf]);
}

function makeTinyPng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeTinyWebp(): Buffer {
  const vp8 = Buffer.from([
    0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x02, 0x00, 0x02, 0x00,
  ]);
  const header = Buffer.alloc(20);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + 8 + vp8.length, 4);
  header.write('WEBP', 8, 'ascii');
  header.write('VP8 ', 12, 'ascii');
  header.writeUInt32LE(vp8.length, 16);
  return Buffer.concat([header, vp8]);
}

function captureHttpCode(fn: () => unknown): { status: number; code?: string } {
  try {
    fn();
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'getStatus' in error &&
      'getResponse' in error
    ) {
      const http = error as {
        getStatus: () => number;
        getResponse: () => unknown;
      };
      const resp = http.getResponse();
      return {
        status: http.getStatus(),
        code:
          resp && typeof resp === 'object' && 'code' in resp
            ? String((resp as { code: unknown }).code)
            : undefined,
      };
    }
  }
  throw new Error('Expected HttpException');
}

describe('validateCatalogImageFile (G6-18)', () => {
  it('acepta PNG y WebP estructuralmente válidos', () => {
    const png = validateCatalogImageFile({
      buffer: makeTinyPng(),
      mimetype: 'image/png',
    });
    expect(png).toMatchObject({
      mimeType: 'image/png',
      extension: 'png',
      width: 1,
      height: 1,
    });

    const webp = validateCatalogImageFile({
      buffer: makeTinyWebp(),
      mimetype: 'image/webp',
    });
    expect(webp).toMatchObject({
      mimeType: 'image/webp',
      extension: 'webp',
      width: 2,
      height: 2,
    });
  });

  it('rechaza archivos > 5 MiB con 413 ARCHIVO_EXCEDE_LIMITE', () => {
    expect(
      captureHttpCode(() =>
        validateCatalogImageFile({
          buffer: Buffer.alloc(CATALOG_IMAGE_MAX_BYTES + 1, 0),
          mimetype: 'image/png',
        }),
      ),
    ).toEqual({ status: 413, code: 'ARCHIVO_EXCEDE_LIMITE' });
  });

  it('rechaza MIME no soportado (SVG/GIF/PDF) con 415 TIPO_ARCHIVO_NO_SOPORTADO', () => {
    expect(
      captureHttpCode(() =>
        validateCatalogImageFile({
          buffer: Buffer.from('<svg/>', 'utf8'),
          mimetype: 'image/svg+xml',
        }),
      ),
    ).toEqual({ status: 415, code: 'TIPO_ARCHIVO_NO_SOPORTADO' });
  });

  it('rechaza archivo disfrazado o corrupto con 422 IMAGEN_INVALIDA', () => {
    expect(
      captureHttpCode(() =>
        validateCatalogImageFile({
          buffer: Buffer.from('not-a-real-png-at-all', 'utf8'),
          mimetype: 'image/png',
        }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });
  });
});
