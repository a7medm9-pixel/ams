'use client';
import Link from 'next/link';
import { useState } from 'react';
import { pairRate } from '@/lib/exchange';
import { api, ApiError, newKey } from '@/ui/api';
import { AttachmentField, type UploadedFile } from '@/ui/attachments';
import { Checkbox, FormModal, Field, NumberInput, Textarea, useMutation } from '@/ui/forms';
import { fmtDateTime, fmtMoney, fmtNum, normalizeNumberInput, timeAgo } from '@/ui/format';
import { useApi, useDisclosure, useUrlParams } from '@/ui/hooks';
import { Icon } from '@/ui/icons';
import { Alert, Badge, Card, Empty, ErrorState, KpiCard, Loading, Money, PageHead, Ref } from '@/ui/kit';
import { CURRENCY } from '@/ui/labels';
import { Modal, useConfirm } from '@/ui/modal';
import { useSession } from '@/ui/session';
import { BoxPaymentsBanner } from './box-payments';
import { CashSendsBanner, CashSendsHistory, SendCashDialog } from './cash-sends';

interface Balance { currency: string; balance: string }
interface ClosingLine { currency: string; expected: string; counted: string; difference: string }
interface BoxRow {
  id: string; name: string; holderId: string | null; holderName: string | null; isActive: boolean; notes: string | null; openedAt: string;
  currencies: string[]; openingDone: string[]; balances: Balance[]; lastClosing: { id: string; ref: string; closedAt: string; lines: ClosingLine[] } | null; unconfirmedCollections: number;
}
interface LedgerRow {
  id: string; source: 'payment' | 'expense' | 'movement' | 'closing'; type: string; label: string; at: string; currency: string | null; amount: string | null;
  status: string; details: string | null; orderId: string | null; orderRef: string | null; by: string | null; lines?: ClosingLine[];
}
interface Detail { box: Omit<BoxRow, 'openingDone' | 'balances' | 'lastClosing' | 'unconfirmedCollections'>; balances: Balance[]; ledger: LedgerRow[] }
interface Preview {
  expected: Balance[]; since: string | null;
  unconfirmedSends: { currency: string; amount: string }[];
  waitingPayments: { currency: string; amount: string }[];
  activity: Record<'collections' | 'expenses' | 'toOwner' | 'deposits' | 'transfersIn' | 'transfersOut' | 'exchangedIn' | 'exchangedOut', { currency: string; amount: string }[]>;
}
interface ClosingRow { id: string; ref: string; closed_at: string; lines: ClosingLine[]; note: string | null; closed_by_name: string | null }

/** «دولار أمريكي (USD)» */
const curLabel = (cur: string) => (CURRENCY[cur] ? `${CURRENCY[cur]} (${cur})` : cur);
/** The box's own currencies first, then the others in use. */
const boxFirst = (box: Pick<BoxRow, 'currencies'>, enabled: string[]) => [...box.currencies.filter((c) => enabled.includes(c)), ...enabled.filter((c) => !box.currencies.includes(c))];

/** A closing covers every currency the box keeps; the ones that were empty and stayed empty are not worth a line. */
const usedLines = (lines: ClosingLine[]) => lines.filter((l) => Number(l.expected) !== 0 || Number(l.counted) !== 0);

const MOVES = [
  { value: 'capital_transfer', label: 'تسليم للإدارة لشراء بضاعة (تدوير رأس المال)' },
  { value: 'owner_draw', label: 'سحب شخصي (ليس مصروفاً)' },
  { value: 'owner_deposit', label: 'إيداع في الصندوق' },
  { value: 'transfer', label: 'تحويل إلى صندوق آخر' },
];

function Amounts({ rows, empty = '—' }: { rows: { currency: string; amount?: string; balance?: string }[]; empty?: string }) {
  const r = rows.filter((x) => Number(x.amount ?? x.balance) !== 0);
  if (!r.length) return <span className="faint">{empty}</span>;
  return (
    <span className="row-nowrap" style={{ gap: '.6rem', flexWrap: 'wrap' }}>
      {r.map((x) => <Money key={x.currency} v={x.amount ?? x.balance} cur={x.currency} strong />)}
    </span>
  );
}

