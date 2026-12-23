import { parsePolicy } from '@/lib/policy';

/** The policy text laid out for reading. Text only: nothing in it is ever treated as HTML. */
export function PolicyText({ text }: { text: string }) {
  return (
    <div className="policy-text">
      {parsePolicy(text).map((b, i) => {
        if (b.type === 'ul') return <ul key={i}>{b.items.map((t, n) => <li key={n}>{t}</li>)}</ul>;
        if (b.type === 'ol') return <ol key={i}>{b.items.map((t, n) => <li key={n}>{t}</li>)}</ol>;
        if (b.type === 'h') return <h3 key={i}>{b.text}</h3>;
        if (b.type === 'sub') return <p key={i} className="policy-sub">{b.text}</p>;
        return <p key={i}>{b.text}</p>;
      })}
    </div>
  );
}
