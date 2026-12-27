/**
 * Cash boxes.
 *
 * A box is where cash physically sits — typically the Damascus box held by the courier who delivers and collects. Its balance is
 * COMPUTED from the records that moved cash in or out of it, per currency:
 *   + customer payments received into it (including the holder's delivery collections), − refunds paid from it
 *   − expenses paid from it (pending or approved; voided ones are excluded)
 *   ± its own movements: opening balance, owner deposits (+); owner withdrawals and hand-overs to the owner for purchasing (−);
 *     counting differences found at a closing (±).
 * Owner withdrawals and hand-overs are NOT expenses: they never touch any profit figure.
 * Money the management sends to the holder enters only when the holder confirms it (cash-sends.ts).
 *
 * A closing records the counted cash per currency against that balance, books any difference, confirms the holder's delivery
 * collections (a settlement, so the customers' payments count as received) and freezes everything dated up to that moment.
 */
import { randomUUID } from 'node:crypto';
import { D, toUsd } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Queryable, Tx } from '../db';
import { ltr, pairRate } from '@/lib/exchange';
import { nextRef, requireFx } from '../common';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { withIdempotency } from '../idempotency';
import { loadSettings } from '../settings';
import { createSettlementTx } from './settlements';

export interface CashBox {
  id: string;
  name: string;
  holder_id: string | null;
  is_active: boolean;
  notes: string | null;
  opened_at: Date;
  /** the currencies the box keeps, each with its own balance */
  currencies: string[];
}

export type MovementKind = 'opening' | 'owner_draw' | 'capital_transfer' | 'owner_deposit' | 'count_difference' | 'transfer_out' | 'transfer_in' | 'exchange_out' | 'exchange_in';
export const MOVEMENT_LABEL: Record<MovementKind, string> = {
  opening: 'رصيد افتتاحي',
  owner_draw: 'سحب شخصي',
  capital_transfer: 'تسليم للإدارة (تدوير رأس المال)',
  owner_deposit: 'إيداع في الصندوق',
  count_difference: 'فرق جرد عند التسكير',
  transfer_out: 'تحويل إلى صندوق آخر',
  transfer_in: 'تحويل من صندوق آخر',
  exchange_out: 'تصريف عملة (خرج)',
  exchange_in: 'تصريف عملة (دخل)',
};

/** The active box held by a user (a courier's collections go there automatically). */
export async function boxOfHolder(q: Queryable, userId: string): Promise<CashBox | null> {
  return (await q.query<CashBox>('SELECT * FROM cash_boxes WHERE holder_id = $1 AND is_active LIMIT 1', [userId])).rows[0] ?? null;
}

