import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import {
  CATALOG_IMAGE_MAX_BYTES,
  validateCatalogImageFile,
} from './catalog-image.validator.js';
import { CatalogImageService } from './catalog-image.service.js';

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

import { CatalogImageController } from './catalog-image.controller.js';

function makeTruncated66BytePng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  // 1-byte inflated IDAT: valid zlib stream, insufficient pixel data for 1x1 RGB (needs 4 bytes).
  const idat = deflateSync(Buffer.from([0]));
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeTruncated37ByteJpeg(): Buffer {
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    0x00,
    0x01,
    0x00,
    0x01,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x01,
    0x03,
    0x11,
    0x01, // SOF0 1x1
    0xff,
    0xda,
    0x00,
    0x0c,
    0x03,
    0x01,
    0x00,
    0x02,
    0x11,
    0x03,
    0x11,
    0x00,
    0x3f,
    0x00, // SOS without Huffman tables/image bitstream
    0xff,
    0xd9, // EOI
  ]);
}

function makeTruncated30ByteWebp(): Buffer {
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

async function captureHttpCodeAsync(
  fn: () => Promise<unknown>,
): Promise<{ status: number; code?: string }> {
  try {
    await fn();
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

describe('validateCatalogImageFile (G6-18 / P1-01)', () => {
  it('acepta PNG, JPEG y WebP reales decodificados completamente', async () => {
    const raw2x2 = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    const realPng = await sharp(raw2x2, {
      raw: { width: 2, height: 2, channels: 3 },
    })
      .png()
      .toBuffer();
    const realJpeg = await sharp(raw2x2, {
      raw: { width: 2, height: 2, channels: 3 },
    })
      .jpeg()
      .toBuffer();
    const realWebp = await sharp(raw2x2, {
      raw: { width: 2, height: 2, channels: 3 },
    })
      .webp()
      .toBuffer();

    await expect(
      validateCatalogImageFile({ buffer: realPng, mimetype: 'image/png' }),
    ).resolves.toMatchObject({
      mimeType: 'image/png',
      extension: 'png',
      width: 2,
      height: 2,
    });
    await expect(
      validateCatalogImageFile({ buffer: realJpeg, mimetype: 'image/jpeg' }),
    ).resolves.toMatchObject({
      mimeType: 'image/jpeg',
      extension: 'jpg',
      width: 2,
      height: 2,
    });
    await expect(
      validateCatalogImageFile({ buffer: realWebp, mimetype: 'image/webp' }),
    ).resolves.toMatchObject({
      mimeType: 'image/webp',
      extension: 'webp',
      width: 2,
      height: 2,
    });
  });

  it('rechaza los contraejemplos truncados/corruptos de PNG (66 B), JPEG (37 B) y WebP (30 B) con 422 IMAGEN_INVALIDA', async () => {
    const corruptPng = makeTruncated66BytePng();
    const corruptJpeg = makeTruncated37ByteJpeg();
    const corruptWebp = makeTruncated30ByteWebp();
    expect(corruptPng.length).toBeLessThanOrEqual(70);
    expect(corruptJpeg.length).toBe(37);
    expect(corruptWebp.length).toBe(30);

    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({ buffer: corruptPng, mimetype: 'image/png' }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });

    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: corruptJpeg,
          mimetype: 'image/jpeg',
        }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });

    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: corruptWebp,
          mimetype: 'image/webp',
        }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });
  });

  it('rechaza archivos truncados, formato declarado incompatible y disfrazados con 422 IMAGEN_INVALIDA', async () => {
    const raw2x2 = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
    const validPng = await sharp(raw2x2, {
      raw: { width: 2, height: 2, channels: 3 },
    })
      .png()
      .toBuffer();

    // Truncated PNG
    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: validPng.subarray(0, validPng.length - 8),
          mimetype: 'image/png',
        }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });

    // Format declared incompatible (real PNG bytes declared as image/jpeg)
    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({ buffer: validPng, mimetype: 'image/jpeg' }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });

    // Disguised text file
    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg"/>',
            'utf8',
          ),
          mimetype: 'image/png',
        }),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });
  });

  it('rechaza subida en CatalogImageController con 422 IMAGEN_INVALIDA ante PNG corrupto', async () => {
    const service = new CatalogImageService(
      { run: vi.fn() } as never,
      {
        isConfigured: () => true,
        buildPublicUrl: vi.fn(),
        uploadObject: vi.fn(),
      } as never,
    );
    const controller = new CatalogImageController(service);
    expect(
      await captureHttpCodeAsync(() =>
        controller.uploadImage(
          { buffer: makeTruncated66BytePng(), mimetype: 'image/png' },
          {
            catalogPrincipal: {
              kind: 'user',
              subject: '00000000-0000-4000-8000-000000000001',
            },
          } as never,
          '11111111-1111-4111-8111-111111111111',
          undefined,
        ),
      ),
    ).toEqual({ status: 422, code: 'IMAGEN_INVALIDA' });
  });

  it('rechaza archivos > 5 MiB con 413 ARCHIVO_EXCEDE_LIMITE', async () => {
    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: Buffer.alloc(CATALOG_IMAGE_MAX_BYTES + 1, 0),
          mimetype: 'image/png',
        }),
      ),
    ).toEqual({ status: 413, code: 'ARCHIVO_EXCEDE_LIMITE' });
  });

  it('rechaza MIME no soportado (SVG/GIF/PDF) con 415 TIPO_ARCHIVO_NO_SOPORTADO', async () => {
    expect(
      await captureHttpCodeAsync(() =>
        validateCatalogImageFile({
          buffer: Buffer.from('<svg/>', 'utf8'),
          mimetype: 'image/svg+xml',
        }),
      ),
    ).toEqual({ status: 415, code: 'TIPO_ARCHIVO_NO_SOPORTADO' });
  });
});
