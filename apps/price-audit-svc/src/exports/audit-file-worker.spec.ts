import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { renderCsv, renderPdf } from './audit-file-worker.js';

const FONT_CANDIDATES = [
  resolve('apps/price-audit-svc/assets/font/Abel-Regular.ttf'),
  'C:\\Windows\\Fonts\\arial.ttf',
  'C:\\Windows\\Fonts\\calibri.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  resolve('apps/price-audit-svc/test/fixtures/font/Abel-Regular.ttf'),
];

const TEST_FONT = FONT_CANDIDATES.find((candidate) => existsSync(candidate));
if (!TEST_FONT) {
  throw new Error(
    'Precondición incumplida: no se encontró ninguna fuente TTF para probar renderPdf.',
  );
}

function makeRow(
  index: number,
  reason = `Motivo ${index} con acentos áéíóúñ`,
): Parameters<typeof renderCsv>[0][number] {
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    sku: `SKU-AUD-${String(index).padStart(3, '0')}`,
    productId: `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    priceType: 'REGULAR',
    previous: '100.00',
    next: '119.90',
    variation: '19.90',
    operation: 'ACTUALIZACION',
    channel: index % 2 === 0 ? 'RETAIL' : null,
    reason,
    batchId: `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    userId: `usr-${index}`,
    email: `gestor.${index}@empresa.pe`,
    ip: '192.0.2.10',
    at: new Date('2026-10-15T14:30:00.000Z'),
    targetType: 'SKU',
  } as unknown as Parameters<typeof renderCsv>[0][number];
}

function pdfPageCount(buffer: Buffer): number {
  return (buffer.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
}

function decodeUtf16Hex(hex: string): string {
  const bytes = Buffer.from(hex, 'hex');
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
  }
  return out;
}

function extractPdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  const streams: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (const match of raw.matchAll(streamRe)) {
    const body = Buffer.from(match[1]!, 'latin1');
    try {
      streams.push(inflateSync(body).toString('latin1'));
    } catch {
      streams.push(match[1]!);
    }
  }

  const cmap = new Map<number, string>();
  for (const text of streams) {
    if (!text.includes('beginbfchar') && !text.includes('beginbfrange'))
      continue;
    for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
      for (const pair of block[1]!.matchAll(
        /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g,
      )) {
        cmap.set(Number.parseInt(pair[1]!, 16), decodeUtf16Hex(pair[2]!));
      }
    }
    for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const range of block[1]!.matchAll(
        /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:\[([\s\S]*?)\]|<([0-9a-fA-F]+)>)/g,
      )) {
        const start = Number.parseInt(range[1]!, 16);
        const end = Number.parseInt(range[2]!, 16);
        if (range[3] !== undefined) {
          const targets = [...range[3].matchAll(/<([0-9a-fA-F]+)>/g)].map((m) =>
            decodeUtf16Hex(m[1]!),
          );
          for (
            let code = start, idx = 0;
            code <= end && idx < targets.length;
            code += 1, idx += 1
          ) {
            cmap.set(code, targets[idx]!);
          }
        } else if (range[4] !== undefined) {
          let target = Number.parseInt(range[4], 16);
          for (let code = start; code <= end; code += 1, target += 1) {
            cmap.set(code, String.fromCharCode(target));
          }
        }
      }
    }
  }

  const decodeHexString = (hex: string): string => {
    let out = '';
    for (let i = 0; i + 3 < hex.length; i += 4) {
      const code = Number.parseInt(hex.slice(i, i + 4), 16);
      out += cmap.get(code) ?? '';
    }
    return out;
  };

  const decodeLiteralString = (literal: string): string => {
    const unescaped = literal
      .replace(/\\([()\\])/g, '$1')
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\([0-7]{1,3})/g, (_, oct: string) =>
        String.fromCharCode(Number.parseInt(oct, 8)),
      );
    if (cmap.size === 0) return unescaped;
    let out = '';
    for (let i = 0; i < unescaped.length; i += 1) {
      const code = unescaped.charCodeAt(i);
      out += cmap.get(code) ?? unescaped[i]!;
    }
    return out;
  };

  const parts: string[] = [];
  for (const text of streams) {
    if (text.includes('beginbfchar') || text.includes('beginbfrange')) continue;
    for (const op of text.matchAll(
      /\[([\s\S]*?)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj|\(([^)]*)\)\s*Tj/g,
    )) {
      if (op[1] !== undefined) {
        let line = '';
        for (const item of op[1].matchAll(/<([0-9a-fA-F]+)>|\(([^)]*)\)/g)) {
          line += item[1]
            ? decodeHexString(item[1])
            : decodeLiteralString(item[2] ?? '');
        }
        if (line) parts.push(line);
      } else if (op[2]) {
        parts.push(decodeHexString(op[2]));
      } else if (op[3]) {
        parts.push(decodeLiteralString(op[3]));
      }
    }
  }
  return parts.join(' ');
}