export async function loadBox(q: Queryable, id: string, lock = false): Promise<CashBox> {
  const b = (await q.query<CashBox>(`SELECT * FROM cash_boxes WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!b) throw notFound('الصندوق');
  return b;
}

export const isManager = (ctx: Ctx) => can(ctx.actor, 'cashbox.manage');
export const isHolder = (ctx: Ctx, b: Pick<CashBox, 'holder_id'>) => !!ctx.actor && can(ctx.actor, 'cashbox.use') && b.holder_id === ctx.actor.id;

/** Manager, or the holder of this box. Anyone else gets 404 (do not confirm the box exists). */
export function assertBoxAccess(ctx: Ctx, b: CashBox) {
  if (!ctx.actor) throw forbidden();
  if (isManager(ctx) || isHolder(ctx, b)) return;
  throw notFound('الصندوق');
}

/** Money sent to the holder of a box and not confirmed yet, per currency (it is not part of the balance). */
async function openSends(q: Queryable, boxId: string) {
  return (
    await q.query<{ currency: string; amount: string; n: number }>(
      "SELECT currency, SUM(amount)::text AS amount, count(*)::int AS n FROM cash_sends WHERE box_id = $1 AND status IN ('pending','problem') GROUP BY currency ORDER BY currency", [boxId])
  ).rows.map((r) => ({ currency: r.currency, amount: D(r.amount).toFixed(2), count: r.n }));
}

/** Customer payments said to have arrived in the box, which its holder has not confirmed yet, per currency (not part of the balance either). */
async function waitingPayments(q: Queryable, boxId: string) {
  return (
    await q.query<{ currency: string; amount: string; n: number }>(
      "SELECT currency, SUM(amount)::text AS amount, count(*)::int AS n FROM payments WHERE confirm_box_id = $1 AND status = 'pending' GROUP BY currency ORDER BY currency", [boxId])
  ).rows.map((r) => ({ currency: r.currency, amount: D(r.amount).toFixed(2), count: r.n }));
}

export async function lastClosing(q: Queryable, boxId: string) {
  return (await q.query<{ id: string; ref: string; closed_at: Date; lines: any; note: string | null }>('SELECT id, ref, closed_at, lines, note FROM cash_closings WHERE box_id = $1 ORDER BY closed_at DESC LIMIT 1', [boxId])).rows[0] ?? null;
}

/** Cash may only be booked into an active box, and never into a period that was already counted and closed. */
export async function assertBoxWritable(q: Queryable, boxId: string, at: Date) {
  const b = await loadBox(q, boxId);
  if (!b.is_active) throw conflict('BOX_INACTIVE', 'الصندوق موقوف');
  const last = await lastClosing(q, boxId);
  if (last && at.getTime() <= new Date(last.closed_at).getTime()) {
    throw conflict('BOX_PERIOD_CLOSED', `سُكّر «${b.name}» بعد هذا التاريخ (${last.ref}). سجّل العملية بتاريخ اليوم.`);
  }
  return b;
}

/** When a payment entered the box: the holder's confirmation, if there was one to wait for. */
const BOXED_AT = 'COALESCE(p.boxed_at, p.paid_at)';

/** A payment row's effect on the box: refunds go out, and a reversal undoes its original on the day it is booked (closed periods stay as counted). */
const PAY_SIGNED = `(CASE WHEN p.kind = 'refund' THEN -1 ELSE 1 END) * (CASE WHEN p.entry_kind = 'reversal' THEN -1 ELSE 1 END) * p.amount`;

export interface BoxBalance {
  currency: string;
  balance: string;
}

/** Balance per currency (all time, or up to and including `until`). */
export async function boxBalances(q: Queryable, boxId: string, until?: Date): Promise<BoxBalance[]> {
  const rows = (
    await q.query<{ currency: string; balance: string }>(
      `SELECT currency, SUM(v)::text AS balance FROM (
         SELECT p.currency, ${PAY_SIGNED} AS v
           FROM payments p
          WHERE p.cash_box_id = $1 AND p.status <> 'rejected' AND ($2::timestamptz IS NULL OR ${BOXED_AT} <= $2)
         UNION ALL
         SELECT e.currency, -e.amount FROM expenses e WHERE e.cash_box_id = $1 AND e.status <> 'void' AND ($2::timestamptz IS NULL OR e.expense_date <= $2)
         UNION ALL
         SELECT m.currency, m.direction * m.amount FROM cash_movements m WHERE m.box_id = $1 AND m.status = 'posted' AND ($2::timestamptz IS NULL OR m.occurred_at <= $2)
       ) x GROUP BY currency ORDER BY currency`,
      [boxId, until ?? null],
    )
  ).rows;
  return rows.map((r) => ({ currency: r.currency, balance: D(r.balance).toFixed(2) }));
}

/** The balances to show: every currency the box keeps (even at zero), then any other currency that moved through it. */
const keptBalances = (b: Pick<CashBox, 'currencies'>, rows: BoxBalance[]): BoxBalance[] => [
  ...b.currencies.map((currency) => rows.find((r) => r.currency === currency) ?? { currency, balance: '0.00' }),
  ...rows.filter((r) => !b.currencies.includes(r.currency)),
];

/** Currencies whose starting cash is settled: it was entered, or a closing already counted that currency. */
async function openingDone(q: Queryable, boxId: string): Promise<string[]> {
  return (
    await q.query<{ currency: string }>(
      `SELECT currency::text AS currency FROM cash_movements WHERE box_id = $1 AND kind = 'opening' AND status = 'posted'
       UNION SELECT l->>'currency' FROM cash_closings k, jsonb_array_elements(k.lines) l WHERE k.box_id = $1`,
      [boxId],
    )
  ).rows.map((r) => r.currency);
}

// ───────────────────────── boxes ─────────────────────────
export async function listBoxes(ctx: Ctx) {
  if (!isManager(ctx) && !can(ctx.actor, 'cashbox.use')) throw forbidden();
  const q = reader(ctx);
  const boxes = (
    await q.query<CashBox & { holder_name: string | null }>(
      `SELECT b.*, u.full_name AS holder_name FROM cash_boxes b LEFT JOIN users u ON u.id = b.holder_id
        WHERE ($1::boolean OR b.holder_id = $2) ORDER BY b.is_active DESC, b.name`,
      [isManager(ctx), ctx.actor!.id],
    )
  ).rows;
  const out = [];
  for (const b of boxes) {
    const last = await lastClosing(q, b.id);
    const open = b.holder_id ? (await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM payments p WHERE p.cash_box_id = $1 AND p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.status = 'pending' AND p.reversed_at IS NULL`, [b.id])).rows[0].n : 0;
    out.push({
      id: b.id, name: b.name, holderId: b.holder_id, holderName: b.holder_name, isActive: b.is_active, notes: b.notes, openedAt: b.opened_at,
      currencies: b.currencies, openingDone: await openingDone(q, b.id), balances: keptBalances(b, await boxBalances(q, b.id)), lastClosing: last ? { id: last.id, ref: last.ref, closedAt: last.closed_at, lines: last.lines } : null,
      unconfirmedCollections: open,
    });
  }
  return out;
}

export interface SaveBoxInput {
  id?: string;
  name: string;
  holderId?: string | null;
  isActive?: boolean;
  notes?: string | null;
  /** the currencies the box keeps (default: US dollars and Syrian pounds) */
  currencies?: string[];
  /** only when creating: the cash already in the box, per currency */
  opening?: { currency: string; amount: string | number }[];
}