export function CashboxView() {
  const s = useSession();
  const manager = s.can('cashbox.manage');
  const boxes = useApi<BoxRow[]>('/cashboxes');
  const [picked, setPicked] = useState(useUrlParams().get('box'));
  const edit = useDisclosure<BoxRow | 'new'>();
  const list = boxes.data ?? [];
  const current = list.find((b) => b.id === picked) ?? list.find((b) => b.isActive) ?? list[0];

  return (
    <div className="stack">
      <PageHead
        title="الصندوق"
        sub="النقد الموجود مع المندوب: ما يقبضه، ما يصرفه، ما يسلّمه، والتسكير اليومي"
        actions={manager && <button type="button" className="btn" onClick={() => edit.open('new')}><Icon name="plus" size={16} /> صندوق جديد</button>}
      />
      {boxes.loading && !boxes.data ? (
        <Loading />
      ) : boxes.error ? (
        <ErrorState error={boxes.error} onRetry={boxes.reload} />
      ) : !current ? (
        <Empty
          icon="wallet"
          title="لا يوجد صندوق بعد"
          hint={manager ? 'أنشئ صندوقاً (مثل «صندوق الشام») واختر المندوب الذي يحمله، وأدخل المبلغ الموجود معه الآن.' : 'لم يُسلَّم لك صندوق. اطلب من الإدارة إنشاءه.'}
          action={manager && <button type="button" className="btn btn-primary" onClick={() => edit.open('new')}>إنشاء صندوق</button>}
        />
      ) : (
        <>
          {list.length > 1 && (
            <div className="row-nowrap" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              {list.map((b) => (
                <button key={b.id} type="button" className={`btn btn-sm${b.id === current.id ? ' btn-primary' : ''}`} onClick={() => setPicked(b.id)}>
                  {b.name}{!b.isActive && ' (موقوف)'}
                </button>
              ))}
            </div>
          )}
          <BoxPanel key={current.id} box={current} manager={manager} onChanged={boxes.reload} onEdit={() => edit.open(current)} />
        </>
      )}
      {edit.value && <BoxDialog box={edit.value === 'new' ? null : edit.value} onClose={edit.close} onDone={boxes.reload} />}
    </div>
  );
}

