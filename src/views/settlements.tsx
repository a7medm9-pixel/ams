'use client';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { api, errMessage, newKey } from '@/ui/api';
import { useMutation } from '@/ui/forms';
import { fmtDate, fmtDateTime, fmtNum, normalizeNumberInput, timeAgo } from '@/ui/format';
import { useApi, useDisclosure } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { ActionButton, Alert, Badge, Card, Empty, ErrorState, KV, KpiCard, Loading, Money, Ref, StatusBadge } from '@/ui/kit';
import { SETTLEMENT_STATUS, optionsOfL } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { DataTable, type Col, type FilterDef } from '@/ui/table';
import { useToast } from '@/ui/toast';

interface BalanceRow { courierId: string; courierName: string; currency: string; collected: string; settled: string; outstanding: string; collectionsCount: number; oldestOpenAt: string | null }
interface OpenCollection { id: string; order_id: string; order_ref: string; customer_name: string; amount: string; currency: string; paid_at: string; status: string; delivery_id: string | null; open_amount: string }
interface SettlementRow { id: string; ref: string; courier_id: string; courier_name: string; settled_at: string; status: string; note: string | null; void_reason: string | null; created_by_name: string | null; total_usd: string; items: number }
interface SettlementDetail {
  settlement: SettlementRow & { voided_at: string | null };
  items: { id: string; payment_id: string; amount: string; currency: string; usd_amount: string; order_ref: string; customer_name: string }[];
}

/** per-currency totals as a short label list: «120.00 USD · 500,000 SYP» */
function CurrencyTotals({ totals }: { totals: Record<string, number> }) {
  const entries = Object.entries(totals).filter(([, v]) => v !== 0);
  if (!entries.length) return <span className="faint">—</span>;
  return (
    <span className="row-nowrap" style={{ gap: '.6rem', flexWrap: 'wrap' }}>
      {entries.map(([cur, v]) => (
        <Money key={cur} v={v} cur={cur} strong />
      ))}
    </span>
  );
}

