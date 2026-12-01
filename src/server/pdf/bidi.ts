import bidiFactory from 'bidi-js';

const bidi = bidiFactory();

export interface Run {
  text: string;
  /** true when the run reads right-to-left (Arabic); false for digits, Latin codes and other left-to-right text */
  rtl: boolean;
}

const ARABIC_INDIC = /[\u0660-\u0669\u06F0-\u06F9]/g;
/** Arabic-Indic / Persian digits → Western digits: the whole system shows Western digits (and a font run of Arabic-script digits would be reversed). */
export const latinDigits = (s: string): string =>
  s.replace(ARABIC_INDIC, (d) => String(d.charCodeAt(0) >= 0x06f0 ? d.charCodeAt(0) - 0x06f0 : d.charCodeAt(0) - 0x0660));
export const hasRtl = (s: string): boolean => /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/.test(s);

// Characters PDF text must never carry: control codes, and every direction-changing code point found in DATA (embeddings, overrides,
// isolates, marks). Only our own `isolateLtr` markers below may steer the order of a line.
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

/** Private-use stand-ins that become LRI / PDI inside `visualRuns`; they are never drawn. */
const LTR_START = '\uE000';
const LTR_END = '\uE001';
const ISOLATES = /[\u2066-\u2069]/g;

/**
 * Numbers, dates, times, phone numbers and signed amounts must read as typed, whatever Arabic is around them. The bidi algorithm alone
 * cannot do that: after an Arabic LETTER every number becomes an "Arabic number", whose '-' separators are neutral, so "2026-11-30"
 * would be shown as "30-11-2026" and "-12.50" as "12.50-". Each such token is therefore isolated as a left-to-right unit. A token that is
 * glued to Latin letters, digits, '_', '-' or '.' on either side is part of a code ("AE-12", "ORD-2026-00001") and is left alone: cutting
 * a code into two isolated pieces would reorder them.
 */
const NUMERIC_UNIT = /(?<![A-Za-z0-9_\-.\/])(?:\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?|[+\-]?\d+(?:[.,:/\-]\d+)*%?)(?![A-Za-z0-9_]|[.,:/\-]\d)/g;

/** Marks `s` as one left-to-right unit inside right-to-left text (a date-time such as "2026-11-30 10:00" keeps its order and stays together). */
export const isolateLtr = (s: string): string => `${LTR_START}${s.replace(/[\uE000\uE001]/g, '')}${LTR_END}`;

/**
 * Unicode bidirectional algorithm (UAX #9) applied to one line of text. Returns the pieces in VISUAL order (left to right), ready to be
 * drawn one after the other: an Arabic word is handed to the font in logical order (the shaper joins its letters and reverses them),
 * digits and Latin codes are drawn as they are, spaces and punctuation are single pieces. Mirrored characters (brackets) inside
 * right-to-left text are swapped so they open toward the text they enclose.
 */
export function visualRuns(input: string, base: 'rtl' | 'ltr' = 'rtl'): Run[] {
  const s = latinDigits(input.replace(CONTROL, '')).replace(/\s+/g, ' ').replaceAll(LTR_START, '\u2066').replaceAll(LTR_END, '\u2069')
    .replace(NUMERIC_UNIT, (m) => `\u2066${m}\u2069`);
  if (!s) return [];
  const { levels } = bidi.getEmbeddingLevels(s, base);
  const mirrored = bidi.getMirroredCharactersMap(s, levels);
  const chars = s.split('');
  for (const [i, ch] of mirrored) chars[i] = ch;
  const logical: { text: string; level: number }[] = [];
  let start = 0;
  for (let i = 1; i <= chars.length; i++) {
    if (i === chars.length || levels[i] !== levels[start]) {
      logical.push({ text: chars.slice(start, i).join(''), level: levels[start] });
      start = i;
    }
  }
  // rule L2: from the highest level down to the lowest odd level, reverse every contiguous sequence at that level or higher
  const lv = logical.map((r) => r.level);
  const max = Math.max(...lv);
  const minOdd = Math.min(Infinity, ...lv.filter((l) => l % 2 === 1));
  for (let level = max; level >= minOdd; level--) {
    for (let i = 0; i < logical.length; ) {
      if (logical[i].level < level) {
        i++;
        continue;
      }
      let j = i;
      while (j < logical.length && logical[j].level >= level) j++;
      const seq = logical.slice(i, j).reverse();
      logical.splice(i, j - i, ...seq);
      i = j;
    }
  }
  // The font shaper joins and reverses the letters of ONE word correctly, but it does not reorder spaces / brackets / punctuation
  // around it. So every right-to-left run is cut into Arabic words and single neutral characters, and those pieces are placed
  // visually here (the logical order of a right-to-left run is reversed).
  const out: Run[] = [];
  const push = (text: string, rtl: boolean) => {
    const t = text.replace(ISOLATES, '');
    if (!t) return;
    const last = out[out.length - 1];
    // neighbouring left-to-right pieces are one string (Arabic pieces stay apart: the font shaper reverses what it is given)
    if (!rtl && last && !last.rtl) last.text += t;
    else out.push({ text: t, rtl });
  };
  for (const r of logical) {
    if (r.level % 2 === 0) {
      push(r.text, false);
      continue;
    }
    const atoms = r.text.match(RTL_WORD_OR_CHAR) ?? [];
    for (const a of atoms.reverse()) push(a, true);
  }
  return out;
}

const RTL_WORD_OR_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]+|[\s\S]/gu;
