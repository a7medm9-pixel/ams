'use client';
import Link from 'next/link';
import { useState } from 'react';
import { api, errMessage } from '@/ui/api';
import { Checkbox, Field, NumberInput, Select } from '@/ui/forms';
import { fmtDate, fmtQty, normalizeNumberInput } from '@/ui/format';
import { useApi } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Card, ErrorState, KV, Loading } from '@/ui/kit';
import { useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';

interface RateView { rate: number | null; tiers: { above: number; rate: number }[]; deductCnCosts: boolean; effectiveFrom: string }
interface RateInfo { month: string; current: (RateView & { approved: boolean }) | null; scheduled: RateView | null; currentMonthFrozen: boolean }

const pct = (r: number) => `${fmtQty(Math.round(r * 1e4) / 100, 2)}%`;
const rateText = (v: RateView) => (v.rate !== null ? pct(v.rate) : v.tiers.map((t) => pct(t.rate)).join(' / '));

/** Settings → sales commission: one rate for every profit level, and what is deducted for the China warehouse. */
export function CommissionRateTab() {
  const { data, error, loading, reload } = useApi<RateInfo>('/commission-rate');
  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorState error={error} onRetry={reload} />;
  if (!data) return null;
  // the form starts from the saved values and starts again after every save
  return <RateForm key={JSON.stringify([data.current, data.scheduled])} data={data} onSaved={reload} />;
}

function RateForm({ data, onSaved }: { data: RateInfo; onSaved: () => void }) {
  const s = useSession();
  const toast = useToast();
  const { confirm } = useConfirm();
  const cur = data.current;
  const [rate, setRate] = useState(cur?.rate != null ? String(Math.round(cur.rate * 1e4) / 100) : '20');
  const [deduct, setDeduct] = useState(cur?.deductCnCosts ?? true);
  const [from, setFrom] = useState<string>(data.currentMonthFrozen ? 'next_month' : 'this_month');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canEdit = s.can('commissions.manage') && s.can('commissions.approve');
  const n = Number(normalizeNumberInput(rate));
  const valid = rate.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 100;
  const example = valid ? (base: number) => `${fmtQty(Math.round(base * n) / 100, 2)}$` : () => '—';

  const save = async () => {
    setErr(null);
    if (!valid) return setErr('اكتب نسبة بين 0 و100');
    const ok = await confirm({
      title: `نسبة العمولة ${fmtQty(n, 2)}% من الربح`,
      message: from === 'this_month' ? 'تُطبَّق على كل الطلبات المسلَّمة من أول هذا الشهر. الكشوف المعتمدة سابقاً لا تتغيّر.' : 'تُطبَّق على الطلبات المسلَّمة من أول الشهر القادم. هذا الشهر يبقى على نسبته الحالية.',
      confirmLabel: 'حفظ النسبة',
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.post('/commission-rate', { rate: Math.round(n * 1e4) / 1e6, deductCnCosts: deduct, from });
      toast.ok('حُفظت نسبة العمولة');
      onSaved();
    } catch (e) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      <Card title="نسبة عمولة المبيعات من الربح">
        <div className="stack">
          {err && <Alert tone="danger" icon="alert">{err}</Alert>}
          {cur && !cur.approved && <Alert tone="warn" icon="alert">النسبة الحالية ({rateText(cur)}) مسودة غير معتمدة، والعمولات كلها تقديرية. حفظ النسبة من هنا يعتمدها.</Alert>}
          <KV
            rows={[
              ['النسبة الحالية', cur ? <strong key="r" className="ltr">{rateText(cur)}</strong> : 'غير محددة'],
              ...(cur ? ([['سارية من', fmtDate(cur.effectiveFrom)]] as [string, string][]) : []),
              ...(data.scheduled ? ([['نسبة قادمة', `${rateText(data.scheduled)} من ${fmtDate(data.scheduled.effectiveFrom)}`]] as [string, string][]) : []),
            ]}
          />
          {canEdit && (
            <>
              <div className="form-grid">
                <Field label="النسبة % من الربح (لكل الشرائح ولكل المواقع)" hint="من الربح: سعر البيع − سعر الشراء الذي يكتبه المندوب، وليست من سعر البيع" required htmlFor="com-rate">
                  <NumberInput id="com-rate" value={rate} onChange={setRate} invalid={!valid} />
                </Field>
                <Field label="تُطبَّق" htmlFor="com-from" hint={data.currentMonthFrozen ? 'كشف هذا الشهر معتمد، لذلك تبدأ النسبة من الشهر القادم' : undefined}>
                  <Select
                    id="com-from"
                    value={from}
                    onChange={setFrom}
                    options={[...(data.currentMonthFrozen ? [] : [{ value: 'this_month', label: 'من أول هذا الشهر' }]), { value: 'next_month', label: 'من أول الشهر القادم' }]}
                  />
                </Field>
              </div>
              <Checkbox checked={deduct} onChange={setDeduct} label="طلبات مستودع الصين: خصم الشحن والجمارك والتوصيل قبل حساب العمولة" />
              <div>
                <button type="button" className="btn btn-primary" onClick={save} disabled={busy || !valid}>
                  <Icon name="ok" size={16} /> {busy ? 'جارٍ الحفظ…' : 'حفظ النسبة'}
                </button>
              </div>
            </>
          )}
        </div>
      </Card>

      <Card title="كيف تُحسب العمولة؟">
        <KV
          rows={[
            ['مستودع الإمارات', <span key="a">النسبة × (سعر البيع − سعر الشراء). مثال: بيع 100$ وشراء 60$، الربح 40$ ⇐ العمولة <b className="ltr">{example(40)}</b></span>],
            [
              'مستودع الصين',
              deduct ? (
                <span key="c">النسبة × (سعر البيع − سعر الشراء − الشحن والجمارك والتوصيل). مثال: بيع 100$ وشراء 60$ ومصاريف 15$، الربح 25$ ⇐ العمولة <b className="ltr">{example(25)}</b></span>
              ) : (
                'مثل الإمارات: بلا خصم مصاريف'
              ),
            ],
          ]}
        />
        <p className="small muted" style={{ marginBottom: 0 }}>
          سعر الشراء هنا هو الذي يكتبه المندوب في الطلب. المصاريف التي تُخصم هي المسجّلة على الطلب نفسه أو على شحنة تحمل هذا الطلب وحده، وتُحدَّد أنواعها من تبويب «فئات المصاريف».{' '}
          <Link href="/app/finance/commissions">كشوف العمولات</Link>
        </p>
      </Card>
    </div>
  );
}
