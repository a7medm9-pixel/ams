import { existsSync } from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { AppError } from '../errors';
import { hasRtl, visualRuns } from './bidi';

export type Doc = InstanceType<typeof PDFDocument>;

export const FONT_REGULAR = 'Cairo';
export const FONT_BOLD = 'Cairo-Bold';
export const PT_PER_MM = 72 / 25.4;
export const mm = (v: number) => v * PT_PER_MM;

/** Cairo (SIL OFL 1.1) is vendored in `assets/fonts`; AMS_FONT_DIR can point elsewhere in a custom deployment. */
export function fontDir(): string {
  return process.env.AMS_FONT_DIR ? path.resolve(process.env.AMS_FONT_DIR) : path.join(process.cwd(), 'assets', 'fonts');
}

export function newDoc(o: { size: [number, number] | 'A4' | 'A3'; landscape?: boolean; margin?: number; title: string }): Doc {
  const dir = fontDir();
  const files = { [FONT_REGULAR]: path.join(dir, 'Cairo-Regular.ttf'), [FONT_BOLD]: path.join(dir, 'Cairo-Bold.ttf') };
  for (const f of Object.values(files)) {
    // a missing Arabic font must be a loud error, not a PDF full of empty boxes
    if (!existsSync(f)) throw new AppError('FONT_MISSING', 'خط الطباعة العربي غير موجود على الخادم (assets/fonts)', 500);
  }
  const doc = new PDFDocument({
    size: o.size,
    layout: o.landscape ? 'landscape' : 'portrait',
    margin: o.margin ?? 0,
    autoFirstPage: false,
    bufferPages: false,
    info: { Title: o.title, Author: 'AS GROUP', Creator: 'AS GROUP Management System', Producer: 'AMS' },
  });
  for (const [name, file] of Object.entries(files)) doc.registerFont(name, file);
  return doc;
}

export function collect(doc: Doc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

export interface TextOpts {
  size?: number;
  bold?: boolean;
  color?: string;
  /** box the text is aligned in; omit to draw from x */
  width?: number;
  /** 'right' is the natural start of Arabic text */
  align?: 'left' | 'right' | 'center';
  /**
   * paragraph direction used to order mixed Arabic / number runs. Default: right-to-left when the text contains Arabic, left-to-right
   * otherwise (so "+963…" or "-12.50" keep their sign on the left, and a plain code is drawn as typed).
   */
  dir?: 'rtl' | 'ltr';
  /** shrink the font until the text fits `width`, never below this size; beyond that it is cut with an ellipsis */
  minSize?: number;
  /** `y` is the text baseline instead of the top of the line box (the Cairo line box is much taller than its letters) */
  baseline?: boolean;
}

const font = (doc: Doc, bold?: boolean, size?: number) => {
  doc.font(bold ? FONT_BOLD : FONT_REGULAR);
  if (size) doc.fontSize(size);
};

/** Distance from the top of the line box to the baseline, in thousandths of the font size (from the embedded font's own metrics). */
const ascender = (doc: Doc): number => (doc as unknown as { _font: { ascender: number } })._font.ascender;

const autoDir = (text: string, dir?: 'rtl' | 'ltr'): 'rtl' | 'ltr' => dir ?? (hasRtl(text) ? 'rtl' : 'ltr');

/** Width of a line as drawn by `drawText` (all runs, same font). */
export function textWidth(doc: Doc, text: string, o: Pick<TextOpts, 'size' | 'bold' | 'dir'> = {}): number {
  font(doc, o.bold, o.size ?? 10);
  return visualRuns(text, autoDir(text, o.dir)).reduce((w, r) => w + doc.widthOfString(r.text), 0);
}

/** Splits text into lines no wider than `width` (breaks at spaces; a single over-long word keeps its own line). */
export function wrapText(doc: Doc, text: string, width: number, o: Pick<TextOpts, 'size' | 'bold'> = {}): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const next = line ? `${line} ${w}` : w;
    if (line && textWidth(doc, next, o) > width) {
      lines.push(line);
      line = w;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Draws ONE line of (possibly mixed Arabic / digits / Latin) text. Returns the final font size and the text actually drawn, so a caller
 * can tell when it was shrunk or cut.
 */
export function drawText(doc: Doc, text: string, x: number, y: number, o: TextOpts = {}): { size: number; text: string; width: number } {
  let size = o.size ?? 10;
  const dir = autoDir(text, o.dir);
  let shown = text;
  let runs = visualRuns(shown, dir);
  font(doc, o.bold, size);
  const measure = () => runs.reduce((w, r) => w + doc.widthOfString(r.text), 0);
  let total = measure();
  if (o.width !== undefined && total > o.width) {
    const min = o.minSize ?? size;
    while (size > min && total > o.width) {
      size = Math.max(min, size - 0.5);
      font(doc, o.bold, size);
      total = measure();
    }
    if (total > o.width) {
      // cut by characters until it fits, keeping an ellipsis
      let chars = [...shown];
      while (chars.length > 1 && total > o.width) {
        chars = chars.slice(0, -1);
        shown = chars.join('').trimEnd() + '…';
        runs = visualRuns(shown, dir);
        total = measure();
      }
    }
  }
  const align = o.align ?? 'left';
  let cx = x;
  if (o.width !== undefined) {
    if (align === 'right') cx = x + o.width - total;
    else if (align === 'center') cx = x + (o.width - total) / 2;
  }
  doc.fillColor(o.color ?? '#000000');
  font(doc, o.bold, size);
  const top = o.baseline ? y - (ascender(doc) / 1000) * size : y;
  for (const r of runs) {
    doc.text(r.text, cx, top, { lineBreak: false });
    cx += doc.widthOfString(r.text);
  }
  return { size, text: shown, width: total };
}
