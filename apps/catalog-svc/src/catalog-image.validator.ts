import { HttpException } from '@nestjs/common';
import { inflateSync } from 'node:zlib';
import sharp from 'sharp';

export const CATALOG_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CATALOG_IMAGE_MAX_DIMENSION = 8192;
export const CATALOG_IMAGE_MAX_PIXELS = 40_000_000;

export type CatalogImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface ValidatedCatalogImage {
  readonly bytes: Buffer;
  readonly mimeType: CatalogImageMimeType;
  readonly extension: 'png' | 'jpg' | 'webp';
  readonly width: number;
  readonly height: number;
}

const SUPPORTED_MIMES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
]);

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 1 &&
    height >= 1 &&
    width <= CATALOG_IMAGE_MAX_DIMENSION &&
    height <= CATALOG_IMAGE_MAX_DIMENSION &&
    width * height <= CATALOG_IMAGE_MAX_PIXELS
  );
}

function inspectPng(data: Buffer): { width: number; height: number } | null {
  if (data.length < 45 || !data.subarray(0, 8).equals(PNG_SIGNATURE))
    return null;
  let pos = 8;
  let ihdr = false;
  let end = false;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];
  while (pos + 12 <= data.length) {
    const size = data.readUInt32BE(pos);
    if (size > data.length - pos - 12) return null;
    const type = data.toString('ascii', pos + 4, pos + 8);
    const start = pos + 8;
    const finish = start + size;
    if (crc32(data.subarray(pos + 4, finish)) !== data.readUInt32BE(finish))
      return null;
    if (!ihdr) {
      if (type !== 'IHDR' || size !== 13) return null;
      width = data.readUInt32BE(start);
      height = data.readUInt32BE(start + 4);
      if (!validDimensions(width, height)) return null;
      ihdr = true;
    } else if (type === 'IHDR') {
      return null;
    }
    if (type === 'IDAT') idatParts.push(data.subarray(start, finish));
    pos = finish + 4;
    if (type === 'IEND') {
      if (size !== 0 || pos !== data.length) return null;
      end = true;
      break;
    }
  }
  if (!end || !idatParts.length) return null;
  try {
    const inflated = inflateSync(Buffer.concat(idatParts), {
      maxOutputLength: 64 * 1024 * 1024,
    });
    return inflated.length > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

function inspectJpeg(data: Buffer): { width: number; height: number } | null {
  if (
    data.length < 12 ||
    data[0] !== 0xff ||
    data[1] !== 0xd8 ||
    data[data.length - 2] !== 0xff ||
    data[data.length - 1] !== 0xd9
  )
    return null;
  let pos = 2;
  let width = 0;
  let height = 0;
  let frame = false;
  let scan = false;
  while (pos < data.length - 1) {
    if (data[pos++] !== 0xff) return null;
    while (data[pos] === 0xff) pos++;
    const marker = data[pos++];
    if (marker === undefined || marker === 0) return null;
    if (marker === 0xd9) {
      return pos === data.length &&
        frame &&
        scan &&
        validDimensions(width, height)
        ? { width, height }
        : null;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > data.length) return null;
    const length = data.readUInt16BE(pos);
    if (length < 2 || pos + length > data.length) return null;
    if (
      [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf,
      ].includes(marker)
    ) {
      if (length < 8) return null;
      height = data.readUInt16BE(pos + 3);
      width = data.readUInt16BE(pos + 5);
      if (!validDimensions(width, height)) return null;
      frame = true;
    }
    pos += length;
    if (marker === 0xda) {
      scan = true;
      while (pos < data.length - 1) {
        if (data[pos] !== 0xff) {
          pos++;
          continue;
        }
        const next = data[pos + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          pos += 2;
          continue;
        }
        break;
      }
    }
  }
  return null;
}

function inspectWebp(data: Buffer): { width: number; height: number } | null {
  if (
    data.length < 20 ||
    data.toString('ascii', 0, 4) !== 'RIFF' ||
    data.toString('ascii', 8, 12) !== 'WEBP' ||
    data.readUInt32LE(4) + 8 !== data.length
  )
    return null;
  let pos = 12;
  let width = 0;
  let height = 0;
  let frame = false;
  while (pos + 8 <= data.length) {
    const kind = data.toString('ascii', pos, pos + 4);
    const size = data.readUInt32LE(pos + 4);
    const start = pos + 8;
    const next = start + size + (size & 1);
    if (next > data.length) return null;
    if (
      kind === 'VP8 ' &&
      size >= 10 &&
      data
        .subarray(start + 3, start + 6)
        .equals(Buffer.from([0x9d, 0x01, 0x2a]))
    ) {
      width = data.readUInt16LE(start + 6) & 0x3fff;
      height = data.readUInt16LE(start + 8) & 0x3fff;
      if (!validDimensions(width, height)) return null;
      frame = true;
    }
    if (kind === 'VP8L' && size >= 5 && data[start] === 0x2f) {
      const b1 = data[start + 1]!;
      const b2 = data[start + 2]!;
      const b3 = data[start + 3]!;
      const b4 = data[start + 4]!;
      width = 1 + (((b2 & 0x3f) << 8) | b1);
      height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
      if (!validDimensions(width, height)) return null;
      frame = true;
    }
    if (kind === 'VP8X' && size >= 10) {
      width =
        1 +
        (data[start + 4]! | (data[start + 5]! << 8) | (data[start + 6]! << 16));
      height =
        1 +
        (data[start + 7]! | (data[start + 8]! << 8) | (data[start + 9]! << 16));
      if (!validDimensions(width, height)) return null;
    }
    pos = next;
  }
  return pos === data.length && frame && validDimensions(width, height)
    ? { width, height }
    : null;
}

/** Validates uploaded catalog image MIME type, size limit, binary signature, full decode, and safe dimensions. */
export async function validateCatalogImageFile(
  file: { buffer?: Buffer; mimetype?: string } | undefined,
): Promise<ValidatedCatalogImage> {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw new HttpException({ code: 'ARCHIVO_INVALIDO' }, 400);
  }
  if (file.buffer.length === 0) {
    throw new HttpException({ code: 'IMAGEN_INVALIDA' }, 422);
  }
  if (file.buffer.length > CATALOG_IMAGE_MAX_BYTES) {
    throw new HttpException({ code: 'ARCHIVO_EXCEDE_LIMITE' }, 413);
  }
  const declaredMime = String(file.mimetype ?? '')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  if (!SUPPORTED_MIMES.has(declaredMime)) {
    throw new HttpException({ code: 'TIPO_ARCHIVO_NO_SOPORTADO' }, 415);
  }
  const normalizedMime: CatalogImageMimeType =
    declaredMime === 'image/jpg'
      ? 'image/jpeg'
      : (declaredMime as CatalogImageMimeType);

  const dims =
    normalizedMime === 'image/png'
      ? inspectPng(file.buffer)
      : normalizedMime === 'image/jpeg'
        ? inspectJpeg(file.buffer)
        : inspectWebp(file.buffer);
  if (!dims) {
    throw new HttpException({ code: 'IMAGEN_INVALIDA' }, 422);
  }

  const expectedSharpFormat =
    normalizedMime === 'image/png'
      ? 'png'
      : normalizedMime === 'image/jpeg'
        ? 'jpeg'
        : 'webp';

  try {
    const decoder = sharp(file.buffer, {
      failOn: 'error',
      limitInputPixels: CATALOG_IMAGE_MAX_PIXELS,
    });
    const metadata = await decoder.metadata();
    if (
      metadata.format !== expectedSharpFormat ||
      !metadata.width ||
      !metadata.height ||
      !validDimensions(metadata.width, metadata.height)
    ) {
      throw new HttpException({ code: 'IMAGEN_INVALIDA' }, 422);
    }
    const { info } = await decoder.raw().toBuffer({ resolveWithObject: true });
    if (
      !validDimensions(info.width, info.height) ||
      info.width !== dims.width ||
      info.height !== dims.height
    ) {
      throw new HttpException({ code: 'IMAGEN_INVALIDA' }, 422);
    }
  } catch (error) {
    if (error instanceof HttpException) throw error;
    throw new HttpException({ code: 'IMAGEN_INVALIDA' }, 422);
  }

  return {
    bytes: file.buffer,
    mimeType: normalizedMime,
    extension:
      normalizedMime === 'image/jpeg'
        ? 'jpg'
        : normalizedMime === 'image/png'
          ? 'png'
          : 'webp',
    width: dims.width,
    height: dims.height,
  };
}
