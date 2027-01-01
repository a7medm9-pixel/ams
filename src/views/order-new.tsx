'use client';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { purchaseTooLow } from '@/lib/commission-basis';
import { productLink } from '@/lib/product-link';
import { ApiError, api, errMessage, fieldErrors, newKey } from '@/ui/api';
import { AttachmentField, type UploadedFile } from '@/ui/attachments';
import { CustomerPicker, type CustomerLite } from '@/ui/customer-picker';
import { Checkbox, Field, MoneyInput, NumberInput, Select, TextInput, Textarea } from '@/ui/forms';
import { fmtMoney, fmtQty, normalizeNumberInput } from '@/ui/format';
import { useApi } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Card, PageHead, Spinner, cx } from '@/ui/kit';
import { PAYMENT_METHOD, SERVICE_TYPE, SHIPPING_METHOD_LONG, SHIP_FROM, SOURCE, flag, label, optionsOf } from '@/ui/labels';
import { useSession } from '@/ui/session';
import { useToast } from '@/ui/toast';
import { Money } from '@/ui/kit';
import { usePaymentBoxes } from './payment-box';

interface Row { key: number; name: string; url: string; qty: string; price: string; site: string; siteCur: string }
const blank = (key: number, siteCur = 'USD'): Row => ({ key, name: '', url: '', qty: '1', price: '', site: '', siteCur });
/** the currency the supplier's website usually shows for a purchase country */
const SITE_CUR: Record<string, string> = { AE: 'AED', CN: 'CNY', TR: 'TRY', SA: 'SAR', US: 'USD' };

