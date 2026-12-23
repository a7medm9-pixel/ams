/** Turns the plain policy text from the settings into simple blocks: "1) …" heading, "* …" / "- …" bullet, "1. …" numbered line, "…:" sub-heading, else a paragraph. */
export type PolicyBlock = { type: 'h'; text: string } | { type: 'sub'; text: string } | { type: 'p'; text: string } | { type: 'ul'; items: string[] } | { type: 'ol'; items: string[] };

export function parsePolicy(text: string): PolicyBlock[] {
  const out: PolicyBlock[] = [];
  const list = (type: 'ul' | 'ol', item: string) => {
    const last = out[out.length - 1];
    if (last && (last.type === 'ul' || last.type === 'ol') && last.type === type) last.items.push(item);
    else out.push({ type, items: [item] });
  };
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.replace(/\u00a0/g, ' ').trim();
    if (!l) continue;
    const bullet = /^[*•-]\s+(.+)$/.exec(l);
    const num = /^[\d٠-٩]+[.]\s+(.+)$/.exec(l);
    if (bullet) list('ul', bullet[1]);
    else if (num) list('ol', num[1]);
    else if (/^[\d٠-٩]+\s*\)\s*\S/.test(l)) out.push({ type: 'h', text: l });
    else if (l.length <= 60 && /[:؟]$/.test(l)) out.push({ type: 'sub', text: l });
    else out.push({ type: 'p', text: l });
  }
  return out;
}
