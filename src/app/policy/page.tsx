import type { Metadata } from 'next';
import { getDb } from '@/server/db';
import { currentPolicy } from '@/server/orders/consent';
import { getPublicConfig } from '@/server/portal/config';
import { PolicyText } from '@/ui/policy-text';
import { LightShell } from '../_portal/shell';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'سياسة الطلب والاسترجاع' };

/** The current order-and-return policy, readable by anyone at any time. */
export default async function PolicyPage() {
  const db = await getDb();
  const [cfg, policy] = [await getPublicConfig(db), await currentPolicy(db)];
  return (
    <LightShell cfg={cfg}>
      <section className="card" style={{ padding: '1rem 1.2rem' }}>
        <h1 style={{ fontSize: '1.25rem', margin: '0 0 .6rem' }}>سياسة الطلب والاسترجاع</h1>
        <PolicyText text={policy.text} />
      </section>
    </LightShell>
  );
}