describe('AuditFileExportWorker renderPdf / renderCsv (G6-10)', () => {
  it('renderiza CSV con los 16 campos canónicos y BOM UTF-8', () => {
    const csv = renderCsv([makeRow(1)]).toString('utf8');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('id_auditoria');
    expect(csv).toContain('target_type');
    expect(csv).toContain('gestor.1@empresa.pe');
  });

  it('renderiza PDF con 0 registros sin error', async () => {
    const pdf = await renderPdf([], TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfPageCount(pdf)).toBe(1);
  });

  it('renderiza PDF con 1 registro, los 16 campos, Unicode, disposición sin solapamiento y motivo extenso sin truncar', async () => {
    const row = makeRow(
      1,
      `Inicio motivo áéíóúñ ÁÉÍÓÚÑ — € ${'detalle comercial '.repeat(25)}FIN-MOTIVO-COMPLETO`,
    );
    const rowWithChannel = { ...row, channel: 'RETAIL' };
    const pdf = await renderPdf([rowWithChannel], TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(5000);
    expect(pdfPageCount(pdf)).toBeGreaterThanOrEqual(1);

    // Verifica disposición reproducible de bloques de texto por página (coordenadas Tm sin colisión).
    const raw = pdf.toString('latin1');
    const contentStreams: string[] = [];
    for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
      try {
        const dec = inflateSync(Buffer.from(match[1]!, 'latin1')).toString(
          'latin1',
        );
        if (dec.includes('BT') && dec.includes('Tm')) contentStreams.push(dec);
      } catch {
        // ignore non-flate streams
      }
    }
    expect(contentStreams.length).toBeGreaterThanOrEqual(1);
    for (const stream of contentStreams) {
      const placements: string[] = [];
      for (const tm of stream.matchAll(/1 0 0 1 ([\d.-]+) ([\d.-]+) Tm/g)) {
        const x = Number(tm[1]);
        const y = Number(tm[2]);
        expect(x).toBeGreaterThanOrEqual(0);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(600);
        const key = `${x.toFixed(1)}:${y.toFixed(1)}`;
        expect(placements).not.toContain(key);
        placements.push(key);
      }
      expect(placements.length).toBeGreaterThan(5);
    }

    const extracted = extractPdfText(pdf).replace(/\s+/g, ' ');
    for (const expectedField of [
      rowWithChannel.id,
      rowWithChannel.sku!,
      rowWithChannel.productId,
      rowWithChannel.priceType,
      rowWithChannel.previous!,
      rowWithChannel.next!,
      rowWithChannel.variation!,
      rowWithChannel.operation,
      rowWithChannel.channel!,
      'Inicio motivo áéíóúñ ÁÉÍÓÚÑ — €',
      'FIN-MOTIVO-COMPLETO',
      rowWithChannel.batchId!,
      rowWithChannel.userId!,
      rowWithChannel.email!,
      rowWithChannel.ip!,
      '2026-10-15',
      rowWithChannel.targetType,
    ]) {
      expect(extracted).toContain(expectedField);
    }
    expect(extracted).toContain('Página 1 de');
  });

  it('renderiza PDF multipágina estable con más de 50 registros y pie paginado completo', async () => {
    const rows = Array.from({ length: 55 }, (_, idx) => makeRow(idx + 1));
    const pdf = await renderPdf(rows, TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    const pages = pdfPageCount(pdf);
    expect(pages).toBeGreaterThan(5);
    const extracted = extractPdfText(pdf).replace(/\s+/g, ' ');
    expect(extracted).toContain('SKU-AUD-001');
    expect(extracted).toContain('SKU-AUD-055');
    expect(extracted).toContain(`30000000-0000-4000-8000-000000000055`);
    expect(extracted).toContain(`Página 1 de ${pages}`);
    expect(extracted).toContain(`Página ${pages} de ${pages}`);
  });
});
