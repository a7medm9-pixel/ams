import bwipjs from 'bwip-js/node';
import { AppError } from '../errors';
import type { Doc } from './doc';

/**
 * Real, scannable barcodes drawn as vector rectangles (no raster scaling, so they stay sharp at any printer resolution).
 * The bar patterns come from bwip-js (a reference implementation of the symbologies); nothing here approximates them.
 */

/** Code 128 carries printable ASCII only: refuse anything else instead of printing a code that decodes to something different. */
export function assertCode128(text: string) {
  if (!text || text.length > 40 || !/^[\x20-\x7E]+$/.test(text)) throw new AppError('INVALID_BARCODE_TEXT', 'نص الباركود غير صالح (أحرف ASCII فقط، حتى 40 حرفاً)', 400);
}

/** Space/bar widths in modules (a Code 128 symbol always starts with a bar). */
export function code128Pattern(text: string): number[] {
  assertCode128(text);
  const r = bwipjs.raw('code128', text, { includetext: false }) as { sbs: number[] }[];
  return r[0].sbs;
}

/**
 * Draws a Code 128 symbol with its quiet zones inside the box (x, y, width, height). Returns the width of one module in points, so the
 * caller can check it is printable (a thermal printer needs at least ~0.25 mm per module).
 */
export function drawCode128(doc: Doc, text: string, x: number, y: number, width: number, height: number, o: { quiet?: number; color?: string } = {}): { moduleWidth: number } {
  const sbs = code128Pattern(text);
  const quiet = o.quiet ?? 10;
  const modules = sbs.reduce((a, b) => a + b, 0);
  const mw = width / (modules + quiet * 2);
  let cx = x + quiet * mw;
  doc.fillColor(o.color ?? '#000000');
  sbs.forEach((w, i) => {
    if (i % 2 === 0) doc.rect(cx, y, w * mw, height).fill();
    cx += w * mw;
  });
  return { moduleWidth: mw };
}

export interface QrMatrix {
  size: number;
  /** row-major, 1 = dark */
  cells: number[];
}
export function qrMatrix(text: string, eclevel: 'L' | 'M' | 'Q' | 'H' = 'M'): QrMatrix {
  if (!text || text.length > 300) throw new AppError('INVALID_BARCODE_TEXT', 'نص رمز QR غير صالح (حتى 300 حرف)', 400);
  const r = bwipjs.raw('qrcode', text, `eclevel=${eclevel}`) as { pixs: number[]; pixx: number }[];
  return { size: r[0].pixx, cells: r[0].pixs };
}

/** Draws a QR code (with its 4-module quiet zone) inside a square of `size` points. */
export function drawQr(doc: Doc, text: string, x: number, y: number, size: number, o: { eclevel?: 'L' | 'M' | 'Q' | 'H'; quiet?: number; color?: string } = {}): { moduleWidth: number } {
  const m = qrMatrix(text, o.eclevel ?? 'M');
  const quiet = o.quiet ?? 4;
  const mw = size / (m.size + quiet * 2);
  doc.fillColor(o.color ?? '#000000');
  for (let row = 0; row < m.size; row++) {
    let col = 0;
    while (col < m.size) {
      if (!m.cells[row * m.size + col]) {
        col++;
        continue;
      }
      let end = col;
      while (end < m.size && m.cells[row * m.size + end]) end++;
      // horizontal runs are merged and every row overlaps the next by a hair so no seams show between rows
      doc.rect(x + (quiet + col) * mw, y + (quiet + row) * mw, (end - col) * mw, mw + 0.02).fill();
      col = end;
    }
  }
  return { moduleWidth: mw };
}

/** Inline SVG of a QR code (used by the 2FA enrolment screen so the secret never leaves the server in an image request). */
export function qrSvg(text: string, o: { eclevel?: 'L' | 'M' | 'Q' | 'H'; quiet?: number; px?: number } = {}): string {
  const m = qrMatrix(text, o.eclevel ?? 'M');
  const quiet = o.quiet ?? 4;
  const n = m.size + quiet * 2;
  let d = '';
  for (let row = 0; row < m.size; row++) {
    let col = 0;
    while (col < m.size) {
      if (!m.cells[row * m.size + col]) {
        col++;
        continue;
      }
      let end = col;
      while (end < m.size && m.cells[row * m.size + end]) end++;
      d += `M${quiet + col} ${quiet + row}h${end - col}v1h-${end - col}z`;
      col = end;
    }
  }
  const px = o.px ?? 220;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="QR"><rect width="${n}" height="${n}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