export async function saveBox(ctx: Ctx, input: SaveBoxInput) {
  assertCan(ctx, 'cashbox.manage');
  const name = input.name?.trim();
  if (!name || name.length < 2) throw badRequest('INVALID_NAME', 'اسم الصندوق قصير جداً');
  return inTx(ctx, async (tx, c) => {
    const opening = (input.opening ?? []).filter((o) => !D(o.amount).isZero());
    if (new Set(opening.map((o) => o.currency)).size !== opening.length) throw badRequest('DUPLICATE_CURRENCY', 'تكررت العملة نفسها في الرصيد الافتتاحي');
    const currencies = input.currencies && [...new Set([...input.currencies, ...opening.map((o) => o.currency)])];
    if (currencies) {
      if (!currencies.length) throw badRequest('CURRENCY_REQUIRED', 'اختر عملة واحدة على الأقل للصندوق');
      const enabled = (await loadSettings(tx)).get<string[]>('finance.currencies');
      const off = currencies.find((x) => !enabled.includes(x));
      if (off) throw badRequest('CURRENCY_DISABLED', `العملة ${off} غير مفعّلة`);
    }
    if (input.holderId) {
      const u = (await tx.query<{ id: string; is_active: boolean }>('SELECT id, is_active FROM users WHERE id = $1', [input.holderId])).rows[0];
      if (!u || !u.is_active) throw badRequest('INVALID_HOLDER', 'المستخدم غير موجود أو غير فعّال');
      const other = (await tx.query<{ name: string }>('SELECT name FROM cash_boxes WHERE holder_id = $1 AND is_active AND id IS DISTINCT FROM $2::uuid', [input.holderId, input.id ?? null])).rows[0];
      if (other && input.isActive !== false) throw conflict('HOLDER_HAS_BOX', `هذا الموظف يحمل صندوقاً آخر («${other.name}»)`);
    }
    if (input.id) {
      const b = await loadBox(tx, input.id, true);
      if (b.holder_id !== (input.holderId ?? null)) {
        const pending = (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM payments WHERE cash_box_id = $1 AND kind = 'delivery_collection' AND status = 'pending' AND reversed_at IS NULL", [b.id])).rows[0].n;
        if (pending) throw conflict('HAS_OPEN_COLLECTIONS', 'سكّر الصندوق أولاً: فيه مبالغ قبض لم تُؤكَّد بعد');
      }
      if ((b.holder_id !== (input.holderId ?? null) || input.isActive === false) && (await openSends(tx, b.id)).length) {
        throw conflict('HAS_OPEN_SENDS', 'في مبلغ أُرسل لحامل الصندوق ولم يؤكّد استلامه: يؤكّده أو ألغِه أولاً');
      }
      // a new holder can answer for them, but without a holder (or with the box closed down) nobody could
      if ((!input.holderId || input.isActive === false) && (await waitingPayments(tx, b.id)).length) {
        throw conflict('HAS_WAITING_PAYMENTS', 'في دفعات زبائن تنتظر تأكيد حامل الصندوق: يؤكّدها أو تُرفض أولاً');
      }
      await tx.query('UPDATE cash_boxes SET name = $2, holder_id = $3, is_active = $4, notes = $5, currencies = $6 WHERE id = $1', [b.id, name, input.holderId ?? null, input.isActive ?? b.is_active, input.notes ?? null, currencies ?? b.currencies]);
      await audit(c, { action: 'cashbox.update', entityType: 'cash_boxes', entityId: b.id });
      return { id: b.id };
    }
    const id = (
      await tx.query<{ id: string }>(
        'INSERT INTO cash_boxes(name, holder_id, notes, opened_at, created_by, currencies) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [name, input.holderId ?? null, input.notes ?? null, c.now(), c.actor!.id, currencies ?? [...new Set(['USD', 'SYP', ...opening.map((o) => o.currency)])]],
      )
    ).rows[0].id;
    for (const o of opening) await insertMovement(tx, c, id, { kind: 'opening', amount: o.amount, currency: o.currency, note: OPENING_NOTE });
    await audit(c, { action: 'cashbox.create', entityType: 'cash_boxes', entityId: id, after: { name, holderId: input.holderId ?? null } });
    return { id };
  });
}

const OPENING_NOTE = 'الرصيد عند بدء استخدام الصندوق';

/** The cash that was already in the box in one currency, entered after the box was created. Once per currency, and never after a count of it. */
export async function enterOpening(ctx: Ctx, boxId: string, input: { currency: string; amount: string | number; idempotencyKey?: string | null }) {
  assertCan(ctx, 'cashbox.manage');
  return withIdempotency(ctx, { scope: 'cashbox.opening', key: input.idempotencyKey, payload: { boxId, ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const b = await loadBox(tx, boxId, true);
    await assertBoxWritable(tx, boxId, c.now());
    if ((await openingDone(tx, boxId)).includes(input.currency)) {
      throw conflict('OPENING_DONE', `رصيد البداية بالـ ${input.currency} مسجّل أو جرى تسكيره. إن كان المبلغ خطأً فألغِ حركة «رصيد افتتاحي» ثم أدخله من جديد`);
    }
    const id = await insertMovement(tx, c, boxId, { kind: 'opening', amount: input.amount, currency: input.currency, note: OPENING_NOTE });
    if (!b.currencies.includes(input.currency)) await tx.query('UPDATE cash_boxes SET currencies = array_append(currencies, $2::text) WHERE id = $1', [boxId, input.currency]);
    await audit(c, { action: 'cashbox.opening', entityType: 'cash_movements', entityId: id, after: { boxId, amount: String(input.amount), currency: input.currency } });
    return { id };
  });
}

// ───────────────────────── movements ─────────────────────────
interface MovementInput {
  kind: MovementKind;
  amount: string | number;
  currency: string;
  recipient?: string | null;
  note?: string | null;
  direction?: 1 | -1;
  closingId?: string | null;
  at?: Date;
  transferId?: string | null;
  counterpartBoxId?: string | null;
}

export async function insertMovement(tx: Tx, c: Ctx, boxId: string, m: MovementInput) {
  const amount = D(m.amount);
  if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
  const s = await loadSettings(tx);
  if (!s.get<string[]>('finance.currencies').includes(m.currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${m.currency} غير مفعّلة`);
  const at = m.at ?? c.now();
  const fx = await requireFx(tx, m.currency, at);
  const direction = m.direction ?? (m.kind === 'owner_draw' || m.kind === 'capital_transfer' || m.kind === 'transfer_out' || m.kind === 'exchange_out' ? -1 : 1);
  return (
    await tx.query<{ id: string }>(
      `INSERT INTO cash_movements(box_id, kind, direction, amount, currency, fx_rate, usd_amount, occurred_at, recipient, note, closing_id, created_by, transfer_id, counterpart_box_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [boxId, m.kind, direction, amount.toString(), m.currency, fx, toUsd(amount, fx, 2).toString(), at, m.recipient ?? null, m.note ?? null, m.closingId ?? null, c.actor!.id,
       m.transferId ?? null, m.counterpartBoxId ?? null],
    )
  ).rows[0].id;
}

export interface RecordMovementInput {
  kind: 'owner_draw' | 'capital_transfer' | 'owner_deposit';
  amount: string | number;
  currency: string;
  recipient?: string | null;
  note?: string | null;
  idempotencyKey?: string | null;
}

/** Cash leaving the box to the owner (personal withdrawal, or hand-over to buy goods) or coming in from the owner. Never an expense. */
export async function recordMovement(ctx: Ctx, boxId: string, input: RecordMovementInput) {
  if (!['owner_draw', 'capital_transfer', 'owner_deposit'].includes(input.kind)) throw badRequest('INVALID_KIND', 'نوع الحركة غير صالح');
  return withIdempotency(ctx, { scope: 'cashbox.move', key: input.idempotencyKey, payload: { boxId, ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const b = await loadBox(tx, boxId, true);
    assertBoxAccess(c, b);
    await assertBoxWritable(tx, boxId, c.now());
    if (input.kind === 'owner_deposit') {
      // money given to someone else's box counts only once its holder confirms it
      if (b.holder_id && b.holder_id !== c.actor!.id) throw conflict('CONFIRM_REQUIRED', 'سجّلها «إرسال مبلغ للكاشير»: تنزل بالرصيد بعد أن يؤكّد حامل الصندوق استلامها');
      const waiting = await tx.query("SELECT 1 FROM cash_sends WHERE box_id = $1 AND currency = $2 AND amount = $3 AND status IN ('pending','problem') LIMIT 1", [boxId, input.currency, D(input.amount).toString()]);
      if (waiting.rowCount) throw conflict('SEND_WAITING', 'هذا المبلغ أرسلته الإدارة وينتظر تأكيدك: اضغط «استلمت المبلغ» بدل تسجيله إيداعاً، حتى لا يُحسب مرتين');
    } else {
      const bal = (await boxBalances(tx, boxId)).find((x) => x.currency === input.currency);
      if (D(bal?.balance ?? 0).lt(D(input.amount))) {
        throw unprocessable('INSUFFICIENT_CASH', `رصيد الصندوق بالـ ${input.currency} هو ${D(bal?.balance ?? 0).toFixed(2)} فقط`);
      }
    }
    const id = await insertMovement(tx, c, boxId, { kind: input.kind, amount: input.amount, currency: input.currency, recipient: input.recipient, note: input.note });
    await audit(c, { action: `cashbox.${input.kind}`, entityType: 'cash_movements', entityId: id, after: { boxId, amount: String(input.amount), currency: input.currency, recipient: input.recipient ?? null } });
    return { id };
  });
}

export interface TransferInput {
  toBoxId: string;
  amount: string | number;
  currency: string;
  note?: string | null;
  idempotencyKey?: string | null;
}

/** Cash handed from one box to another: out of this box, into the other, as one linked pair (never an expense, never income). */
export async function transferCash(ctx: Ctx, fromBoxId: string, input: TransferInput) {
  if (fromBoxId === input.toBoxId) throw badRequest('SAME_BOX', 'اختر صندوقاً آخر');
  return withIdempotency(ctx, { scope: 'cashbox.transfer', key: input.idempotencyKey, payload: { fromBoxId, ...input, idempotencyKey: undefined } }, async (tx, c) => {
    // lock both boxes in a fixed order so two opposite transfers cannot deadlock
    const [a, b] = [fromBoxId, input.toBoxId].sort();
    const boxes = new Map([[a, await loadBox(tx, a, true)], [b, await loadBox(tx, b, true)]]);
    const from = boxes.get(fromBoxId)!;
    const to = boxes.get(input.toBoxId)!;
    assertBoxAccess(c, from); // the giver's holder, or a manager
    await assertBoxWritable(tx, from.id, c.now());
    await assertBoxWritable(tx, to.id, c.now());
    const bal = (await boxBalances(tx, from.id)).find((x) => x.currency === input.currency);
    if (D(bal?.balance ?? 0).lt(D(input.amount))) throw unprocessable('INSUFFICIENT_CASH', `رصيد الصندوق بالـ ${input.currency} هو ${D(bal?.balance ?? 0).toFixed(2)} فقط`);
    const transferId = randomUUID();
    const note = input.note ?? null;
    const outId = await insertMovement(tx, c, from.id, { kind: 'transfer_out', amount: input.amount, currency: input.currency, note, recipient: to.name, transferId, counterpartBoxId: to.id });
    await insertMovement(tx, c, to.id, { kind: 'transfer_in', amount: input.amount, currency: input.currency, note, recipient: from.name, transferId, counterpartBoxId: from.id });
    await audit(c, { action: 'cashbox.transfer', entityType: 'cash_movements', entityId: outId, after: { from: from.name, to: to.name, amount: String(input.amount), currency: input.currency } });
    return { id: outId, transferId };
  });
}

export interface ExchangeInput {
  fromCurrency: string;
  fromAmount: string | number;
  toCurrency: string;
  toAmount: string | number;
  /** the exchange office, or who changed it */
  place?: string | null;
  note?: string | null;
  /** the rate is far from the system's and the person has confirmed the two amounts */
  confirmRate?: boolean;
  idempotencyKey?: string | null;
}
/** Beyond this distance from the system's rate the two amounts are probably mistyped (a zero too many). */
const RATE_TOLERANCE = 0.1;

/** Cash changed at an exchange office: one currency leaves the box and another comes in, with the real amounts. Not an expense, not income. */
export async function exchangeCash(ctx: Ctx, boxId: string, input: ExchangeInput) {
  if (input.fromCurrency === input.toCurrency) throw badRequest('SAME_CURRENCY', 'اختر عملتين مختلفتين');
  const from = D(input.fromAmount);
  const to = D(input.toAmount);
  if (from.isNaN() || to.isNaN() || from.lte(0) || to.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
  return withIdempotency(ctx, { scope: 'cashbox.exchange', key: input.idempotencyKey, payload: { boxId, ...input, confirmRate: undefined, idempotencyKey: undefined } }, async (tx, c) => {
    const b = await loadBox(tx, boxId, true);
    assertBoxAccess(c, b);
    await assertBoxWritable(tx, boxId, c.now());
    const bal = D((await boxBalances(tx, boxId)).find((x) => x.currency === input.fromCurrency)?.balance ?? 0);
    if (bal.lt(from)) throw unprocessable('INSUFFICIENT_CASH', `رصيد الصندوق بالـ ${input.fromCurrency} هو ${bal.toFixed(2)} فقط`);
    const rate = pairRate({ amount: from.toNumber(), currency: input.fromCurrency }, { amount: to.toNumber(), currency: input.toCurrency })!;
    if (!input.confirmRate) {
      const fxFrom = D(await requireFx(tx, input.fromCurrency, c.now()));
      const fxTo = D(await requireFx(tx, input.toCurrency, c.now()));
      const ratio = to.div(from).div(fxTo.div(fxFrom)); // 1 = exactly the system's rate
      if (ratio.gt(1 + RATE_TOLERANCE) || ratio.lt(1 / (1 + RATE_TOLERANCE))) {
        const system = pairRate({ amount: fxFrom.toNumber(), currency: input.fromCurrency }, { amount: fxTo.toNumber(), currency: input.toCurrency })!;
        throw conflict('RATE_FAR', `بهذين المبلغين يصير السعر ${ltr(rate)}، وسعر النظام ${ltr(system)}. تأكّد من المبلغين قبل الحفظ`);
      }
    }
    const transferId = randomUUID();
    const legs = { recipient: input.place, note: input.note, transferId };
    const outId = await insertMovement(tx, c, boxId, { kind: 'exchange_out', amount: input.fromAmount, currency: input.fromCurrency, ...legs });
    await insertMovement(tx, c, boxId, { kind: 'exchange_in', amount: input.toAmount, currency: input.toCurrency, ...legs });
    await audit(c, {
      action: 'cashbox.exchange', entityType: 'cash_movements', entityId: outId,
      after: { boxId, out: `${from.toString()} ${input.fromCurrency}`, in: `${to.toString()} ${input.toCurrency}`, rate, place: input.place ?? null },
    });
    return { id: outId, transferId, rate };
  });
}

/** Boxes this box can hand cash to (active, other than itself). */
export async function transferTargets(ctx: Ctx, boxId: string) {
  const q = reader(ctx);
  assertBoxAccess(ctx, await loadBox(q, boxId));
  return (
    await q.query<{ id: string; name: string; holder_name: string | null }>(
      'SELECT b.id, b.name, u.full_name AS holder_name FROM cash_boxes b LEFT JOIN users u ON u.id = b.holder_id WHERE b.is_active AND b.id <> $1 ORDER BY b.name',
      [boxId],
    )
  ).rows;
}

/** A movement entered by mistake (only while its day is not closed). */
export async function voidMovement(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'cashbox.manage');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'السبب مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const m = (await tx.query<any>('SELECT * FROM cash_movements WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!m) throw notFound('الحركة');
    if (m.status === 'void') throw conflict('ALREADY_VOID', 'الحركة ملغاة مسبقاً');
    if (m.kind === 'count_difference') throw conflict('FROM_CLOSING', 'فرق الجرد جزء من تسكير ولا يُلغى');
    // money the holder confirmed receiving is not theirs to take back out of the balance, even if they also manage boxes
    if ((await tx.query('SELECT 1 FROM cash_sends WHERE movement_id = $1 AND holder_id = $2', [id, c.actor!.id])).rowCount) {
      throw forbidden('أكّدتَ استلام هذا المبلغ من الإدارة، فلا يُلغى إلا من طرف الإدارة');
    }
    // a transfer or an exchange is cancelled as a whole: every box in it must still be open for that day
    const legs = m.transfer_id
      ? (await tx.query<any>('SELECT * FROM cash_movements WHERE transfer_id = $1 ORDER BY id FOR UPDATE', [m.transfer_id])).rows
      : [m];
    for (const l of legs) await assertBoxWritable(tx, l.box_id, new Date(l.occurred_at));
    for (const l of legs) {
      await tx.query("UPDATE cash_movements SET status = 'void', void_reason = $2, voided_by = $3, voided_at = $4 WHERE id = $1", [l.id, reason.trim(), c.actor!.id, c.now()]);
    }
    // undoing a confirmed send: the money is not in the box after all
    await tx.query("UPDATE cash_sends SET status = 'cancelled', cancelled_by = $2, cancelled_at = $3, cancel_reason = $4 WHERE movement_id = $1", [id, c.actor!.id, c.now(), reason.trim()]);
    await audit(c, { action: 'cashbox.movement_void', entityType: 'cash_movements', entityId: id, reason });
    return { ok: true };
  });
}

// ───────────────────────── ledger ─────────────────────────
export interface LedgerRow {
  id: string;
  source: 'payment' | 'expense' | 'movement' | 'closing';
  type: string;
  label: string;
  at: Date;
  currency: string | null;
  amount: string | null; // signed: + in, − out
  status: string;
  details: string | null;
  orderId: string | null;
  orderRef: string | null;
  by: string | null;
  lines?: any;
}

export async function boxDetail(ctx: Ctx, boxId: string, f: { from?: string; to?: string; limit?: number } = {}) {
  const q = reader(ctx);
  const b = await loadBox(q, boxId);
  assertBoxAccess(ctx, b);
  const from = f.from ? new Date(f.from) : new Date(ctx.now().getTime() - 31 * 86400_000);
  const to = f.to ? new Date(new Date(f.to).getTime() + 86400_000) : new Date(ctx.now().getTime() + 86400_000);
  const limit = Math.min(Math.max(f.limit ?? 500, 1), 2000);
  const rows = (
    await q.query<any>(
      `SELECT * FROM (
         SELECT p.id, 'payment' AS source, p.kind AS type, ${BOXED_AT} AS at, p.currency,
                (${PAY_SIGNED})::text AS amount,
                CASE WHEN p.entry_kind = 'reversal' THEN 'reversal' WHEN p.reversed_at IS NOT NULL THEN 'reversed' ELSE p.status END AS status,
                cu.full_name AS details, o.id AS order_id, o.ref AS order_ref, u.full_name AS by, NULL::jsonb AS lines
           FROM payments p JOIN orders o ON o.id = p.order_id JOIN customers cu ON cu.id = o.customer_id LEFT JOIN users u ON u.id = COALESCE(p.received_by, CASE WHEN p.boxed_at IS NOT NULL THEN p.approved_by END, p.created_by)
          WHERE p.cash_box_id = $1 AND ${BOXED_AT} >= $2 AND ${BOXED_AT} < $3
         UNION ALL
         SELECT e.id, 'expense', e.kind, e.expense_date, e.currency, (-e.amount)::text, e.status,
                concat_ws(' — ', ec.name_ar, NULLIF(e.paid_to, ''), NULLIF(e.description, '')), o.id, o.ref, u.full_name, NULL
           FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id LEFT JOIN orders o ON o.id = e.owner_order_id LEFT JOIN users u ON u.id = e.created_by
          WHERE e.cash_box_id = $1 AND e.expense_date >= $2 AND e.expense_date < $3
         UNION ALL
         SELECT m.id, 'movement', CASE WHEN cs.id IS NOT NULL THEN 'management_send' ELSE m.kind END, m.occurred_at, m.currency, (m.direction * m.amount)::text, m.status,
                concat_ws(' — ', NULLIF(m.recipient, ''), NULLIF(m.note, ''), CASE WHEN m.status = 'void' THEN 'أُلغيت: ' || m.void_reason END), NULL, NULL, u.full_name, NULL
           FROM cash_movements m LEFT JOIN users u ON u.id = m.created_by LEFT JOIN cash_sends cs ON cs.movement_id = m.id
          WHERE m.box_id = $1 AND m.occurred_at >= $2 AND m.occurred_at < $3
         UNION ALL
         SELECT k.id, 'closing', 'closing', k.closed_at, NULL, NULL, 'posted', concat_ws(' — ', k.ref, NULLIF(k.note, '')), NULL, NULL, u.full_name, k.lines
           FROM cash_closings k LEFT JOIN users u ON u.id = k.closed_by
          WHERE k.box_id = $1 AND k.closed_at >= $2 AND k.closed_at < $3
       ) x ORDER BY at DESC, source LIMIT ${limit}`,
      [boxId, from, to],
    )
  ).rows;
  const label = (r: any): string => {
    if (r.source === 'payment' && r.status === 'reversal') return 'عكس دفعة';
    if (r.source === 'payment') return r.type === 'delivery_collection' ? 'قبض عند التسليم' : r.type === 'refund' ? 'استرداد لعميل' : r.type === 'deposit' ? 'عربون' : 'دفعة عميل';
    if (r.source === 'expense') return r.type === 'adjustment' ? 'تعديل مصروف' : 'مصروف';
    if (r.type === 'management_send') return 'مبلغ من الإدارة';
    if (r.source === 'movement') return MOVEMENT_LABEL[r.type as MovementKind] ?? r.type;
    return 'تسكير الصندوق';
  };
  const ledger: LedgerRow[] = rows.map((r) => ({
    id: r.id, source: r.source, type: r.type, label: label(r), at: r.at, currency: r.currency, amount: r.amount == null ? null : D(r.amount).toFixed(2), status: r.status,
    details: r.details || null, orderId: r.order_id, orderRef: r.order_ref, by: r.by, lines: r.lines ?? undefined,
  }));
  // an exchange says what it was changed for, and at which rate
  const exchanged = rows.filter((r) => r.type === 'exchange_out' || r.type === 'exchange_in').map((r) => r.id);
  if (exchanged.length) {
    const pairs = (
      await q.query<{ id: string; amount: string; currency: string; other: string; other_currency: string }>(
        `SELECT m.id, m.amount::text AS amount, m.currency::text AS currency, o.amount::text AS other, o.currency::text AS other_currency
           FROM cash_movements m JOIN cash_movements o ON o.transfer_id = m.transfer_id AND o.id <> m.id WHERE m.id = ANY($1::uuid[])`,
        [exchanged],
      )
    ).rows;
    for (const p of pairs) {
      const row = ledger.find((l) => l.source === 'movement' && l.id === p.id)!;
      const rate = pairRate({ amount: Number(p.amount), currency: p.currency }, { amount: Number(p.other), currency: p.other_currency })!;
      row.details = [`مقابل ${ltr(`${Number(p.other).toLocaleString('en-US')} ${p.other_currency}`)}`, `السعر ${ltr(rate)}`, row.details].filter(Boolean).join(' — ');
    }
  }
  const holder = b.holder_id ? (await q.query<{ full_name: string }>('SELECT full_name FROM users WHERE id = $1', [b.holder_id])).rows[0]?.full_name ?? null : null;
  const last = await lastClosing(q, boxId);
  return {
    box: { id: b.id, name: b.name, holderId: b.holder_id, holderName: holder, isActive: b.is_active, notes: b.notes, openedAt: b.opened_at, currencies: b.currencies },
    balances: keptBalances(b, await boxBalances(q, boxId)),
    lastClosing: last,
    ledger,
    period: { from, to },
  };
}

// ───────────────────────── closing ─────────────────────────
/** What the count should find now: the balance per currency, and the activity since the previous closing. */
export async function closingPreview(ctx: Ctx, boxId: string) {
  const q = reader(ctx);
  const b = await loadBox(q, boxId);
  assertBoxAccess(ctx, b);
  const last = await lastClosing(q, boxId);
  const since = last ? new Date(last.closed_at) : new Date(b.opened_at.getTime() - 1);
  const now = ctx.now();
  const sum = async (sql: string) => (await q.query<{ currency: string; s: string }>(sql, [boxId, since, now])).rows.map((r) => ({ currency: r.currency, amount: D(r.s).toFixed(2) }));
  return {
    expected: keptBalances(b, await boxBalances(q, boxId)),
    since: last?.closed_at ?? null,
    /** sent to the holder but not confirmed: if it is already in the drawer it must be confirmed BEFORE the count, or it would look like a surplus */
    unconfirmedSends: await openSends(q, boxId),
    /** the same for customers' payments that wait for the holder's confirmation */
    waitingPayments: await waitingPayments(q, boxId),
    previous: last ? { ref: last.ref, closedAt: last.closed_at, lines: last.lines } : null,
    activity: {
      collections: await sum(`SELECT currency, SUM(${PAY_SIGNED})::text AS s FROM payments p WHERE cash_box_id = $1 AND status <> 'rejected' AND ${BOXED_AT} > $2 AND ${BOXED_AT} <= $3 GROUP BY currency`),
      expenses: await sum(`SELECT currency, SUM(amount)::text AS s FROM expenses WHERE cash_box_id = $1 AND status <> 'void' AND expense_date > $2 AND expense_date <= $3 GROUP BY currency`),
      toOwner: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind IN ('owner_draw','capital_transfer') AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
      deposits: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind IN ('owner_deposit','opening') AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
      transfersIn: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind = 'transfer_in' AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
      exchangedIn: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind = 'exchange_in' AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
      exchangedOut: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind = 'exchange_out' AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
      transfersOut: await sum(`SELECT currency, SUM(amount)::text AS s FROM cash_movements WHERE box_id = $1 AND status = 'posted' AND kind = 'transfer_out' AND occurred_at > $2 AND occurred_at <= $3 GROUP BY currency`),
    },
  };
}

export interface CloseInput {
  counted: { currency: string; amount: string | number }[];
  note?: string | null;
  idempotencyKey?: string | null;
}

export async function closeBox(ctx: Ctx, boxId: string, input: CloseInput) {
  return withIdempotency(ctx, { scope: 'cashbox.close', key: input.idempotencyKey, payload: { boxId, ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const b = await loadBox(tx, boxId, true);
    assertBoxAccess(c, b);
    if (!b.is_active) throw conflict('BOX_INACTIVE', 'الصندوق موقوف');
    const now = c.now();
    const last = await lastClosing(tx, boxId);
    if (last && new Date(last.closed_at).getTime() >= now.getTime()) throw conflict('JUST_CLOSED', 'سُكّر الصندوق للتو');
    const expected = new Map((await boxBalances(tx, boxId)).map((x) => [x.currency, D(x.balance)]));
    const counted = new Map<string, ReturnType<typeof D>>();
    for (const x of input.counted ?? []) {
      const v = D(x.amount);
      if (v.isNaN() || v.lt(0)) throw badRequest('INVALID_AMOUNT', `المبلغ المعدود بالـ ${x.currency} غير صالح`);
      if (counted.has(x.currency)) throw badRequest('DUPLICATE_CURRENCY', `تكرار العملة ${x.currency}`);
      counted.set(x.currency, v);
    }
    for (const [cur, v] of expected) if (!v.isZero() && !counted.has(cur)) throw badRequest('COUNT_REQUIRED', `أدخل المبلغ المعدود بالـ ${cur}`);
    const currencies = [...new Set([...b.currencies, ...expected.keys(), ...counted.keys()])].sort();
    const lines = currencies.map((cur) => {
      const e = expected.get(cur) ?? D(0);
      const k = counted.get(cur) ?? D(0);
      return { currency: cur, expected: e.toFixed(2), counted: k.toFixed(2), difference: k.minus(e).toFixed(2) };
    });
    const hasDiff = lines.some((l) => !D(l.difference).isZero());
    if (hasDiff && !input.note?.trim()) throw badRequest('REASON_REQUIRED', 'يوجد فرق بين المعدود والمتوقع: اكتب السبب');

    // the holder's collections are now confirmed in the box: settle them so the customers' payments count as received
    let settlementId: string | null = null;
    if (b.holder_id) {
      const open = (
        await tx.query<{ id: string; open_amount: string }>(
          `SELECT p.id, (p.amount - COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0))::text AS open_amount
             FROM payments p
            WHERE p.cash_box_id = $1 AND p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.received_by = $2 AND p.status IN ('pending','approved') AND p.reversed_at IS NULL
            ORDER BY p.paid_at`,
          [boxId, b.holder_id],
        )
      ).rows.filter((p) => D(p.open_amount).gt(0));
      if (open.length) {
        settlementId = (await createSettlementTx(tx, c, { courierId: b.holder_id, items: open.map((p) => ({ paymentId: p.id, amount: p.open_amount })), note: `تسكير ${b.name}` }, { fromClosing: true })).id;
      }
    }
    const ref = await nextRef(tx, 'CLS', 'cash_closing', now);
    const closingId = (
      await tx.query<{ id: string }>('INSERT INTO cash_closings(ref, box_id, closed_at, lines, note, settlement_id, closed_by) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7) RETURNING id', [
        ref, boxId, now, JSON.stringify(lines), input.note?.trim() || null, settlementId, c.actor!.id,
      ])
    ).rows[0].id;
    for (const l of lines) {
      const d = D(l.difference);
      if (d.isZero()) continue;
      await insertMovement(tx, c, boxId, { kind: 'count_difference', amount: d.abs().toString(), currency: l.currency, direction: d.isNeg() ? -1 : 1, note: input.note?.trim() || null, closingId, at: now });
    }
    await audit(c, { action: 'cashbox.close', entityType: 'cash_closings', entityId: closingId, reason: input.note ?? null, after: { ref, lines } });
    return { id: closingId, ref, lines, settlementId };
  });
}

export async function listClosings(ctx: Ctx, boxId: string, limit = 60) {
  const q = reader(ctx);
  const b = await loadBox(q, boxId);
  assertBoxAccess(ctx, b);
  return (
    await q.query(
      `SELECT k.id, k.ref, k.closed_at, k.lines, k.note, k.settlement_id, u.full_name AS closed_by_name
         FROM cash_closings k LEFT JOIN users u ON u.id = k.closed_by WHERE k.box_id = $1 ORDER BY k.closed_at DESC LIMIT $2`,
      [boxId, Math.min(Math.max(limit, 1), 500)],
    )
  ).rows;
}

/** Permission check for booking a payment / expense into a box: managers, or the holder for his own box. */
export async function assertCanBookInto(ctx: Ctx, q: Queryable, boxId: string) {
  const b = await loadBox(q, boxId);
  if (!(isManager(ctx) || isHolder(ctx, b) || can(ctx.actor, 'payments.approve') || can(ctx.actor, 'expenses.approve'))) throw notFound('الصندوق');
  return b;
}