function BoxPanel({ box, manager, onChanged, onEdit }: { box: BoxRow; manager: boolean; onChanged: () => void; onEdit: () => void }) {
  const s = useSession();
  const confirm = useConfirm();
  const m = useMutation();
  const detail = useApi<Detail>(`/cashboxes/${box.id}`);
  const closings = useApi<ClosingRow[]>(`/cashboxes/${box.id}/closings`);
  const [dlg, setDlg] = useState<'close' | 'move' | 'expense' | 'send' | 'exchange' | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const isHolder = s.user.id === box.holderId;
  const canWrite = box.isActive && (manager || isHolder);
  const refresh = () => {
    detail.reload();
    closings.reload();
    onChanged();
  };
  const balances = detail.data?.balances ?? box.balances;

  const voidMove = async (r: LedgerRow) => {
    const reason = await confirm.askReason({ title: `إلغاء «${r.label}»`, message: r.type.startsWith('exchange') ? 'يُلغى التصريف كله: يرجع المبلغان كما كانا قبله. يبقى السجل ظاهراً كملغى.' : 'تُلغى الحركة ويرجع أثرها على الرصيد. يبقى السجل ظاهراً كملغى.', confirmLabel: 'إلغاء الحركة', danger: true, label: 'السبب', min: 3 });
    if (reason === null) return;
    await m.run(() => api.post(`/cash-movements/${r.id}/void`, { reason }), { ok: 'أُلغيت الحركة', after: refresh });
  };

  return (
    <>
      <CashSendsBanner boxId={box.id} onChanged={refresh} />
      <BoxPaymentsBanner boxId={box.id} onChanged={refresh} />
      <Card
        title={
          <span className="row-nowrap" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
            <Icon name="wallet" size={18} /> {box.name}
            {box.holderName && <span className="faint" style={{ fontWeight: 400 }}>— بعهدة {box.holderName}</span>}
            {!box.isActive && <Badge tone="gray">موقوف</Badge>}
          </span>
        }
        actions={manager && <button type="button" className="btn btn-sm btn-ghost" onClick={onEdit}><Icon name="edit" size={16} /> تعديل</button>}
      >
        <div className="stack">
          <div className="grid grid-4">
            {balances.map((b) => (
              <KpiCard
                key={b.currency}
                icon="dollar"
                label={curLabel(b.currency)}
                value={<Money v={b.balance} cur={b.currency} strong />}
                basis="ما يجب أن يكون في الصندوق الآن"
                action={
                  manager && box.isActive && !box.openingDone.includes(b.currency) ? (
                    <button type="button" className="btn btn-sm" onClick={() => setOpening(b.currency)}><Icon name="plus" size={16} /> رصيد البداية</button>
                  ) : undefined
                }
              />
            ))}
            <KpiCard
              icon="history"
              label="آخر تسكير"
              value={box.lastClosing ? <span className="num">{timeAgo(box.lastClosing.closedAt)}</span> : 'لم يُسكَّر بعد'}
              note={box.lastClosing ? `${box.lastClosing.ref} · ${fmtDateTime(box.lastClosing.closedAt)}` : undefined}
              tone={!box.lastClosing ? 'bad' : undefined}
            />
          </div>
          {box.unconfirmedCollections > 0 && (
            <Alert tone="info" icon="info">
              في الصندوق {fmtNum(box.unconfirmedCollections)} مبلغ قبض من الزبائن لم يُؤكَّد بعد. تُؤكَّد كلها عند التسكير.
            </Alert>
          )}
          {canWrite && (
            <div className="row-nowrap" style={{ gap: '.5rem', flexWrap: 'wrap' }}>
              <button type="button" className="btn btn-primary" onClick={() => setDlg('close')}><Icon name="lock" size={16} /> تسكير الصندوق</button>
              <button type="button" className="btn" onClick={() => setDlg('expense')}><Icon name="receipt" size={16} /> مصروف من الصندوق</button>
              <button type="button" className="btn" onClick={() => setDlg('exchange')}><Icon name="refresh" size={16} /> تصريف عملة</button>
              <button type="button" className="btn" onClick={() => setDlg('move')}><Icon name="swap" size={16} /> تسليم / سحب / تحويل</button>
              {manager && box.holderId && !isHolder && <button type="button" className="btn" onClick={() => setDlg('send')}><Icon name="wallet" size={16} /> إرسال مبلغ للكاشير</button>}
            </div>
          )}
        </div>
      </Card>

      <Card title="حركة الصندوق (آخر 31 يوماً)" pad={false}>
        {detail.loading && !detail.data ? (
          <Loading />
        ) : detail.error ? (
          <ErrorState error={detail.error} onRetry={detail.reload} />
        ) : !detail.data?.ledger.length ? (
          <Empty icon="wallet" title="لا توجد حركة بعد" />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead>
                <tr><th>الوقت</th><th>الحركة</th><th>التفاصيل</th><th className="end">المبلغ</th><th>بواسطة</th><th /></tr>
              </thead>
              <tbody>
                {detail.data.ledger.map((r) => {
                  const off = r.status === 'void' || r.status === 'rejected' || r.status === 'reversed';
                  return (
                    <tr key={`${r.source}-${r.id}`} style={off ? { opacity: 0.55 } : undefined}>
                      <td data-label="الوقت" className="nowrap"><span className="num">{fmtDateTime(r.at)}</span></td>
                      <td data-label="الحركة" className="primary">
                        <strong>{r.label}</strong>{' '}
                        {r.status === 'pending' && <Badge tone="amber">{r.source === 'expense' ? 'بانتظار الاعتماد' : 'غير مؤكد'}</Badge>}
                        {r.status === 'void' && <Badge tone="gray">ملغى</Badge>}
                        {r.status === 'reversed' && <Badge tone="gray">معكوس</Badge>}
                        {r.status === 'rejected' && <Badge tone="red">مرفوض</Badge>}
                      </td>
                      <td data-label="التفاصيل">
                        {r.orderRef && <Link href={`/app/orders/${r.orderId}`}><Ref>{r.orderRef}</Ref></Link>} {r.details}
                        {r.source === 'closing' && r.lines && (
                          <div className="faint" style={{ fontSize: '.8rem' }}>
                            {usedLines(r.lines).map((l) => (
                              <div key={l.currency}>
                                {l.currency}: المتوقع {fmtNum(l.expected, 2)} · المعدود {fmtNum(l.counted, 2)}
                                {Number(l.difference) !== 0 && <strong> · الفرق {fmtNum(l.difference, 2)}</strong>}
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                      <td data-label="المبلغ" className="end">{r.amount != null && r.currency ? <Money v={r.amount} cur={r.currency} sign tone /> : '—'}</td>
                      <td data-label="بواسطة">{r.by ?? '—'}</td>
                      <td data-label="" className="end">
                        {manager && r.source === 'movement' && r.status === 'posted' && r.type !== 'count_difference' && !(isHolder && r.type === 'management_send') && (
                          <button type="button" className="btn btn-sm btn-ghost" onClick={() => voidMove(r)}>إلغاء</button>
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

      <CashSendsHistory boxId={box.id} />

      <Card title="سجل التسكير" pad={false}>
        {closings.loading && !closings.data ? (
          <Loading />
        ) : !closings.data?.length ? (
          <Empty icon="lock" title="لم يُسكَّر الصندوق بعد" hint="سكّر الصندوق كل يوم: عُدّ المبلغ الموجود وأدخله، والنظام يقارنه بالمتوقع." />
        ) : (
          <div className="table-wrap">
            <table className="table stackable">
              <thead><tr><th>المرجع</th><th>الوقت</th><th>المتوقع / المعدود</th><th>ملاحظة</th><th>سكّره</th></tr></thead>
              <tbody>
                {closings.data.map((k) => (
                  <tr key={k.id}>
                    <td data-label="المرجع" className="primary"><Ref>{k.ref}</Ref></td>
                    <td data-label="الوقت" className="nowrap"><span className="num">{fmtDateTime(k.closed_at)}</span></td>
                    <td data-label="المتوقع / المعدود">
                      {usedLines(k.lines).length === 0 ? <span className="faint">صندوق فارغ</span> : usedLines(k.lines).map((l) => (
                        <div key={l.currency}>
                          <span className="num">{fmtNum(l.expected, 2)} / {fmtNum(l.counted, 2)} {l.currency}</span>{' '}
                          {Number(l.difference) === 0 ? <Badge tone="green">مطابق</Badge> : <Badge tone={Number(l.difference) < 0 ? 'red' : 'amber'}>{Number(l.difference) < 0 ? 'نقص' : 'زيادة'} {fmtNum(Math.abs(Number(l.difference)), 2)}</Badge>}
                        </div>
                      ))}
                    </td>
                    <td data-label="ملاحظة">{k.note ?? '—'}</td>
                    <td data-label="سكّره">{k.closed_by_name ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {opening && <OpeningDialog box={box} currency={opening} onClose={() => setOpening(null)} onDone={refresh} />}
      {dlg === 'exchange' && <ExchangeDialog box={box} balances={balances} onClose={() => setDlg(null)} onDone={refresh} />}
      {dlg === 'close' && <CloseDialog box={box} onClose={() => setDlg(null)} onDone={refresh} />}
      {dlg === 'send' && <SendCashDialog box={box} onClose={() => setDlg(null)} onDone={refresh} />}
      {dlg === 'move' && <MoveDialog box={box} canDeposit={isHolder || !box.holderId} balances={balances} onClose={() => setDlg(null)} onDone={refresh} />}
      {dlg === 'expense' && <ExpenseDialog box={box} onClose={() => setDlg(null)} onDone={refresh} />}
    </>
  );
}

// ───────────── daily closing: count the cash, compare, confirm ─────────────
function CloseDialog({ box, onClose, onDone }: { box: BoxRow; onClose: () => void; onDone: () => void }) {
  const m = useMutation();
  const pv = useApi<Preview>(`/cashboxes/${box.id}/closing-preview`);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [idem] = useState(() => newKey('cls'));
  // one count per currency the box keeps; a currency that should be empty may be left blank
  const lines = (pv.data?.expected ?? []).map(({ currency: cur, balance }) => {
    const exp = Number(balance);
    const raw = counted[cur] ?? '';
    const val = raw.trim() === '' ? (exp === 0 ? 0 : null) : Number(normalizeNumberInput(raw));
    return { cur, exp, val, diff: val == null || Number.isNaN(val) ? null : Math.round((val - exp) * 100) / 100 };
  });
  const missing = !pv.data || lines.some((l) => l.val == null || Number.isNaN(l.val) || l.val < 0);
  const hasDiff = lines.some((l) => l.diff != null && l.diff !== 0);
  const ok = !missing && (!hasDiff || note.trim().length >= 3);

  const submit = async () => {
    setBusy(true);
    await m.run(
      () => api.post<{ ref: string }>(`/cashboxes/${box.id}/close`, { counted: lines.map((l) => ({ currency: l.cur, amount: normalizeNumberInput(counted[l.cur] ?? '') || '0' })), note: note.trim() || null }, { idem }),
      { after: () => { onDone(); onClose(); }, ok: hasDiff ? 'سُكّر الصندوق وسُجّل الفرق' : 'سُكّر الصندوق — مطابق' },
    );
    setBusy(false);
  };

  const act = pv.data?.activity;
  return (
    <Modal
      open
      onClose={onClose}
      persistent={busy}
      title={`تسكير ${box.name}`}
      footer={
        <>
          <button type="button" className="btn btn-primary" disabled={!ok || busy} onClick={submit}>{busy ? 'جارٍ التسكير…' : 'تسكير'}</button>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>إلغاء</button>
        </>
      }
    >
      {pv.loading && !pv.data ? (
        <Loading />
      ) : pv.error ? (
        <ErrorState error={pv.error} onRetry={pv.reload} />
      ) : (
        <div className="stack">
          <Alert tone="info" icon="info">عُدّ النقد الموجود فعلاً في الصندوق وأدخله. النظام يقارنه بالمتوقع ويسجّل أي فرق، ويؤكّد مبالغ القبض من الزبائن.</Alert>
          {(pv.data?.unconfirmedSends.length ?? 0) > 0 && (
            <Alert tone="warn">
              أرسلت الإدارة <strong>{pv.data!.unconfirmedSends.map((x) => fmtMoney(x.amount, x.currency)).join(' + ')}</strong> ولم يتأكّد استلامها، فهي ليست ضمن المتوقع. إذا كان المبلغ موجوداً في الصندوق فعلاً، أغلق هذه النافذة وأكّد استلامه أولاً، حتى لا يظهر كزيادة ويُحسب مرتين.
            </Alert>
          )}
          {(pv.data?.waitingPayments.length ?? 0) > 0 && (
            <Alert tone="warn">
              دفعات من الزبائن بقيمة <strong>{pv.data!.waitingPayments.map((x) => fmtMoney(x.amount, x.currency)).join(' + ')}</strong> لم يتأكّد استلامها، فهي ليست ضمن المتوقع. إذا كان المبلغ موجوداً في الصندوق فعلاً، أغلق هذه النافذة وأكّد استلامه أولاً، حتى لا يظهر كزيادة ويُحسب مرتين.
            </Alert>
          )}
          {act && (
            <table className="table">
              <tbody>
                <tr><td>منذ</td><td className="end">{pv.data?.since ? fmtDateTime(pv.data.since) : 'فتح الصندوق'}</td></tr>
                <tr><td>قبض من الزبائن</td><td className="end"><Amounts rows={act.collections} /></td></tr>
                <tr><td>مصاريف من الصندوق</td><td className="end"><Amounts rows={act.expenses} /></td></tr>
                <tr><td>تسليم للإدارة وسحوبات</td><td className="end"><Amounts rows={act.toOwner} /></td></tr>
                <tr><td>إيداعات ومبالغ من الإدارة</td><td className="end"><Amounts rows={act.deposits} /></td></tr>
                {(act.exchangedOut?.length ?? 0) > 0 && <tr><td>تصريف عملة: خرج</td><td className="end"><Amounts rows={act.exchangedOut} /></td></tr>}
                {(act.exchangedIn?.length ?? 0) > 0 && <tr><td>تصريف عملة: دخل</td><td className="end"><Amounts rows={act.exchangedIn} /></td></tr>}
                {(act.transfersIn?.length ?? 0) > 0 && <tr><td>تحويلات من صناديق أخرى</td><td className="end"><Amounts rows={act.transfersIn} /></td></tr>}
                {(act.transfersOut?.length ?? 0) > 0 && <tr><td>تحويلات إلى صناديق أخرى</td><td className="end"><Amounts rows={act.transfersOut} /></td></tr>}
              </tbody>
            </table>
          )}
          {lines.map((l) => (
            <Field key={l.cur} label={`المبلغ المعدود: ${curLabel(l.cur)} — المتوقع ${fmtNum(l.exp, 2)}`} required={l.exp !== 0} hint={l.exp === 0 ? 'اتركه فارغاً إن لم يوجد شيء بهذه العملة' : undefined}>
              <NumberInput value={counted[l.cur] ?? ''} onChange={(v) => setCounted((c) => ({ ...c, [l.cur]: v }))} placeholder="0.00" />
              {l.diff != null && (l.exp !== 0 || l.diff !== 0) && (
                <div style={{ marginTop: '.3rem' }}>
                  {l.diff === 0 ? <Badge tone="green">مطابق</Badge> : <Badge tone={l.diff < 0 ? 'red' : 'amber'}>{l.diff < 0 ? 'نقص' : 'زيادة'} {fmtNum(Math.abs(l.diff), 2)} {l.cur}</Badge>}
                </div>
              )}
            </Field>
          ))}
          <Field label={hasDiff ? 'سبب الفرق' : 'ملاحظة'} required={hasDiff}>
            <Textarea value={note} onChange={setNote} rows={2} placeholder={hasDiff ? 'مثلاً: فراطة، أو مبلغ نسيت تسجيله' : 'اختياري'} />
          </Field>
        </div>
      )}
    </Modal>
  );
}

// ───────────── hand-over / personal draw / deposit (never an expense) ─────────────
function MoveDialog({ box, balances, canDeposit, onClose, onDone }: { box: BoxRow; balances: Balance[]; canDeposit: boolean; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const currencies = boxFirst(box, s.list('finance.currencies', ['USD']));
  const [idem] = useState(() => newKey('mov'));
  const targets = useApi<{ id: string; name: string; holder_name: string | null }[]>(`/cashboxes/${box.id}/transfer-targets`);
  const targetOpts = (targets.data ?? []).map((t) => ({ value: t.id, label: t.holder_name ? `${t.name} — ${t.holder_name}` : t.name }));
  return (
    <FormModal
      open
      title={canDeposit ? 'تسليم / سحب / إيداع / تحويل' : 'تسليم / سحب / تحويل'}
      description="هذه الحركات تُنقص الصندوق أو تزيده، لكنها ليست مصاريف ولا تؤثر على الربح."
      initial={{ kind: 'capital_transfer', amount: '', currency: currencies[0] ?? 'USD', recipient: '', note: '', toBoxId: '' }}
      fields={[
        { name: 'kind', label: 'النوع', type: 'select', required: true, options: MOVES.filter((o) => (o.value !== 'transfer' || targetOpts.length > 0) && (o.value !== 'owner_deposit' || canDeposit)), span: 2 },
        { name: 'toBoxId', label: 'إلى صندوق', type: 'select', required: true, options: targetOpts, span: 2, when: (v) => v.kind === 'transfer', hint: 'ينقص من هذا الصندوق ويزيد في الصندوق الآخر بنفس اللحظة' },
        { name: 'amount', label: 'المبلغ', type: 'money', required: true, currencies },
        { name: 'recipient', label: 'المستلم / من أين', placeholder: 'مثلاً: أحمد', maxLength: 160, when: (v) => v.kind !== 'transfer' },
        { name: 'note', label: 'ملاحظة', type: 'textarea', rows: 2, maxLength: 1000 },
      ]}
      validate={(v) => {
        const n = Number(normalizeNumberInput(String(v.amount)));
        if (!(n > 0)) return 'أدخل مبلغاً أكبر من صفر';
        const bal = Number(balances.find((b) => b.currency === v.currency)?.balance ?? 0);
        if (v.kind !== 'owner_deposit' && n > bal + 1e-9) return `رصيد الصندوق بالـ ${v.currency} هو ${fmtNum(bal, 2)} فقط`;
        return null;
      }}
      submitLabel="تسجيل"
      onClose={onClose}
      onSubmit={async (v) => {
        const amount = normalizeNumberInput(String(v.amount));
        if (v.kind === 'transfer') await api.post(`/cashboxes/${box.id}/transfers`, { toBoxId: v.toBoxId, amount, currency: v.currency, note: v.note || null }, { idem });
        else await api.post(`/cashboxes/${box.id}/movements`, { kind: v.kind, amount, currency: v.currency, recipient: v.recipient || null, note: v.note || null }, { idem });
        onDone();
      }}
    />
  );
}

// ───────────── one currency of the box changed for another ─────────────
function ExchangeDialog({ box, balances, onClose, onDone }: { box: BoxRow; balances: Balance[]; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const { confirm } = useConfirm();
  const currencies = boxFirst(box, s.list('finance.currencies', ['USD']));
  const [idem] = useState(() => newKey('exc'));
  const n = (x: unknown) => Number(normalizeNumberInput(String(x ?? '')));
  const from = currencies.find((c) => c !== 'USD') ?? currencies[0];
  return (
    <FormModal
      open
      title="تصريف عملة"
      description="ينقص المبلغ الأول من رصيد عملته، ويزيد الثاني في رصيد عملته. ليس مصروفاً ولا يؤثر على الربح."
      initial={{ fromAmount: '', fromCurrency: from, toAmount: '', toCurrency: currencies.includes('USD') && from !== 'USD' ? 'USD' : currencies.find((c) => c !== from) ?? from, place: '', note: '' }}
      fields={[
        { name: 'fromAmount', label: 'المبلغ الذي أعطيته', type: 'money', currencyName: 'fromCurrency', currencies, required: true },
        { name: 'toAmount', label: 'المبلغ الذي أخذته', type: 'money', currencyName: 'toCurrency', currencies, required: true },
        { name: 'place', label: 'عند من', placeholder: 'مثلاً: مكتب الصرافة', maxLength: 160 },
        { name: 'note', label: 'ملاحظة', maxLength: 1000 },
      ]}
      validate={(v) => {
        if (v.fromCurrency === v.toCurrency) return 'اختر عملتين مختلفتين';
        if (!(n(v.fromAmount) > 0) || !(n(v.toAmount) > 0)) return 'أدخل مبلغاً أكبر من صفر';
        const bal = Number(balances.find((b) => b.currency === v.fromCurrency)?.balance ?? 0);
        return n(v.fromAmount) > bal + 1e-9 ? `رصيد الصندوق بالـ ${v.fromCurrency} هو ${fmtNum(bal, 2)} فقط` : null;
      }}
      submitLabel="حفظ التصريف"
      onClose={onClose}
      onSubmit={async (v) => {
        const body = {
          fromCurrency: v.fromCurrency, fromAmount: normalizeNumberInput(String(v.fromAmount)), toCurrency: v.toCurrency, toAmount: normalizeNumberInput(String(v.toAmount)),
          place: v.place || null, note: v.note || null,
        };
        try {
          await api.post(`/cashboxes/${box.id}/exchanges`, body, { idem });
        } catch (err) {
          if (!(err instanceof ApiError) || err.code !== 'RATE_FAR') throw err;
          if (!(await confirm({ title: 'السعر بعيد عن سعر النظام', message: err.message, confirmLabel: 'المبلغان صحيحان' }))) throw err;
          await api.post(`/cashboxes/${box.id}/exchanges`, { ...body, confirmRate: true }, { idem });
        }
        onDone();
      }}
    >
      {(v) => {
        const bal = balances.find((b) => b.currency === v.fromCurrency)?.balance ?? '0';
        const rate = pairRate({ amount: n(v.fromAmount), currency: v.fromCurrency }, { amount: n(v.toAmount), currency: v.toCurrency });
        return (
          <div className="small muted" style={{ marginTop: '.8rem', display: 'grid', gap: '.2rem' }} aria-live="polite">
            <div>الموجود بالـ {v.fromCurrency}: <b><Money v={bal} cur={v.fromCurrency} /></b></div>
            {rate && <div>السعر: <b className="ltr">{rate}</b></div>}
          </div>
        );
      }}
    </FormModal>
  );
}

// ───────────── an expense paid in cash from the box ─────────────
function ExpenseDialog({ box, onClose, onDone }: { box: BoxRow; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const currencies = boxFirst(box, s.list('finance.currencies', ['USD']));
  const cats = useApi<{ id: string; name_ar: string; suggested_owner: string; is_active: boolean }[]>('/expense-categories');
  const [idem] = useState(() => newKey('cbx'));
  const options = (cats.data ?? []).filter((c) => c.is_active !== false).map((c) => ({ value: c.id, label: c.name_ar }));
  return (
    <FormModal
      open
      title={`مصروف من ${box.name}`}
      description="مصروف دفعته نقداً من الصندوق هنا. يُنقص الرصيد فوراً، ويعتمده المحاسب."
      initial={{ categoryId: '', amount: '', currency: currencies[0] ?? 'USD', paidTo: '', description: '', receipt: null as UploadedFile | null }}
      fields={[
        { name: 'categoryId', label: 'نوع المصروف', type: 'select', required: true, options },
        { name: 'amount', label: 'المبلغ', type: 'money', required: true, currencies },
        { name: 'paidTo', label: 'دُفع إلى', maxLength: 160 },
        { name: 'description', label: 'الوصف', type: 'textarea', rows: 2, maxLength: 1000 },
      ]}
      validate={(v) => (Number(normalizeNumberInput(String(v.amount))) > 0 ? null : 'أدخل مبلغاً أكبر من صفر')}
      submitLabel="تسجيل المصروف"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(
          `/cashboxes/${box.id}/expenses`,
          { categoryId: v.categoryId, amount: normalizeNumberInput(String(v.amount)), currency: v.currency, paidTo: v.paidTo || null, description: v.description || null, receiptAttachmentId: (v.receipt as UploadedFile | null)?.id ?? null },
          { idem },
        );
        onDone();
      }}
    >
      {(v, set) => <AttachmentField label="الفاتورة أو الإيصال" kind="invoice" value={v.receipt as UploadedFile | null} onChange={(x) => set({ receipt: x })} camera optional />}
    </FormModal>
  );
}

// ───────────── the cash that was in the box when it was created, per currency (managers) ─────────────
function OpeningDialog({ box, currency, onClose, onDone }: { box: BoxRow; currency: string; onClose: () => void; onDone: () => void }) {
  const [idem] = useState(() => newKey('opn'));
  return (
    <FormModal
      open
      title={`رصيد البداية — ${CURRENCY[currency] ?? currency}`}
      description={`المبلغ الموجود الآن في «${box.name}» بهذه العملة، ولم يُسجَّل من قبل. يُدخَل مرة واحدة فقط.`}
      initial={{ amount: '' }}
      fields={[{ name: 'amount', label: `المبلغ (${currency})`, type: 'number', required: true, ltr: true }]}
      validate={(v) => (Number(normalizeNumberInput(String(v.amount))) > 0 ? null : 'أدخل مبلغاً أكبر من صفر')}
      submitLabel="حفظ"
      onClose={onClose}
      onSubmit={async (v) => {
        await api.post(`/cashboxes/${box.id}/opening`, { currency, amount: normalizeNumberInput(String(v.amount)) }, { idem });
        onDone();
      }}
    />
  );
}

// ───────────── create / edit a box (managers) ─────────────
function BoxDialog({ box, onClose, onDone }: { box: BoxRow | null; onClose: () => void; onDone: () => void }) {
  const s = useSession();
  const currencies = s.list('finance.currencies', ['USD']);
  const users = useApi<{ id: string; full_name: string; is_active: boolean }[]>('/users');
  const options = (users.data ?? []).filter((u) => u.is_active).map((u) => ({ value: u.id, label: u.full_name }));
  return (
    <FormModal
      open
      title={box ? `تعديل ${box.name}` : 'صندوق جديد'}
      description={box ? undefined : 'ما يقبضه حامل الصندوق من الزبائن عند التسليم يدخل صندوقه تلقائياً.'}
      initial={{ name: box?.name ?? 'صندوق الشام', holderId: box?.holderId ?? '', isActive: box?.isActive ?? true, notes: box?.notes ?? '', currencies: box?.currencies ?? ['USD', 'SYP'].filter((c) => currencies.includes(c)), amounts: {} as Record<string, string> }}
      fields={[
        { name: 'name', label: 'اسم الصندوق', required: true, maxLength: 80 },
        { name: 'holderId', label: 'مع من الصندوق', type: 'select', options, hint: 'المندوب الذي يحمل النقد' },
        ...(box ? [{ name: 'isActive', label: 'الصندوق فعّال', type: 'checkbox' as const }] : []),
        { name: 'notes', label: 'ملاحظات', type: 'textarea', rows: 2, maxLength: 2000 },
      ]}
      submitLabel="حفظ"
      validate={(v) => (v.currencies.length ? null : 'اختر عملة واحدة على الأقل للصندوق')}
      onClose={onClose}
      onSubmit={async (v) => {
        const base = { name: v.name, holderId: v.holderId || null, notes: v.notes || null, currencies: v.currencies };
        if (box) await api.put(`/cashboxes/${box.id}`, { ...base, isActive: !!v.isActive });
        else {
          const opening = v.currencies.map((currency) => ({ currency, amount: normalizeNumberInput(v.amounts[currency] ?? '') })).filter((o) => Number(o.amount) > 0);
          await api.post('/cashboxes', { ...base, opening });
        }
        onDone();
      }}
    >
      {(v, set) => (
        <div style={{ marginTop: '1rem' }}>
          <b className="small">عملات الصندوق</b>
          <p className="small muted" style={{ margin: '.2rem 0 .6rem' }}>
            لكل عملة رصيد مستقل داخل الصندوق نفسه.{!box && ' اكتب بجانب كل عملة المبلغ الموجود معه الآن، أو اترك الخانة فارغة.'}
          </p>
          <div className="stack" style={{ gap: '.5rem' }}>
            {currencies.map((cur) => {
              const on = v.currencies.includes(cur);
              return (
                <div key={cur} className="row-nowrap" style={{ gap: '.8rem', minHeight: 44, alignItems: 'center' }}>
                  <div style={{ flex: '1 1 0' }}>
                    <Checkbox checked={on} onChange={(x) => set({ currencies: x ? [...v.currencies, cur] : v.currencies.filter((c) => c !== cur) })} label={curLabel(cur)} />
                  </div>
                  {!box && on && (
                    <div style={{ flex: '1 1 0' }}>
                      <NumberInput value={v.amounts[cur] ?? ''} onChange={(x) => set({ amounts: { ...v.amounts, [cur]: x } })} placeholder="0.00" aria-label={`المبلغ الموجود الآن بالـ ${cur}`} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </FormModal>
  );
}