export function SettlementsTab() {
  const s = useSession();
  const canManage = s.can('settlements.manage');
  const balances = useApi<BalanceRow[]>('/courier-balances', undefined, { refreshMs: 60000 });
  const [rk, setRk] = useState(0);
  const [showSettled, setShowSettled] = useState(false);
  const settleDlg = useDisclosure<{ courierId: string; courierName: string }>();
  const detailDlg = useDisclosure<string>();
  const couriers = useApi<{ id: string; full_name: string }[]>('/couriers');
  // evaluated when the balances arrive (not during render) so the "overdue" badge is stable between renders
  const [nowMs, setNowMs] = useState(0);
  useEffect(() => setNowMs(Date.now()), [balances.data]);

  const refreshAll = () => {
    balances.reload();
    setRk((k) => k + 1);
  };

  const all = balances.data ?? [];
  const open = all.filter((b) => Number(b.outstanding) > 0);
  const rows = showSettled ? all : open;
  const outstandingByCur = useMemo(() => {
    const t: Record<string, number> = {};
    for (const b of open) t[b.currency] = (t[b.currency] ?? 0) + Number(b.outstanding);
    return t;
  }, [open]);
  const courierCount = new Set(open.map((b) => b.courierId)).size;

  const filters: FilterDef[] = [
    { type: 'select', name: 'courierId', label: 'المندوب', all: 'كل المناديب', options: (couriers.data ?? []).map((c) => ({ value: c.id, label: c.full_name })) },
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: optionsOfL(SETTLEMENT_STATUS) },
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
  ];
  const columns: Col<SettlementRow>[] = [
    { key: 'ref', header: 'المرجع', sort: 'ref', primary: true, nowrap: true, cell: (r) => <Ref>{r.ref}</Ref> },
    { key: 'date', header: 'التاريخ', sort: 'date', nowrap: true, cell: (r) => <span className="num">{fmtDateTime(r.settled_at)}</span> },
    { key: 'courier', header: 'المندوب', cell: (r) => r.courier_name },
    { key: 'items', header: 'عدد التحصيلات', align: 'end', hideOnMobile: true, cell: (r) => <span className="num">{fmtNum(r.items)}</span> },
    { key: 'total', header: 'المستلَم (≈ دولار)', align: 'end', nowrap: true, cell: (r) => <Money v={r.total_usd} cur="USD" /> },
    {
      key: 'status', header: 'الحالة',
      cell: (r) => (
        <div>
          <StatusBadge map={SETTLEMENT_STATUS} value={r.status} />
          {r.void_reason && <div className="faint" style={{ fontSize: '.78rem' }}>{r.void_reason}</div>}
        </div>
      ),
    },
    { key: 'by', header: 'استلمها', hideOnMobile: true, cell: (r) => r.created_by_name ?? '—' },
  ];

  return (
    <div className="stack">
      <Alert tone="info" icon="info">
        تسليم البضاعة وقبض المندوب للمال وتسوية المندوب مع المحاسب <strong>ثلاثة أحداث منفصلة</strong>. المبلغ الذي يقبضه المندوب يبقى بعهدته حتى تستلمه هنا، والتسوية لا تُنشئ إيراداً جديداً: هي فقط تنقل نفس التحصيل من «بعهدة المندوب» إلى «بحوزة الشركة».
      </Alert>
      {s.canAny('cashbox.use', 'cashbox.manage') && (
        <Alert tone="info" icon="wallet">
          المندوب الذي معه صندوق (مثل «صندوق الشام») لا يُسوّى هنا طلباً طلباً: ما يقبضه يدخل صندوقه، ويسلّمك منه <strong>أي مبلغ</strong> من زر «تسليم / سحب / تحويل»، ويُؤكَّد كل شيء بالتسكير اليومي.{' '}
          <Link href="/app/cashbox">افتح الصندوق</Link>
        </Alert>
      )}

      <div className="grid grid-4">
        <KpiCard
          icon="wallet"
          label="بعهدة المناديب (غير مسوّى)"
          value={balances.data ? <CurrencyTotals totals={outstandingByCur} /> : '…'}
          tone={Object.keys(outstandingByCur).length ? 'bad' : undefined}
          basis="مجموع ما قبضه المناديب ولم يسلّموه بعد (لكل عملة على حدة)"
        />
        <KpiCard icon="user" label="مناديب لديهم رصيد مفتوح" value={balances.data ? fmtNum(courierCount) : '…'} basis="مندوب بعهدته تحصيلات غير مسوّاة" />
      </div>

      <Card
        title="أرصدة المناديب"
        actions={
          <label className="row-nowrap" style={{ gap: '.4rem', fontSize: '.85rem' }}>
            <input type="checkbox" checked={showSettled} onChange={(e) => setShowSettled(e.target.checked)} /> إظهار الأرصدة المسوّاة
          </label>
        }
        pad={false}
      >
        {balances.loading && !balances.data ? (
          <Loading />
        ) : balances.error ? (
          <ErrorState error={balances.error} onRetry={balances.reload} />
        ) : rows.length === 0 ? (
          <Empty title="لا توجد أرصدة مفتوحة" hint="كل ما قبضه المناديب مسوّى." icon="check" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>المندوب</th>
                  <th>العملة</th>
                  <th className="end">المحصَّل</th>
                  <th className="end">المسوّى</th>
                  <th className="end">الرصيد بعهدته</th>
                  <th className="end">تحصيلات مفتوحة</th>
                  <th>أقدم تحصيل مفتوح</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((b) => {
                  const out = Number(b.outstanding);
                  const old = b.oldestOpenAt && nowMs ? nowMs - new Date(b.oldestOpenAt).getTime() > 3 * 86_400_000 : false;
                  return (
                    <tr key={`${b.courierId}|${b.currency}`}>
                      <td data-label="المندوب" className="primary"><strong>{b.courierName}</strong></td>
                      <td data-label="العملة">{b.currency}</td>
                      <td data-label="المحصَّل" className="end"><Money v={b.collected} cur={b.currency} /></td>
                      <td data-label="المسوّى" className="end"><Money v={b.settled} cur={b.currency} /></td>
                      <td data-label="الرصيد" className="end"><Money v={b.outstanding} cur={b.currency} strong /></td>
                      <td data-label="تحصيلات مفتوحة" className="end"><span className="num">{fmtNum(b.collectionsCount)}</span></td>
                      <td data-label="أقدم تحصيل">
                        {b.oldestOpenAt ? (
                          <span>
                            {fmtDate(b.oldestOpenAt)} <span className="faint">({timeAgo(b.oldestOpenAt)})</span> {old && <Badge tone="amber">متأخر</Badge>}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td data-label="" className="end">
                        {canManage && out > 0 && (
                          <button type="button" className="btn btn-primary btn-sm" onClick={() => settleDlg.open({ courierId: b.courierId, courierName: b.courierName })}>
                            <Icon name="wallet" size={16} /> تسوية
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <DataTable<SettlementRow>
        path="/settlements"
        columns={columns}
        rowKey={(r) => r.id}
        filters={filters}
        search={false}
        defaultSort={{ sort: 'date', dir: 'desc' }}
        refreshKey={rk}
        onRowClick={(r) => detailDlg.open(r.id)}
        prefix="stl_"
        emptyTitle="لا توجد تسويات بعد"
        emptyHint="تظهر هنا كل عمليات استلام النقد من المناديب."
      />

      {settleDlg.value && <SettleDialog courierId={settleDlg.value.courierId} courierName={settleDlg.value.courierName} onClose={settleDlg.close} onDone={refreshAll} />}
      {detailDlg.value && <SettlementDetailDialog id={detailDlg.value} canManage={canManage} onClose={detailDlg.close} onChanged={refreshAll} />}
    </div>
  );
}

// ───────────────────────────── settle with a courier ─────────────────────────────
function SettleDialog({ courierId, courierName, onClose, onDone }: { courierId: string; courierName: string; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const toast = useToast();
  const items = useApi<OpenCollection[]>(`/couriers/${courierId}/open-collections`);
  const [sel, setSel] = useState<Record<string, string>>({}); // paymentId → amount typed (absent = not selected)
  const [note, setNote] = useState('');
  const [idem] = useState(() => newKey('stl'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const auto = s.cfg['finance.auto_approve_collection_on_settlement'] === true;
  const list = useMemo(() => items.data ?? [], [items.data]);

  const problems = useMemo(() => {
    const p: Record<string, string> = {};
    for (const c of list) {
      const v = sel[c.id];
      if (v === undefined) continue;
      const n = Number(normalizeNumberInput(v));
      if (!v.trim() || Number.isNaN(n) || n <= 0) p[c.id] = 'أدخل مبلغاً أكبر من صفر';
      else if (n > Number(c.open_amount) + 1e-9) p[c.id] = `المتبقي ${fmtNum(c.open_amount, 2)} فقط`;
    }
    return p;
  }, [list, sel]);

  const totals = useMemo(() => {
    const t: Record<string, number> = {};
    for (const c of list) {
      const v = sel[c.id];
      if (v === undefined || problems[c.id]) continue;
      t[c.currency] = (t[c.currency] ?? 0) + Number(normalizeNumberInput(v));
    }
    return t;
  }, [list, sel, problems]);
  const selectedCount = Object.keys(sel).length;
  const partialCount = list.filter((c) => sel[c.id] !== undefined && !problems[c.id] && Number(normalizeNumberInput(sel[c.id])) < Number(c.open_amount) - 1e-9).length;
  const valid = selectedCount > 0 && Object.keys(problems).length === 0;

  const toggle = (c: OpenCollection, on: boolean) =>
    setSel((cur) => {
      const n = { ...cur };
      if (on) n[c.id] = String(Number(c.open_amount));
      else delete n[c.id];
      return n;
    });
  const selectAll = () => setSel(Object.fromEntries(list.map((c) => [c.id, String(Number(c.open_amount))])));

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ id: string; ref: string; totalUsd: string; approvedOrders: number }>(
        '/settlements',
        { courierId, items: list.filter((c) => sel[c.id] !== undefined).map((c) => ({ paymentId: c.id, amount: normalizeNumberInput(sel[c.id]) })), note: note.trim() || null },
        { idem },
      );
      toast.ok(r.approvedOrders > 0 ? `سُجّلت التسوية ${r.ref} واعتُمدت دفعات ${fmtNum(r.approvedOrders)} طلب` : `سُجّلت التسوية ${r.ref}`);
      onDone();
      onClose();
    } catch (e) {
      setError(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      persistent={busy}
      title={`تسوية نقدية مع ${courierName}`}
      footer={
        <>
          <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={submit}>
            {busy ? 'جارٍ التسجيل…' : 'تأكيد استلام المبلغ'}
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            إلغاء
          </button>
          <span style={{ marginInlineStart: 'auto' }} className="row-nowrap">
            <span className="faint">المستلَم:</span> <CurrencyTotals totals={totals} />
          </span>
        </>
      }
    >
      <div className="stack">
        <Alert tone="info" icon="info">
          حدّد التحصيلات التي استلمتَ مبلغها فعلياً، ويمكنك استلام جزء من تحصيل واحد.{' '}
          {auto ? 'تُعتمد دفعة الطلب تلقائياً عند اكتمال تسوية تحصيلها بالكامل.' : 'لا تُعتمد دفعة الطلب تلقائياً بعد التسوية؛ اعتمدها من «دفعات العملاء».'}
        </Alert>
        {error && <Alert tone="danger" icon="alert">{error}</Alert>}
        {items.loading && !items.data ? (
          <Loading />
        ) : items.error ? (
          <ErrorState error={items.error} onRetry={items.reload} />
        ) : list.length === 0 ? (
          <Empty title="لا توجد تحصيلات مفتوحة لهذا المندوب" icon="check" />
        ) : (
          <>
            <div className="spread">
              <button type="button" className="link-btn" onClick={selectAll}>تحديد الكل بكامل المتبقي</button>
              {selectedCount > 0 && (
                <button type="button" className="link-btn" onClick={() => setSel({})}>
                  إلغاء التحديد ({fmtNum(selectedCount)})
                </button>
              )}
            </div>
            <div className="table-wrap">
              <table className="table stackable">
                <thead>
                  <tr>
                    <th style={{ width: '2.5rem' }} />
                    <th>الطلب</th>
                    <th>تاريخ القبض</th>
                    <th className="end">المحصَّل</th>
                    <th className="end">المتبقي</th>
                    <th style={{ minWidth: '9rem' }}>المبلغ المستلَم</th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((c) => {
                    const on = sel[c.id] !== undefined;
                    const part = Number(c.open_amount) < Number(c.amount) - 1e-9;
                    return (
                      <tr key={c.id} className={on ? 'row-selected' : undefined}>
                        <td data-label="" className="nowrap">
                          <input type="checkbox" aria-label={`تحديد ${c.order_ref}`} checked={on} onChange={(e) => toggle(c, e.target.checked)} />
                        </td>
                        <td data-label="الطلب" className="primary">
                          <Link href={`/app/orders/${c.order_id}`}><Ref>{c.order_ref}</Ref></Link>
                          <div className="faint" style={{ fontSize: '.78rem' }}>{c.customer_name}</div>
                        </td>
                        <td data-label="تاريخ القبض" className="nowrap"><span className="num">{fmtDate(c.paid_at)}</span></td>
                        <td data-label="المحصَّل" className="end"><Money v={c.amount} cur={c.currency} /></td>
                        <td data-label="المتبقي" className="end">
                          <Money v={c.open_amount} cur={c.currency} strong />
                          {part && <div className="faint" style={{ fontSize: '.72rem' }}>سُوّي جزء منه سابقاً</div>}
                        </td>
                        <td data-label="المستلَم">
                          {on ? (
                            <div>
                              <div className="input-group">
                                <input
                                  className={`input ltr ${problems[c.id] ? 'invalid' : ''}`}
                                  inputMode="decimal"
                                  aria-label={`المبلغ المستلَم من ${c.order_ref}`}
                                  value={sel[c.id]}
                                  onChange={(e) => setSel((cur) => ({ ...cur, [c.id]: e.target.value }))}
                                  onFocus={(e) => e.currentTarget.select()}
                                />
                                <span className="faint" style={{ alignSelf: 'center' }}>{c.currency}</span>
                              </div>
                              {problems[c.id] && <span className="err">{problems[c.id]}</span>}
                            </div>
                          ) : (
                            <span className="faint">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {partialCount > 0 && (
              <Alert tone="warn" icon="alert">
                {fmtNum(partialCount)} تحصيل بتسوية جزئية: يبقى الباقي بعهدة المندوب، ولا يُحتسب التحصيل على الطلب قبل اكتمال تسويته.
              </Alert>
            )}
            <div className="field">
              <label htmlFor="stl-note">ملاحظة (اختياري)</label>
              <textarea id="stl-note" className="textarea" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="مثال: استلمتُ المبلغ نقداً في المكتب" />
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

// ───────────────────────────── settlement details ─────────────────────────────
function SettlementDetailDialog({ id, canManage, onClose, onChanged }: { id: string; canManage: boolean; onClose: () => void; onChanged: () => void }) {
  const d = useApi<SettlementDetail>(`/settlements/${id}`);
  const m = useMutation();
  const toast = useToast();
  const { askReason } = useConfirm();
  const st = d.data?.settlement;
  const totalsByCur = useMemo(() => {
    const t: Record<string, number> = {};
    for (const i of d.data?.items ?? []) t[i.currency] = (t[i.currency] ?? 0) + Number(i.amount);
    return t;
  }, [d.data]);

  return (
    <Modal
      open
      onClose={onClose}
      size="wide"
      title={st ? `تسوية ${st.ref}` : 'تفاصيل التسوية'}
      footer={
        <>
          {canManage && st?.status === 'posted' && (
            <ActionButton
              className="btn btn-danger"
              onClick={async () => {
                const reason = await askReason({
                  title: 'إبطال التسوية',
                  message: 'تعود التحصيلات إلى عهدة المندوب (غير مسوّاة). وإن كانت هذه التسوية هي التي اعتمدت دفعة طلب فتعود الدفعة إلى «بانتظار الاعتماد» ويُحدَّث رصيد الطلب. يبقى كل شيء مسجَّلاً في سجل العمليات.',
                  confirmLabel: 'إبطال التسوية',
                  danger: true,
                  label: 'سبب الإبطال',
                });
                if (reason !== null) await m.run(() => api.post<{ reopenedCollections: number }>(`/settlements/${id}/void`, { reason }), { after: (r) => { toast.ok(r.reopenedCollections > 0 ? `أُبطلت التسوية وأُعيد فتح ${fmtNum(r.reopenedCollections)} تحصيل بعهدة المندوب` : 'أُبطلت التسوية'); d.reload(); onChanged(); } });
              }}
            >
              إبطال التسوية
            </ActionButton>
          )}
          <button type="button" className="btn" onClick={onClose}>
            إغلاق
          </button>
        </>
      }
    >
      {d.loading && !d.data ? (
        <Loading />
      ) : d.error ? (
        <ErrorState error={d.error} onRetry={d.reload} />
      ) : st ? (
        <div className="stack">
          <KV
            cols={2}
            rows={[
              ['المندوب', st.courier_name],
              ['التاريخ', fmtDateTime(st.settled_at)],
              ['الحالة', <StatusBadge key="s" map={SETTLEMENT_STATUS} value={st.status} />],
              ['المستلَم', <CurrencyTotals key="t" totals={totalsByCur} />],
              ['ملاحظة', st.note ?? '—'],
              ...(st.status === 'void' ? ([['سبب الإبطال', st.void_reason ?? '—']] as [string, string][]) : []),
            ]}
          />
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr>
                  <th>الطلب</th>
                  <th>العميل</th>
                  <th className="end">المبلغ المستلَم</th>
                  <th className="end">≈ دولار</th>
                </tr>
              </thead>
              <tbody>
                {d.data!.items.map((i) => (
                  <tr key={i.id}>
                    <td data-label="الطلب" className="primary"><Ref>{i.order_ref}</Ref></td>
                    <td data-label="العميل">{i.customer_name}</td>
                    <td data-label="المبلغ" className="end"><Money v={i.amount} cur={i.currency} /></td>
                    <td data-label="≈ دولار" className="end"><Money v={i.usd_amount} cur="USD" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