export function OrderNewView() {
  const s = useSession();
  const router = useRouter();
  const toast = useToast();
  const params = useSearchParams();
  const [customer, setCustomer] = useState<CustomerLite | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [nc, setNc] = useState({ fullName: '', phone: '' });
  const [f, setF] = useState({
    serviceType: 'retail', source: s.list('orders.sources', ['whatsapp'])[0] ?? 'whatsapp', purchaseCountry: '', // no default: the employee must choose the warehouse, his commission depends on it
    shippingMethod: 'fast', currency: 'USD', governorate: '', address: '', depositRequired: '', internalNotes: '', customerNotes: '',
  });
  const currencies = s.list('finance.currencies', ['USD']);
  const siteCurOf = (country: string) => (currencies.includes(SITE_CUR[country] ?? '') ? SITE_CUR[country] : 'USD');
  const [rows, setRows] = useState<Row[]>(() => [blank(1, siteCurOf(f.purchaseCountry)), blank(2, siteCurOf(f.purchaseCountry))]);
  const needSite = f.serviceType !== 'shipping_only';
  // the deposit the customer already paid, with its receipt: saved together with the order
  const canPay = s.can('payments.record');
  const boxes = usePaymentBoxes();
  const methods = s.list('finance.payment_methods', ['cash']);
  const [paid, setPaid] = useState(false);
  const [pay, setPay] = useState({ amount: '', currency: '', method: methods[0] ?? 'cash', box: '', reference: '', receipt: null as UploadedFile | null });
  const payCur = pay.currency || f.currency; // follows the currency of the order until another one is chosen
  const payBox = pay.box || boxes.initial;
  const [pending, setPending] = useState<null | 'draft' | 'submit'>(null);
  const [error, setError] = useState<string | null>(null);
  const [fe, setFe] = useState<Record<string, string>>({});
  const [idem] = useState(() => newKey('order'));
  const [dup, setDup] = useState<{ id: string } | null>(null);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const cur = f.currency;
  const total = useMemo(() => rows.reduce((a, r) => a + (Number(normalizeNumberInput(r.price)) || 0) * (parseInt(r.qty) || 0), 0), [rows]);
  const filled = rows.filter((r) => r.name.trim());
  const suggested = Math.round(total * 0.3333 * 100) / 100;
  // The commission comes from the PROFIT (sale − the purchase price written here), never from the sale: the sum is shown while the order is
  // being entered, in dollars, so a price in another currency is converted at the rate the order will be saved with.
  const fx = useApi<Record<string, string>>('/fx-rates/current');
  const rateNow = useApi<{ rate: number | null; deductCnCosts: boolean }>(s.can('commissions.view_own') ? '/commission-rate/now' : null);
  const perUsd = (c: string) => (c === 'USD' ? 1 : Number(fx.data?.[c]) || null);
  const usdOf = (v: string, c: string) => {
    const per = perUsd(c);
    return v === '' || per === null ? null : (Number(normalizeNumberInput(v)) || 0) / per;
  };
  const lineUsd = filled.map((r) => ({ name: r.name.trim(), qty: parseInt(r.qty) || 0, sell: usdOf(r.price, cur), buy: usdOf(r.site, r.siteCur) }));
  const known = lineUsd.length > 0 && lineUsd.every((l) => l.sell !== null && l.buy !== null);
  const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
  const sellUsd = known ? r2(lineUsd.reduce((a, l) => a + l.sell! * l.qty, 0)) : 0;
  const buyUsd = known ? r2(lineUsd.reduce((a, l) => a + r2(l.buy! * l.qty), 0)) : 0;
  const profit = known ? r2(sellUsd - buyUsd) : null;
  const tooLow = lineUsd.filter((l) => l.buy !== null && l.buy > 0 && l.sell !== null && purchaseTooLow(l.sell, l.buy));
  const noRate = [...new Set(filled.flatMap((r) => [cur, ...(r.site !== '' ? [r.siteCur] : [])]))].filter((c) => fx.data && perUsd(c) === null);
  const cnCosts = f.purchaseCountry === 'CN' && rateNow.data?.deductCnCosts !== false;

  async function save(mode: 'draft' | 'submit') {
    setError(null);
    setFe({});
    const miss: Record<string, string> = {};
    if (!isNew && !customer) miss.customer = 'اختر العميل أو أضف عميلاً جديداً';
    if (isNew && !nc.fullName.trim()) miss.fullName = 'اسم العميل مطلوب';
    if (isNew && !nc.phone.trim()) miss.phone = 'رقم الهاتف مطلوب';
    if (!f.purchaseCountry) miss.shipFrom = 'اختر المستودع الذي ستُشحن منه البضاعة';
    if (!filled.length) miss.items = 'أضف بنداً واحداً على الأقل';
    filled.forEach((r, i) => {
      if (!(parseInt(r.qty) > 0)) miss[`qty${i}`] = 'الكمية غير صالحة';
      if (r.price === '' || !(Number(normalizeNumberInput(r.price)) >= 0)) miss[`price${i}`] = 'السعر مطلوب';
      if (needSite && !(Number(normalizeNumberInput(r.site)) > 0)) miss[`site${i}`] = 'سعر الشراء مطلوب';
    });
    if (paid) {
      if (!(Number(normalizeNumberInput(pay.amount)) > 0)) miss.payAmount = 'اكتب المبلغ المدفوع';
      if (boxes.options.length && !payBox) miss.payBox = 'اختر أين وصل المبلغ';
    }
    if (Object.keys(miss).length) {
      setFe(miss);
      setError('راجع الحقول المظلّلة');
      return;
    }
    if (paid && mode === 'draft') return setError('العربون يُسجَّل مع إرسال الطلب. أرسل الطلب، أو أزل إشارة «الزبون دفع عربوناً» لحفظه كمسودة.');
    if (paid && !boxes.loaded) return setError('تعذّر تحميل الصناديق. تحقق من الاتصال وأعد المحاولة.');
    setPending(mode);
    try {
      const body: Record<string, unknown> = {
        ...(isNew ? { newCustomer: { fullName: nc.fullName.trim(), phone: nc.phone.trim() } } : { customerId: customer!.id }),
        serviceType: f.serviceType, source: f.source, purchaseCountry: f.purchaseCountry, shippingMethod: f.shippingMethod, currency: f.currency,
        governorate: f.governorate || undefined, address: f.address || undefined, depositRequired: f.depositRequired ? normalizeNumberInput(f.depositRequired) : undefined,
        internalNotes: f.internalNotes || undefined, customerNotes: f.customerNotes || undefined,
        items: filled.map((r) => ({
          name: r.name.trim(), url: productLink(r.url) || undefined, qty: parseInt(r.qty), sellUnitPrice: normalizeNumberInput(r.price),
          ...(r.site !== '' ? { sitePrice: normalizeNumberInput(r.site), siteCurrency: r.siteCur } : {}),
        })),
        submit: mode === 'submit',
        ...(paid ? { deposit: { amount: normalizeNumberInput(pay.amount), currency: payCur, method: pay.method, reference: pay.reference.trim() || undefined, receiptAttachmentId: pay.receipt?.id, cashBoxId: boxes.find(payBox)?.id } } : {}),
      };
      const r = await api.post<{ id: string; ref: string; payment: { status: string } | null }>('/orders', body, { idem });
      const holder = boxes.find(payBox)?.holderName;
      toast.ok(
        mode === 'draft' ? `حُفظت المسودة ${r.ref}`
          : !r.payment ? `تم إرسال الطلب ${r.ref}`
            : r.payment.status === 'approved' ? `تم إرسال الطلب ${r.ref} وسُجّل العربون`
              : `تم إرسال الطلب ${r.ref} وسُجّل العربون، وبانتظار ${holder ? `تأكيد ${holder}` : 'اعتماد الإدارة'}`,
      );
      router.push(`/app/orders/${r.id}`);
    } catch (e) {
      setError(errMessage(e));
      if (e instanceof ApiError) {
        setFe(fieldErrors(e));
        // a phone that already belongs to a customer: offer to use that customer instead of leaving the user stuck
        if (e.code === 'DUPLICATE_PHONE' && typeof e.details?.existingId === 'string') setDup({ id: e.details.existingId });
      }
      setPending(null);
    }
  }

  async function pickExisting(id: string) {
    try {
      const r = await api.get<{ customer: { id: string; full_name: string; phone: string | null } }>(`/customers/${id}`);
      setCustomer({ id: r.customer.id, full_name: r.customer.full_name, phone: r.customer.phone });
      setIsNew(false);
      setDup(null);
      setError(null);
      setFe({});
    } catch (e) {
      setError(errMessage(e));
    }
  }

  // /app/orders/new?customerId=… (from the customer's page) pre-selects the customer
  const preselect = params.get('customerId');
  useEffect(() => {
    if (!preselect) return;
    let live = true;
    api
      .get<{ customer: { id: string; full_name: string; phone: string | null } }>(`/customers/${preselect}`)
      .then((r) => live && setCustomer({ id: r.customer.id, full_name: r.customer.full_name, phone: r.customer.phone }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [preselect]);

  return (
    <>
      <PageHead title="طلب جديد" crumbs={[{ href: '/app/orders', label: 'الطلبات' }, { label: 'طلب جديد' }]} />
      {error && (
        <Alert tone="danger">
          <span>{error}</span>
          {dup && (
            <button type="button" className="btn btn-sm" style={{ marginInlineStart: '.75rem' }} onClick={() => pickExisting(dup.id)}>
              استخدام هذا العميل
            </button>
          )}
        </Alert>
      )}
      <div className="grid-2-1" style={{ alignItems: 'start' }}>
        <div className="stack">
          <Card title="العميل">
            <div className="stack">
              <div className="row-nowrap">
                <Checkbox checked={isNew} onChange={(v) => { setIsNew(v); setFe({}); }} label="عميل جديد" />
              </div>
              {!isNew ? (
                <Field label="العميل" required error={fe.customer}>
                  <CustomerPicker value={customer} onChange={setCustomer} invalid={!!fe.customer} />
                </Field>
              ) : (
                <div className="form-grid">
                  <Field label="الاسم الكامل" required error={fe.fullName}>
                    <TextInput value={nc.fullName} onChange={(v) => setNc({ ...nc, fullName: v })} invalid={!!fe.fullName} />
                  </Field>
                  <Field label="رقم الهاتف" required error={fe.phone} hint="يُحفظ بصيغة دولية موحّدة ويُمنع تكراره">
                    <TextInput type="tel" ltr value={nc.phone} onChange={(v) => setNc({ ...nc, phone: v })} invalid={!!fe.phone} placeholder="09xx xxx xxx" />
                  </Field>
                </div>
              )}
            </div>
          </Card>

          <Card title={<>من أي مستودع ستُشحن البضاعة؟ <span className="req" aria-hidden>*</span></>}>
            <div className="big-actions" role="radiogroup" aria-label="مستودع الشحن">
              {Object.entries(SHIP_FROM).map(([c, name]) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={f.purchaseCountry === c}
                  className={cx('btn btn-lg', f.purchaseCountry === c && 'btn-primary')}
                  onClick={() => {
                    set({ purchaseCountry: c });
                    setFe(({ shipFrom: _, ...x }) => x);
                    setRows((x) => x.map((y) => (y.site === '' ? { ...y, siteCur: siteCurOf(c) } : y)));
                  }}
                >
                  {flag(c)} {name}
                </button>
              ))}
            </div>
            {fe.shipFrom && <p className="err small" role="alert" style={{ margin: '.5rem 0 0', color: 'var(--red-ink)' }}>{fe.shipFrom}</p>}
            {f.purchaseCountry && (
              <p className="small muted" style={{ margin: '.6rem 0 0' }}>
                {cnCosts ? 'العمولة من الربح: سعر البيع − سعر الشراء − الشحن والجمارك والتوصيل.' : 'العمولة من الربح: سعر البيع − سعر الشراء.'}
              </p>
            )}
          </Card>

          <Card title="بنود الطلب" actions={<button type="button" className="btn btn-sm" onClick={() => setRows((r) => [...r, blank(Math.max(0, ...r.map((x) => x.key)) + 1, siteCurOf(f.purchaseCountry))])}><Icon name="plus" size={14} /> بند</button>}>
            {fe.items && <Alert tone="danger">{fe.items}</Alert>}
            <div className="stack">
              {rows.map((r, i) => {
                const idx = filled.indexOf(r);
                return (
                  <div key={r.key} className="item-row order-new">
                    <Field label={i === 0 ? 'المنتج' : undefined} className="grow">
                      <TextInput value={r.name} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, name: v } : y)))} placeholder="اسم المنتج مع اللون والمقاس" aria-label={`اسم المنتج ${i + 1}`} />
                    </Field>
                    <Field label={i === 0 ? 'الكمية' : undefined} error={idx >= 0 ? fe[`qty${idx}`] : undefined}>
                      <NumberInput value={r.qty} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, qty: v } : y)))} aria-label={`الكمية ${i + 1}`} style={{ width: 84 }} inputMode="numeric" />
                    </Field>
                    <Field label={i === 0 ? `سعر البيع (${cur})` : undefined} required error={idx >= 0 ? fe[`price${idx}`] : undefined}>
                      <NumberInput value={r.price} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, price: v } : y)))} aria-label={`سعر البيع ${i + 1}`} style={{ width: 120 }} />
                    </Field>
                    <Field label={i === 0 ? 'سعر الشراء من الموقع' : undefined} required={needSite} error={idx >= 0 ? fe[`site${idx}`] : undefined}>
                      <div className="input-group">
                        <NumberInput value={r.site} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, site: v } : y)))} aria-label={`سعر الموقع ${i + 1}`} placeholder={needSite ? '0.00' : 'اختياري'} />
                        <Select value={r.siteCur} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, siteCur: v } : y)))} options={currencies.map((c) => ({ value: c, label: c }))} aria-label={`عملة سعر الموقع ${i + 1}`} style={{ width: 80 }} />
                      </div>
                    </Field>
                    <Field className="grow">
                      <TextInput ltr value={r.url} onChange={(v) => setRows((x) => x.map((y) => (y.key === r.key ? { ...y, url: v } : y)))} placeholder="رابط المنتج (اختياري)" aria-label={`رابط ${i + 1}`} />
                    </Field>
                    <button type="button" className="btn btn-ghost btn-icon" aria-label="حذف البند" disabled={rows.length === 1} onClick={() => setRows((x) => x.filter((y) => y.key !== r.key))}>
                      <Icon name="trash" size={16} />
                    </button>
                  </div>
                );
              })}
            </div>
            <div className="spread" style={{ marginTop: '1rem', paddingTop: '.8rem', borderTop: '1px solid var(--line)' }}>
              <span className="muted">إجمالي الطلب</span>
              <strong style={{ fontSize: '1.2rem' }}><Money v={total} cur={cur} /></strong>
            </div>
            {needSite && (
              <div className="stack-sm" style={{ marginTop: '.4rem' }}>
                {profit === null ? (
                  <div className="spread">
                    <span className="muted small">الربح والعمولة</span>
                    <span className="faint small">{noRate.length ? `لا يوجد سعر صرف لـ ${noRate.join('، ')}` : 'يظهران بعد إدخال سعر البيع وسعر الشراء'}</span>
                  </div>
                ) : (
                  <>
                    <div className="spread">
                      <span className="muted small">سعر الشراء</span>
                      <Money v={buyUsd} cur="USD" />
                    </div>
                    <div className="spread">
                      <span className="muted small">الربح (سعر البيع − سعر الشراء)</span>
                      <Money v={profit} cur="USD" strong />
                    </div>
                    {rateNow.data?.rate != null && (
                      <div className="spread">
                        <span className="muted small">
                          العمولة: <span className="ltr">{fmtQty(rateNow.data.rate * 100, 2)}%</span> من الربح{cnCosts ? ' (قبل خصم الشحن والجمارك والتوصيل)' : ''}
                        </span>
                        <Money v={r2(profit * rateNow.data.rate)} cur="USD" strong />
                      </div>
                    )}
                  </>
                )}
                {tooLow.length > 0 && (
                  <Alert tone="warn" icon="alert">
                    سعر الشراء قليل جداً مقارنة بسعر البيع{tooLow.length === 1 ? ` في «${tooLow[0].name}»` : ` في ${tooLow.length} بنود`}. تأكد من الرقم ومن العملة (درهم أو دولار)، لأن العمولة تُحسب من الربح.
                  </Alert>
                )}
              </div>
            )}
          </Card>

          <Card title="التسليم والملاحظات">
            <div className="form-grid">
              <Field label="المحافظة">
                <Select value={f.governorate} onChange={(v) => set({ governorate: v })} options={s.list('orders.governorates').map((g) => ({ value: g, label: g }))} placeholder="— اختر —" />
              </Field>
              <Field label="العنوان">
                <TextInput value={f.address} onChange={(v) => set({ address: v })} placeholder="الحي / الشارع / أقرب معلم" />
              </Field>
              <Field label="ملاحظات للعميل (تظهر له)" className="span-2">
                <Textarea value={f.customerNotes} onChange={(v) => set({ customerNotes: v })} rows={2} />
              </Field>
              <Field label="ملاحظات داخلية (لا يراها العميل)" className="span-2">
                <Textarea value={f.internalNotes} onChange={(v) => set({ internalNotes: v })} rows={2} />
              </Field>
            </div>
          </Card>
        </div>

        <div className="stack sticky-col" style={{ position: 'sticky', top: 'calc(var(--topbar-h, 60px) + 1rem)' }}>
          <Card title="تفاصيل الطلب">
            <div className="stack">
              <Field label="نوع الخدمة"><Select value={f.serviceType} onChange={(v) => set({ serviceType: v })} options={optionsOf(SERVICE_TYPE)} /></Field>
              <Field label="مصدر الطلب"><Select value={f.source} onChange={(v) => set({ source: v })} options={s.list('orders.sources').map((x) => ({ value: x, label: label(SOURCE, x) }))} /></Field>
              <Field label="طريقة الشحن"><Select value={f.shippingMethod} onChange={(v) => set({ shippingMethod: v })} options={optionsOf(SHIPPING_METHOD_LONG)} /></Field>
              <Field label="عملة الطلب" hint={cur !== 'USD' ? 'يُثبَّت سعر الصرف الحالي عند إرسال الطلب' : undefined}>
                <Select value={f.currency} onChange={(v) => set({ currency: v })} options={s.list('finance.currencies', ['USD']).map((c) => ({ value: c, label: c }))} />
              </Field>
              <Field label={`العربون المطلوب (${cur})`} hint={paid && !f.depositRequired ? 'إن تركته فارغاً يُحسب العربون المدفوع' : total > 0 ? <>اقتراح غير ملزم (الثلث): <button type="button" className="link-btn" onClick={() => set({ depositRequired: String(suggested) })}>{fmtMoney(suggested, cur)}</button></> : undefined}>
                <NumberInput value={f.depositRequired} onChange={(v) => set({ depositRequired: v })} placeholder="0.00" />
              </Field>
            </div>
          </Card>
          {canPay && (
            <Card title="العربون المدفوع">
              <div className="stack">
                <Checkbox checked={paid} onChange={(v) => { setPaid(v); setFe({}); setError(null); }} label="الزبون دفع عربوناً" />
                {paid && (
                  <>
                    <Field label="المبلغ" required error={fe.payAmount} htmlFor="pay-amount">
                      <MoneyInput id="pay-amount" amount={pay.amount} currency={payCur} currencies={currencies} invalid={!!fe.payAmount} onAmount={(v) => setPay((x) => ({ ...x, amount: v }))} onCurrency={(v) => setPay((x) => ({ ...x, currency: v }))} />
                    </Field>
                    <Field label="طريقة الدفع" required><Select value={pay.method} onChange={(v) => setPay((x) => ({ ...x, method: v }))} options={methods.map((x) => ({ value: x, label: label(PAYMENT_METHOD, x) }))} /></Field>
                    {boxes.options.length > 0 && (
                      <Field label="أين وصل المبلغ؟" required error={fe.payBox}>
                        <Select value={payBox} onChange={(v) => setPay((x) => ({ ...x, box: v }))} options={boxes.options} placeholder="— اختر —" invalid={!!fe.payBox} />
                      </Field>
                    )}
                    <Field label="رقم الحوالة / المرجع (اختياري)"><TextInput ltr value={pay.reference} onChange={(v) => setPay((x) => ({ ...x, reference: v }))} /></Field>
                    <AttachmentField label="إيصال الدفعة أو صورة الحوالة" kind="receipt" camera value={pay.receipt} onChange={(receipt) => setPay((x) => ({ ...x, receipt }))} />
                    {boxes.note(payBox) && <p className="small muted" style={{ margin: 0 }}>{boxes.note(payBox)}</p>}
                  </>
                )}
              </div>
            </Card>
          )}
          <div className="stack-sm">
            <button type="button" className="btn btn-primary btn-lg" disabled={!!pending} onClick={() => save('submit')}>
              {pending === 'submit' ? <Spinner size={16} /> : <Icon name="send" size={16} />} إرسال الطلب
            </button>
            <button type="button" className="btn" disabled={!!pending} onClick={() => save('draft')}>
              {pending === 'draft' && <Spinner size={16} />} حفظ كمسودة
            </button>
            <p className="small muted" style={{ margin: 0 }}>الإرسال يثبّت رقم الطلب وسعر الصرف. المسودة يمكن تعديلها لاحقاً دون رقم نهائي.</p>
          </div>
        </div>
      </div>
    </>
  );
}
