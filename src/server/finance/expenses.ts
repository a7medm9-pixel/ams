import { randomBytes } from 'node:crypto';
import { D, toUsd } from '@/lib/money';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import { contains, orderBy, pageOf, paged, requireFx, Where, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { assertAttachmentUsable, linkAttachment } from '../files';
import { withIdempotency } from '../idempotency';
import { visibleOrder } from '../orders/service';
import { getSetting, loadSettings } from '../settings';
import { dayRange } from '../dates';
import { assertBoxWritable, assertCanBookInto } from './cashbox';

export interface RecordExpenseInput {
  categoryId: string;
  ownerType: 'order' | 'shipment' | 'general';
  orderId?: string | null;
  shipmentId?: string | null;
  /** for order-owned expenses that belong to the order's slice inside a specific shipment */
  sliceShipmentId?: string | null;
  amount: string | number;
  currency: string;
  fxRate?: string | number;
  expenseDate?: Date | string;
  paidTo?: string | null;
  method?: string | null;
  description?: string | null;
  receiptAttachmentId?: string | null;
  idempotencyKey?: string | null;
  legacyRef?: string | null;
  /** bulk imports: keep the entry pending even for an approver, so accounting reviews it */
  forcePending?: boolean;
  /** paid in cash from this box (the box holder records his own expenses this way) */
  cashBoxId?: string | null;
}

/** Every expense has exactly ONE owner (order / shipment / company) — this is what prevents double counting. */
export async function recordExpense(ctx: Ctx, input: RecordExpenseInput) {
  const a = ctx.actor!;
  if (input.cashBoxId && !can(a, 'expenses.record')) {
    // the box holder (no general expense rights) may record company expenses paid from his own box
    if (input.ownerType !== 'general' || !can(a, 'cashbox.use')) throw forbidden();
  } else if (input.ownerType === 'shipment') {
    if (!can(a, 'shipments.expenses') && !can(a, 'expenses.record')) throw forbidden();
  } else assertCan(ctx, 'expenses.record');
  return withIdempotency(ctx, { scope: 'expense.record', key: input.idempotencyKey, payload: { ...input, idempotencyKey: undefined } }, async (tx, c) => {
    const amount = D(input.amount);
    if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
    const s = await loadSettings(tx);
    if (!s.get<string[]>('finance.currencies').includes(input.currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${input.currency} غير مفعّلة`);
    const cat = (await tx.query<{ id: string; is_active: boolean }>('SELECT id, is_active FROM expense_categories WHERE id = $1', [input.categoryId])).rows[0];
    if (!cat || !cat.is_active) throw badRequest('INVALID_CATEGORY', 'فئة المصروف غير صالحة');
    const date = input.expenseDate ? new Date(input.expenseDate) : c.now();
    if (date.getTime() > c.now().getTime() + 10 * 60_000) throw badRequest('FUTURE_DATE', 'تاريخ المصروف في المستقبل');

    let orderId: string | null = null;
    let shipmentId: string | null = null;
    let slice: string | null = null;
    if (input.ownerType === 'order') {
      if (!input.orderId || input.shipmentId) throw badRequest('OWNER_INVALID', 'المصروف يجب أن يرتبط بطلب واحد فقط');
      orderId = (await visibleOrder(c, input.orderId, { lock: true })).id;
      if (input.sliceShipmentId) {
        const ok = (
          await tx.query(
            `SELECT 1 FROM order_items oi JOIN package_items pi ON pi.order_item_id = oi.id
               JOIN shipment_packages sp ON sp.package_id = pi.package_id AND (sp.active OR sp.end_reason = 'received')
              WHERE oi.order_id = $1 AND sp.shipment_id = $2 LIMIT 1`,
            [orderId, input.sliceShipmentId],
          )
        ).rowCount;
        if (!ok) throw unprocessable('SLICE_NOT_IN_SHIPMENT', 'هذا الطلب ليس ضمن الشحنة المحددة');
        slice = input.sliceShipmentId;
      }
    } else if (input.ownerType === 'shipment') {
      if (!input.shipmentId || input.orderId) throw badRequest('OWNER_INVALID', 'المصروف يجب أن يرتبط بشحنة واحدة فقط');
      shipmentId = input.shipmentId;
    } else if (input.orderId || input.shipmentId) throw badRequest('OWNER_INVALID', 'المصروف العام لا يرتبط بطلب أو شحنة');

    const target = shipmentId ?? slice;
    if (target) {
      const sh = (await tx.query<{ financial_status: string; status: string }>('SELECT financial_status, status FROM shipments WHERE id = $1 FOR SHARE', [target])).rows[0];
      if (!sh) throw notFound('الشحنة');
      if (sh.financial_status === 'closed') throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً: أعد فتحها بسبب موثّق أو سجّل قيد تعديل.');
      if (sh.status === 'cancelled') throw conflict('SHIPMENT_CANCELLED', 'الشحنة ملغاة');
    }
    const fx = input.fxRate != null ? D(input.fxRate).toString() : await requireFx(tx, input.currency, date);
    if (input.fxRate != null && !can(c.actor, 'fx.manage')) throw forbidden('تحديد سعر الصرف يدوياً يتطلب صلاحية إدارة أسعار الصرف');
    const usd = toUsd(amount, fx, 2);
    if (input.cashBoxId) {
      await assertCanBookInto(c, tx, input.cashBoxId);
      await assertBoxWritable(tx, input.cashBoxId, date);
    }
    const auto = !input.forcePending && can(c.actor, 'expenses.approve') && !(await getSetting<boolean>(tx, 'finance.segregation_of_duties'));
    await assertAttachmentUsable(c, input.receiptAttachmentId);
    const r = await tx.query<{ id: string }>(
      `INSERT INTO expenses(category_id, owner_type, owner_order_id, owner_shipment_id, slice_shipment_id, amount, currency, fx_rate, usd_amount, expense_date, paid_to, method,
                            description, receipt_attachment_id, status, approved_by, approved_at, legacy_ref, idempotency_key, created_by, cash_box_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
      [
        input.categoryId, input.ownerType, orderId, shipmentId, slice, amount.toString(), input.currency, fx, usd.toString(), date, input.paidTo ?? null, input.method ?? null,
        input.description ?? null, input.receiptAttachmentId ?? null, auto ? 'approved' : 'pending', auto ? c.actor!.id : null, auto ? c.now() : null, input.legacyRef ?? null,
        input.idempotencyKey ?? null, c.actor!.id, input.cashBoxId ?? null,
      ],
    );
    await linkAttachment(c, input.receiptAttachmentId, 'expenses', r.rows[0].id);
    return { id: r.rows[0].id, status: auto ? 'approved' : 'pending', usd: usd.toFixed(2) };
  });
}

/** Pending expenses can still be corrected by their author (or an approver); approved ones only via adjustments. */
export async function updatePendingExpense(ctx: Ctx, id: string, patch: { amount?: string | number; description?: string | null; paidTo?: string | null; categoryId?: string; receiptAttachmentId?: string | null }) {
  return inTx(ctx, async (tx, c) => {
    const e = (await tx.query<any>('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!e) throw notFound('المصروف');
    if (e.status !== 'pending') throw conflict('NOT_PENDING', 'المصروف المعتمد لا يُعدَّل مباشرة: سجّل قيد تعديل.');
    if (e.created_by !== c.actor!.id && !can(c.actor, 'expenses.approve')) throw forbidden();
    if (e.cash_box_id && patch.amount !== undefined) await assertBoxWritable(tx, e.cash_box_id, new Date(e.expense_date));
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (patch.amount !== undefined) {
      const amt = D(patch.amount);
      if (amt.isNaN() || amt.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ غير صالح');
      set('amount', amt.toString());
      set('usd_amount', toUsd(amt, e.fx_rate, 2).toString());
    }
    if (patch.description !== undefined) set('description', patch.description);
    if (patch.paidTo !== undefined) set('paid_to', patch.paidTo);
    if (patch.categoryId !== undefined) set('category_id', patch.categoryId);
    if (patch.receiptAttachmentId !== undefined) {
      await assertAttachmentUsable(c, patch.receiptAttachmentId);
      set('receipt_attachment_id', patch.receiptAttachmentId);
    }
    if (!sets.length) return;
    vals.push(id);
    await tx.query(`UPDATE expenses SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (patch.receiptAttachmentId) await linkAttachment(c, patch.receiptAttachmentId, 'expenses', id);
  });
}

export async function approveExpense(ctx: Ctx, id: string) {
  assertCan(ctx, 'expenses.approve');
  return inTx(ctx, async (tx, c) => {
    const e = (await tx.query<any>('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!e) throw notFound('المصروف');
    if (e.status !== 'pending') throw conflict('ALREADY_DECIDED', 'تم البت في المصروف مسبقاً');
    if ((await getSetting<boolean>(tx, 'finance.segregation_of_duties')) && e.created_by === c.actor!.id) {
      throw forbidden('لا يمكنك اعتماد مصروف سجّلته بنفسك (الفصل بين الصلاحيات)');
    }
    await tx.query("UPDATE expenses SET status = 'approved', approved_by = $2, approved_at = $3 WHERE id = $1", [id, c.actor!.id, c.now()]);
  });
}

/** Void (with a reason). Approved expenses of a closed shipment cannot be voided — adjust or reopen instead. */
export async function voidExpense(ctx: Ctx, id: string, reason: string) {
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const e = (await tx.query<any>('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!e) throw notFound('المصروف');
    if (e.status === 'void') throw conflict('ALREADY_VOID', 'المصروف ملغى مسبقاً');
    if (e.status === 'approved') assertCan(c, 'expenses.approve');
    else if (e.created_by !== c.actor!.id && !can(c.actor, 'expenses.approve')) throw forbidden();
    const target = e.owner_shipment_id ?? e.slice_shipment_id;
    if (target && e.status === 'approved') {
      const closed = (await tx.query<{ closed: boolean }>("SELECT financial_status = 'closed' AS closed FROM shipments WHERE id = $1", [target])).rows[0]?.closed;
      if (closed) throw conflict('SHIPMENT_CLOSED', 'الشحنة مغلقة مالياً: سجّل قيد تعديل أو أعد فتحها.');
    }
    if (e.kind === 'adjustment') throw conflict('IS_ADJUSTMENT', 'قيد التعديل لا يُلغى؛ سجّل تعديلاً معاكساً');
    if (e.cash_box_id) await assertBoxWritable(tx, e.cash_box_id, new Date(e.expense_date));
    await tx.query("UPDATE expenses SET status = 'void', reason = $2 WHERE id = $1", [id, reason.trim()]);
    await audit(c, { action: 'expense.void', entityType: 'expenses', entityId: id, reason });
  });
}

/** Correction of an approved expense: a NEW signed row (never an edit). Allowed even on closed shipments, and recorded in the audit log. */
export async function adjustExpense(ctx: Ctx, expenseId: string, input: { amount: string | number; reason: string; idempotencyKey?: string | null }) {
  assertCan(ctx, 'expenses.record');
  const delta = D(input.amount);
  if (delta.isNaN() || delta.isZero()) throw badRequest('INVALID_AMOUNT', 'مبلغ التعديل لا يمكن أن يكون صفراً');
  if (!input.reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب التعديل مطلوب');
  return withIdempotency(ctx, { scope: 'expense.adjust', key: input.idempotencyKey, payload: { expenseId, amount: String(input.amount), reason: input.reason } }, async (tx, c) => {
    const e = (await tx.query<any>('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [expenseId])).rows[0];
    if (!e) throw notFound('المصروف');
    if (e.status !== 'approved') throw conflict('NOT_APPROVED', 'التعديل على المصروف المعتمد فقط');
    if (e.kind === 'adjustment') throw conflict('IS_ADJUSTMENT', 'عدّل المصروف الأصلي وليس قيد التعديل');
    // total of the original + its approved adjustments must stay positive
    const sumRow = (await tx.query<{ s: string }>(
      "SELECT (SELECT amount FROM expenses WHERE id = $1) + COALESCE(SUM(amount) FILTER (WHERE status IN ('approved','pending')), 0) AS s FROM expenses WHERE adjusts_expense_id = $1", [expenseId])).rows[0].s;
    if (D(sumRow).plus(delta).lt(0)) throw unprocessable('ADJUSTMENT_TOO_LARGE', 'التعديل يجعل إجمالي المصروف سالباً');
    if (e.cash_box_id) await assertBoxWritable(tx, e.cash_box_id, c.now());
    const usd = toUsd(delta, e.fx_rate, 2);
    const auto = can(c.actor, 'expenses.approve') && !(await getSetting<boolean>(tx, 'finance.segregation_of_duties'));
    const r = await tx.query<{ id: string }>(
      `INSERT INTO expenses(kind, adjusts_expense_id, category_id, owner_type, owner_order_id, owner_shipment_id, slice_shipment_id, amount, currency, fx_rate, usd_amount,
                            expense_date, description, status, approved_by, approved_at, reason, idempotency_key, created_by, cash_box_id)
       VALUES ('adjustment',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [expenseId, e.category_id, e.owner_type, e.owner_order_id, e.owner_shipment_id, e.slice_shipment_id, delta.toString(), e.currency, e.fx_rate, usd.toString(), c.now(),
       `تعديل على مصروف: ${input.reason.trim()}`, auto ? 'approved' : 'pending', auto ? c.actor!.id : null, auto ? c.now() : null, input.reason.trim(), input.idempotencyKey ?? null, c.actor!.id, e.cash_box_id ?? null],
    );
    await audit(c, { action: 'expense.adjust', entityType: 'expenses', entityId: expenseId, after: { adjustmentId: r.rows[0].id, amount: delta.toString() }, reason: input.reason });
    return { id: r.rows[0].id, status: auto ? 'approved' : 'pending' };
  });
}

export interface ExpenseFilters extends PageInput {
  ownerType?: string;
  orderId?: string;
  shipmentId?: string;
  categoryId?: string;
  status?: string;
  q?: string;
  from?: string;
  to?: string;
  sort?: string;
  dir?: string;
}

export async function listExpenses(ctx: Ctx, f: ExpenseFilters = {}) {
  const a = ctx.actor!;
  if (!can(a, 'expenses.view') && !can(a, 'shipments.expenses')) throw forbidden();
  const pg = pageOf(f);
  const w = new Where();
  // order-owned rows follow order visibility; general expenses need expenses.view
  const viewAll = can(a, 'expenses.view');
  if (!viewAll) w.add("e.owner_type = 'shipment'");
  else if (!can(a, 'orders.view_all')) w.add(`(e.owner_type <> 'order' OR o.sales_id = ${w.p(a.id)})`);
  if (f.ownerType) w.add('e.owner_type = ?', f.ownerType);
  if (f.orderId) w.add('e.owner_order_id = ?', f.orderId);
  if (f.shipmentId) {
    const p = w.p(f.shipmentId);
    w.add(`(e.owner_shipment_id = ${p} OR e.slice_shipment_id = ${p})`);
  }
  if (f.categoryId) w.add('e.category_id = ?', f.categoryId);
  if (f.status) w.add('e.status = ?', f.status);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('e.expense_date >= ?', range.lo);
  if (range.hi) w.add('e.expense_date < ?', range.hi);
  if (f.q?.trim()) {
    const t = contains(f.q);
    w.add(`(e.description ILIKE ${w.p(t)} OR e.paid_to ILIKE ${w.p(t)} OR o.ref ILIKE ${w.p(t)} OR s.ref ILIKE ${w.p(t)})`);
  }
  const from = `FROM expenses e JOIN expense_categories cat ON cat.id = e.category_id LEFT JOIN orders o ON o.id = e.owner_order_id
                LEFT JOIN shipments s ON s.id = COALESCE(e.owner_shipment_id, e.slice_shipment_id) LEFT JOIN users u ON u.id = e.created_by LEFT JOIN cash_boxes cb ON cb.id = e.cash_box_id`;
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n ${from} ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { date: 'e.expense_date', amount: 'e.usd_amount', created: 'e.created_at' }, 'e.expense_date');
  const rows = (
    await q.query<any>(
      `SELECT e.id, e.kind, e.adjusts_expense_id, e.owner_type, e.owner_order_id, o.ref AS order_ref, e.owner_shipment_id, e.slice_shipment_id, s.ref AS shipment_ref,
              cat.name_ar AS category, e.category_id, e.amount::text, e.currency, e.fx_rate::text, e.usd_amount::text, e.expense_date, e.paid_to, e.method, e.description, cb.name AS cash_box,
              e.status, e.reason, e.receipt_attachment_id, u.full_name AS created_by_name, e.created_by, e.created_at
         ${from} ${w.sql} ORDER BY ${order}, e.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows;
  return paged(rows, total, pg);
}

export async function listExpenseCategories(ctx: Ctx, includeInactive = false) {
  if (!ctx.actor) throw forbidden();
  return (await reader(ctx).query('SELECT id, key, name_ar, suggested_owner, is_active, deduct_from_commission, sort FROM expense_categories WHERE ($1::boolean OR is_active) ORDER BY sort, name_ar', [includeInactive])).rows;
}

export async function saveExpenseCategory(ctx: Ctx, input: { id?: string; key?: string; name: string; suggestedOwner: 'order' | 'shipment' | 'general'; isActive?: boolean; deductFromCommission?: boolean }) {
  assertCan(ctx, 'settings.manage');
  const name = input.name.trim();
  if (name.length < 2) throw badRequest('INVALID_NAME', 'اسم الفئة قصير جداً');
  return inTx(ctx, async (tx, c) => {
    if (input.id) {
      const before = (await tx.query<any>('SELECT name_ar, suggested_owner, is_active, deduct_from_commission FROM expense_categories WHERE id = $1 FOR UPDATE', [input.id])).rows[0];
      if (!before) throw notFound('فئة المصاريف');
      if ((await tx.query('SELECT 1 FROM expense_categories WHERE lower(name_ar) = lower($1) AND id <> $2', [name, input.id])).rowCount) throw conflict('CATEGORY_EXISTS', 'توجد فئة بنفس الاسم');
      if (before.is_active && input.isActive === false) {
        // the last active category can't be switched off — expenses always need somewhere to go
        const others = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM expense_categories WHERE is_active AND id <> $1', [input.id])).rows[0].n;
        if (!others) throw conflict('LAST_CATEGORY', 'لا يمكن تعطيل آخر فئة مصاريف فعّالة');
      }
      await tx.query('UPDATE expense_categories SET name_ar = $2, suggested_owner = $3, is_active = COALESCE($4, is_active), deduct_from_commission = COALESCE($5, deduct_from_commission) WHERE id = $1', [input.id, name, input.suggestedOwner, input.isActive ?? null, input.deductFromCommission ?? null]);
      await audit(c, { action: 'expense_category.update', entityType: 'expense_categories', entityId: input.id, before, after: { name_ar: name, suggested_owner: input.suggestedOwner, is_active: input.isActive ?? before.is_active, deduct_from_commission: input.deductFromCommission ?? before.deduct_from_commission } });
      return { id: input.id };
    }
    // Arabic names have no Latin slug: such categories get a random key; uniqueness is judged by the NAME people see
    const key = (input.key ?? name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `cat_${randomBytes(4).toString('hex')}`;
    const taken = (await tx.query('SELECT 1 FROM expense_categories WHERE key = $1 OR lower(name_ar) = lower($2)', [key, name])).rowCount;
    if (taken) throw conflict('CATEGORY_EXISTS', 'توجد فئة بنفس الاسم — اختر اسماً مختلفاً');
    const r = await tx.query<{ id: string }>(
      'INSERT INTO expense_categories(key, name_ar, suggested_owner, deduct_from_commission, sort) VALUES ($1,$2,$3,$4,(SELECT COALESCE(MAX(sort),0)+1 FROM expense_categories)) RETURNING id',
      [key, name, input.suggestedOwner, input.deductFromCommission ?? false],
    );
    await audit(c, { action: 'expense_category.create', entityType: 'expense_categories', entityId: r.rows[0].id, after: { key, name_ar: name, suggested_owner: input.suggestedOwner } });
    return { id: r.rows[0].id };
  });
}
