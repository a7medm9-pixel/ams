import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BarcodeFormat, BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from '@zxing/library';

const run = promisify(execFile);

/**
 * Helpers that look at a PDF the way a printer / a scanner does: the file is rasterised by poppler (`pdftoppm`), and the barcodes are
 * decoded from those pixels by ZXing. Nothing here reads the drawing instructions, so a barcode that is drawn wrongly cannot pass.
 */

export interface Gray {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/** Parses a binary greyscale PGM ("P5"), the format `pdftoppm -gray` writes. */
export function parsePgm(buf: Buffer): Gray {
  let pos = 0;
  const token = () => {
    for (;;) {
      while (pos < buf.length && buf[pos] <= 0x20) pos++;
      if (buf[pos] === 0x23) {
        while (pos < buf.length && buf[pos] !== 0x0a) pos++;
        continue;
      }
      break;
    }
    const start = pos;
    while (pos < buf.length && buf[pos] > 0x20) pos++;
    return buf.toString('latin1', start, pos);
  };
  if (token() !== 'P5') throw new Error('not a binary PGM');
  const width = Number(token());
  const height = Number(token());
  if (Number(token()) !== 255) throw new Error('unsupported PGM depth');
  pos++; // exactly one whitespace byte follows the maximum value
  const data = new Uint8ClampedArray(buf.subarray(pos, pos + width * height));
  if (data.length !== width * height) throw new Error('truncated PGM');
  return { width, height, data };
}

async function inTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-pdf-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Renders every page of a PDF to greyscale pixels at the given resolution. */
export function renderPdf(pdf: Buffer, dpi = 300): Promise<Gray[]> {
  return inTempDir(async (dir) => {
    const file = path.join(dir, 'in.pdf');
    await writeFile(file, pdf);
    await run('pdftoppm', ['-r', String(dpi), '-gray', file, path.join(dir, 'page')]);
    const names = (await readdir(dir)).filter((n) => n.startsWith('page-') && n.endsWith('.pgm')).sort();
    return Promise.all(names.map(async (n) => parsePgm(await readFile(path.join(dir, n)))));
  });
}

/** Renders one page to a PNG file (for looking at it); returns the path. */
export function renderPng(pdf: Buffer, outPrefix: string, dpi = 110): Promise<void> {
  return inTempDir(async (dir) => {
    const file = path.join(dir, 'in.pdf');
    await writeFile(file, pdf);
    await run('pdftoppm', ['-r', String(dpi), '-png', file, outPrefix]);
  });
}

export function pdfInfo(pdf: Buffer): Promise<Record<string, string>> {
  return inTempDir(async (dir) => {
    const file = path.join(dir, 'in.pdf');
    await writeFile(file, pdf);
    const { stdout } = await run('pdfinfo', [file]);
    const out: Record<string, string> = {};
    for (const line of stdout.split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  });
}

/** Plain text of the PDF as poppler extracts it (reading order, one page after the other). */
export function pdfText(pdf: Buffer, args: string[] = []): Promise<string> {
  return inTempDir(async (dir) => {
    const file = path.join(dir, 'in.pdf');
    await writeFile(file, pdf);
    const { stdout } = await run('pdftotext', [...args, file, '-'], { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  });
}

export interface Word {
  text: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  page: number;
}

/** Every word with its position on the page (points), from poppler's bounding-box output. */
export async function pdfWords(pdf: Buffer): Promise<Word[]> {
  const xml = await pdfText(pdf, ['-bbox']);
  const words: Word[] = [];
  let page = 0;
  for (const line of xml.split('\n')) {
    if (line.includes('<page ')) page++;
    const m = /<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">(.*)<\/word>/.exec(line);
    if (m) {
      const text = m[5].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
      words.push({ text, xMin: +m[1], yMin: +m[2], xMax: +m[3], yMax: +m[4], page });
    }
  }
  return words;
}

type Symbology = 'CODE_128' | 'QR_CODE';

/** Decodes the (single) symbol of the given kind found anywhere in the image; null when nothing decodes. */
export function decodeGray(g: Gray, format: Symbology): string | null {
  const hints = new Map<DecodeHintType, unknown>();
  hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat[format]]);
  hints.set(DecodeHintType.TRY_HARDER, true);
  const reader = new MultiFormatReader();
  reader.setHints(hints);
  const bitmap = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(g.data, g.width, g.height)));
  try {
    return reader.decode(bitmap).getText();
  } catch {
    return null;
  }
}

/** Crops a rectangle given in points (72 per inch) out of a page rendered at `dpi`. */
export function crop(g: Gray, dpi: number, x: number, y: number, w: number, h: number): Gray {
  const k = dpi / 72;
  const x0 = Math.max(0, Math.floor(x * k));
  const y0 = Math.max(0, Math.floor(y * k));
  const x1 = Math.min(g.width, Math.ceil((x + w) * k));
  const y1 = Math.min(g.height, Math.ceil((y + h) * k));
  const width = x1 - x0;
  const height = y1 - y0;
  const data = new Uint8ClampedArray(width * height);
  for (let row = 0; row < height; row++) data.set(g.data.subarray((y0 + row) * g.width + x0, (y0 + row) * g.width + x0 + width), row * width);
  return { width, height, data };
}

/** Mean darkness (0 = white page, 1 = solid black) of an image: used to tell a blank page from a drawn one. */
export function ink(g: Gray): number {
  let sum = 0;
  for (const v of g.data) sum += 255 - v;
  return sum / (255 * g.data.length);
}
