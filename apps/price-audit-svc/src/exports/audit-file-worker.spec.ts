import { existsSync } from 'node:fs';
import { renderCsv, renderPdf } from './audit-file-worker.js';

const FONT_CANDIDATES = [
  'C:\\Windows\\Fonts\\arial.ttf',
  'C:\\Windows\\Fonts\\calibri.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
];

const TEST_FONT = FONT_CANDIDATES.find((candidate) => existsSync(candidate));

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

describe('AuditFileExportWorker renderPdf / renderCsv (G6-10)', () => {
  it('renderiza CSV con los 16 campos canónicos y BOM UTF-8', () => {
    const csv = renderCsv([makeRow(1)]).toString('utf8');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('id_auditoria');
    expect(csv).toContain('target_type');
    expect(csv).toContain('gestor.1@empresa.pe');
  });

  it('renderiza PDF con 0 registros sin error', async () => {
    if (!TEST_FONT) return;
    const pdf = await renderPdf([], TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfPageCount(pdf)).toBe(1);
  });

  it('renderiza PDF con 1 registro y motivo extenso con acentos sin truncar', async () => {
    if (!TEST_FONT) return;
    const longReason = 'Revisión especial de campaña áéíóúñ ÁÉÍÓÚÑ — '.repeat(
      25,
    );
    const pdf = await renderPdf([makeRow(1, longReason)], TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdf.length).toBeGreaterThan(5000);
    expect(pdfPageCount(pdf)).toBeGreaterThanOrEqual(1);
  });

  it('renderiza PDF multipágina estable con más de 50 registros', async () => {
    if (!TEST_FONT) return;
    const rows = Array.from({ length: 55 }, (_, idx) => makeRow(idx + 1));
    const pdf = await renderPdf(rows, TEST_FONT);
    expect(pdf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
    expect(pdfPageCount(pdf)).toBeGreaterThan(5);
  });
});
