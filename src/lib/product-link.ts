/**
 * The product link as it is pasted on a phone. "Share" in a shop's app copies a sentence with the link inside it, and people also type
 * an address without https:// — both give the link alone. Anything else is returned as written, so the server can say what is wrong.
 */
export function productLink(text: string | null | undefined): string {
  const t = (text ?? '').trim();
  const inside = /https?:\/\/[^\s<>"'«»،]+/i.exec(t)?.[0];
  if (inside) return inside.replace(/[.,;:!؟)\]]+$/, '');
  return /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i.test(t) ? `https://${t}` : t;
}
