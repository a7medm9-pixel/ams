/** The rate two exchanged amounts come to, said the way people say it: how much one dollar (or one unit of the stronger currency) is worth. */
export interface Amount {
  amount: number;
  currency: string;
}
/** Keeps «1 USD = 12,000 SYP» in its own order inside an Arabic sentence (Unicode left-to-right isolate). */
export const ltr = (s: string) => `\u2066${s}\u2069`;

export function pairRate(a: Amount, b: Amount): string | null {
  if (!(a.amount > 0) || !(b.amount > 0) || a.currency === b.currency) return null;
  const base = a.currency === 'USD' ? a : b.currency === 'USD' ? b : a.amount <= b.amount ? a : b;
  const other = base === a ? b : a;
  const v = other.amount / base.amount;
  return `1 ${base.currency} = ${v.toLocaleString('en-US', { maximumFractionDigits: v < 1 ? 6 : v < 100 ? 4 : 2 })} ${other.currency}`;
}
