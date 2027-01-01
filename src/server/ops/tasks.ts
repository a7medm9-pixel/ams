import { loadOrderFinance } from '../finance/loaders';
import { assertCan, audit, can, inTx, reader, type Ctx } from '../ctx';
import type { Db, Queryable } from '../db';
import { orderBy, pageOf, paged, Where, isUuid, type PageInput } from '../common';
import { badRequest, conflict, forbidden, notFound } from '../errors';
import { makeCtx } from '../ctx';
import { loadConsentInfo } from '../orders/consent';
import { loadSettings } from '../settings';

/**
 * Smart tasks (spec §12): rules are rows in `task_rules` (editable by management — thresholds, role, priority, on/off).
 * Each rule yields candidates; a task is created ONCE per (rule, entity) via `dedupe_key`, and closed automatically
 * when the cause disappears. A task someone completed or dismissed is not recreated for the same cause.
 */
export const TASK_STATUS_AR = { open: 'مفتوحة', in_progress: 'قيد التنفيذ', done: 'منجزة', dismissed: 'مؤجلة/مهملة' } as const;
export const PRIORITY_AR = { low: 'منخفضة', normal: 'عادية', high: 'عالية', urgent: 'عاجلة' } as const;

interface Candidate {
  entity: string;
  title: string;
  description?: string;
  orderId?: string | null;
  shipmentId?: string | null;
  packageId?: string | null;
  deliveryId?: string | null;
  customerId?: string | null;
  purchaseId?: string | null;
  assigneeId?: string | null;
  dueAt?: Date | null;
}
type Params = Record<string, any>;
type RuleEval = (q: Queryable, p: Params, now: Date) => Promise<Candidate[]>;

const ago = (now: Date, n: number, unit: 'h' | 'd') => new Date(now.getTime() - n * (unit === 'h' ? 3600_000 : 86400_000));
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);

/** Orders whose customer still has to answer on the approval link; `quietSince` leaves out those touched after it. */
async function waitingForCustomer(q: Queryable, quietSince?: Date) {
  const rows = (
    await q.query<{ id: string; ref: string; sales_id: string | null; customer_id: string }>(
      `SELECT o.id, o.ref, o.sales_id, o.customer_id FROM orders o
        WHERE NOT o.is_draft AND o.cancelled_at IS NULL AND o.derived_status NOT IN ('delivered','cancelled')
          AND (o.confirmed_at IS NULL OR EXISTS (SELECT 1 FROM order_consents oc WHERE oc.order_id = o.id)) AND ($1::timestamptz IS NULL OR o.updated_at < $1)`,
      [quietSince ?? null],
    )
  ).rows;
  const info = await loadConsentInfo(q, rows.map((r) => r.id));
  return rows.flatMap((r) => {
    const i = info.get(r.id);
    return i?.needed ? [{ id: r.id, ref: r.ref, salesId: r.sales_id, customerId: r.customer_id, state: i.state, at: i.at, note: i.note, termsHash: i.termsHash }] : [];
  });
}

const RULES: Record<string, RuleEval> = {
  draft_stale: async (q, p, now) =>
    (await q.query<any>('SELECT id, ref, sales_id, customer_id FROM orders WHERE is_draft AND cancelled_at IS NULL AND created_at < $1', [ago(now, num(p.hours, 24), 'h')])).rows.map((o) => ({
      entity: o.id, title: `مسودة الطلب ${o.ref} لم تُؤكَّد`, orderId: o.id, customerId: o.customer_id, assigneeId: o.sales_id,
    })),

  deposit_overdue: async (q, p, now) =>
    (
      await q.query<any>(
        // before confirmation: the order waits for it. After it: the order went on, and nothing was recorded for (the rest of) the deposit;
        // money recorded and not confirmed yet is asked about by its own rule.
        `SELECT o.id, o.ref, o.sales_id, o.customer_id FROM orders o
          WHERE NOT o.is_draft AND o.cancelled_at IS NULL
            AND ((o.derived_status = 'awaiting_deposit' AND o.status_updated_at < $1)
              OR (o.confirmed_at < $1 AND o.derived_status NOT IN ('delivered', 'cancelled')
                  AND o.deposit_required > COALESCE((SELECT SUM(p.credited_amount * p.effect_sign) FROM payments p WHERE p.order_id = o.id AND p.status IN ('approved', 'pending')), 0)))`,
        [ago(now, num(p.hours, 48), 'h')],
      )
    ).rows.map((o) => ({
      entity: o.id, title: `العربون متأخر للطلب ${o.ref}`, orderId: o.id, customerId: o.customer_id, assigneeId: o.sales_id,
    })),

  consent_pending: async (q, p, now) =>
    (await waitingForCustomer(q, ago(now, num(p.hours, 24), 'h'))).filter((o) => o.state !== 'changes').map((o) => ({
      entity: `${o.id}:${o.termsHash.slice(0, 12)}`, title: o.state === 'stale' ? `تغيّر الطلب ${o.ref} بعد موافقة الزبون — أعد إرساله له` : `الطلب ${o.ref} بانتظار موافقة الزبون`,
      orderId: o.id, customerId: o.customerId, assigneeId: o.salesId,
    })),

  consent_changes: async (q) =>
    (await waitingForCustomer(q)).filter((o) => o.state === 'changes').map((o) => ({
      entity: `${o.id}:${o.at}`, title: `الزبون طلب تعديلاً على الطلب ${o.ref}`, description: o.note ?? undefined, orderId: o.id, customerId: o.customerId, assigneeId: o.salesId,
    })),

  ready_to_purchase: async (q, p, now) => {
    const rows = (
      await q.query<any>(
        `SELECT o.id, o.ref, o.customer_id FROM orders o
          WHERE NOT o.is_draft AND o.cancelled_at IS NULL AND o.confirmed_at IS NOT NULL AND o.confirmed_at <= $1
            AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND NOT oi.is_customer_owned
                          AND oi.qty - oi.qty_cancelled - oi.qty_returned > COALESCE((SELECT SUM(pi.qty) FROM purchase_items pi WHERE pi.order_item_id = oi.id AND NOT pi.cancelled), 0))`,
        [ago(now, num(p.hours, 0), 'h')],
      )
    ).rows;
    const consent = await loadConsentInfo(q, rows.map((o) => o.id)); // changed after the customer's approval: buying is blocked, so it is not "ready"
    return rows.filter((o) => !consent.get(o.id)?.needed).map((o) => ({ entity: o.id, title: `الطلب ${o.ref} جاهز للشراء`, orderId: o.id, customerId: o.customer_id }));
  },

  supplier_late: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT p.id, p.ref, s.name AS supplier FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id
          WHERE p.status IN ('ordered','shipped','partially_received') AND p.expected_arrival_at IS NOT NULL AND p.expected_arrival_at < $1`,
        [ago(now, num(p.graceDays, 0), 'd')],
      )
    ).rows.map((r) => ({ entity: r.id, title: `تأخر وصول المشتريات ${r.ref}${r.supplier ? ` من ${r.supplier}` : ''}`, purchaseId: r.id })),

  package_unassigned: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT p.id, p.code FROM packages p
          WHERE p.status = 'origin_received' AND NOT p.needs_matching AND COALESCE(p.received_at, p.created_at) < $1
            AND NOT EXISTS (SELECT 1 FROM shipment_packages sp WHERE sp.package_id = p.id AND sp.active)`,
        [ago(now, num(p.days, 3), 'd')],
      )
    ).rows.map((r) => ({ entity: r.id, title: `الطرد ${r.code} بلا شحنة`, packageId: r.id })),

  package_needs_matching: async (q) =>
    (await q.query<any>("SELECT id, code FROM packages WHERE needs_matching AND status <> 'cancelled'")).rows.map((r) => ({ entity: r.id, title: `الطرد ${r.code} يحتاج مطابقة مع طلب`, packageId: r.id })),

  shipment_eta_passed: async (q, p, now) =>
    (
      await q.query<any>("SELECT id, ref FROM shipments WHERE status IN ('confirmed','departed') AND eta_expected IS NOT NULL AND eta_expected < $1", [ago(now, num(p.graceDays, 1), 'd')])
    ).rows.map((r) => ({ entity: r.id, title: `الشحنة ${r.ref} تجاوزت موعد الوصول المتوقع`, shipmentId: r.id })),

  ready_not_assigned: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT DISTINCT o.id, o.ref, o.customer_id FROM orders o
           JOIN order_items oi ON oi.order_id = o.id JOIN package_items pi ON pi.order_item_id = oi.id JOIN packages pk ON pk.id = pi.package_id
          WHERE NOT o.is_draft AND o.cancelled_at IS NULL AND pk.status IN ('destination_received','ready_for_delivery') AND pk.updated_at < $1
            AND pi.qty - pi.qty_delivered - pi.qty_returned - pi.qty_lost > 0
            AND NOT EXISTS (SELECT 1 FROM delivery_items di JOIN deliveries d ON d.id = di.delivery_id WHERE di.package_id = pk.id AND d.status IN ('assigned','out'))`,
        [ago(now, num(p.hours, 24), 'h')],
      )
    ).rows.map((o) => ({ entity: o.id, title: `الطلب ${o.ref} جاهز للتسليم ولم يُسنَد لمندوب`, orderId: o.id, customerId: o.customer_id })),

  balance_after_delivery: async (q, p, now) => {
    const cand = (
      await q.query<any>("SELECT id, ref, customer_id FROM orders WHERE derived_status = 'delivered' AND payment_status IN ('unpaid','partial') AND delivered_at < $1", [ago(now, num(p.days, 2), 'd')])
    ).rows;
    const fin = await loadOrderFinance(q, cand.map((c) => c.id));
    // money already collected by a courier (pending settlement) is not "owed by the customer": it is tracked by courier_unsettled
    const owed = (id: string) => {
      const f = fin.get(id);
      return f ? f.balance.remaining.minus(f.paidPendingCcy) : null;
    };
    return cand
      .filter((o) => owed(o.id)?.gt(0))
      .map((o) => ({ entity: o.id, title: `رصيد مستحق على الطلب ${o.ref} بعد التسليم (${owed(o.id)!.toFixed(2)} ${fin.get(o.id)!.currency})`, orderId: o.id, customerId: o.customer_id }));
  },

  payment_pending_approval: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT p.id, o.id AS order_id, o.ref FROM payments p JOIN orders o ON o.id = p.order_id
          WHERE p.status = 'pending' AND p.kind <> 'delivery_collection' AND p.confirm_box_id IS NULL AND p.created_at < $1`,
        [ago(now, num(p.hours, 24), 'h')],
      )
    ).rows.map((r) => ({ entity: r.id, title: `دفعة بانتظار الاعتماد على الطلب ${r.ref}`, orderId: r.order_id })),

  // the holder of the box is reminded to answer; once they say it did not arrive, it goes back to whoever recorded it
  box_payment_unconfirmed: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT p.id, p.order_id, o.ref, o.customer_id, trim_scale(p.amount)::text AS amount, p.currency, p.box_problem_note, p.created_by, b.holder_id, h.full_name AS holder
           FROM payments p JOIN orders o ON o.id = p.order_id JOIN cash_boxes b ON b.id = p.confirm_box_id LEFT JOIN users h ON h.id = b.holder_id
          WHERE p.status = 'pending' AND (p.box_problem_at IS NOT NULL OR p.created_at < $1)`,
        [ago(now, num(p.hours, 24), 'h')],
      )
    ).rows.map((r) =>
      r.box_problem_note
        ? { entity: `${r.id}:problem`, assigneeId: r.created_by, title: `${r.holder ?? 'حامل الصندوق'} لم يؤكّد استلام دفعة الطلب ${r.ref} (${r.amount} ${r.currency})`, description: r.box_problem_note, orderId: r.order_id, customerId: r.customer_id }
        : { entity: `${r.id}:pending`, assigneeId: r.holder_id, title: `هل وصلتك دفعة الطلب ${r.ref} (${r.amount} ${r.currency})؟`, description: 'افتح «الصندوق» واضغط «استلمت المبلغ» أو «لم أستلمه».' }),

  courier_unsettled: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT p.received_by AS courier_id, u.full_name, MIN(p.paid_at) AS oldest
           FROM payments p JOIN users u ON u.id = p.received_by
          WHERE p.kind = 'delivery_collection' AND p.entry_kind = 'payment' AND p.status IN ('pending','approved') AND p.reversed_at IS NULL AND p.paid_at < $1
            AND p.amount > COALESCE((SELECT SUM(si.amount) FROM settlement_items si JOIN settlements s ON s.id = si.settlement_id WHERE si.payment_id = p.id AND s.status = 'posted'), 0)
          GROUP BY p.received_by, u.full_name`,
        [ago(now, num(p.days, 2), 'd')],
      )
    ).rows.map((r) => ({ entity: r.courier_id, title: `مبالغ محصّلة لدى المندوب ${r.full_name} لم تُسوَّ`, description: 'راجع المالية ← تسويات المندوبين' })),

  cash_send_unconfirmed: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT s.id, s.ref, s.status, trim_scale(s.amount)::text AS amount, s.currency, s.answer_note, s.sent_by, h.full_name AS holder
           FROM cash_sends s JOIN users h ON h.id = s.holder_id
          WHERE s.status = 'problem' OR (s.status = 'pending' AND s.sent_at < $1)`,
        [ago(now, num(p.hours, 24), 'h')],
      )
    ).rows.map((r) => ({
      entity: `${r.id}:${r.status}`, assigneeId: r.sent_by,
      title: r.status === 'problem' ? `${r.holder} أبلغ عن مشكلة في المبلغ المرسل (${r.amount} ${r.currency})` : `${r.holder} لم يؤكّد استلام ${r.amount} ${r.currency}`,
      description: r.status === 'problem' ? `${r.answer_note} — ${r.ref}` : `راجع الصندوق ← ${r.ref}`,
    })),

  shipment_unclosed: async (q, p, now) =>
    (
      await q.query<any>("SELECT id, ref FROM shipments WHERE status = 'received' AND financial_status = 'open' AND COALESCE(received_at, arrived_at, updated_at) < $1", [ago(now, num(p.days, 7), 'd')])
    ).rows.map((r) => ({ entity: r.id, title: `الشحنة ${r.ref} مستلمة ولم تُغلق ماليًا`, shipmentId: r.id })),

  open_exception: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT x.id, x.type, o.id AS order_id, o.ref, o.sales_id, o.customer_id FROM exceptions x JOIN orders o ON o.id = x.order_id
          WHERE x.status = 'open' AND x.created_at < $1`,
        [ago(now, num(p.hours, 24), 'h')],
      )
    ).rows.map((r) => ({ entity: r.id, title: `حالة استثنائية مفتوحة على الطلب ${r.ref}`, orderId: r.order_id, customerId: r.customer_id, assigneeId: r.sales_id })),

  failed_delivery: async (q) =>
    (
      await q.query<any>("SELECT d.id, d.ref, d.customer_id FROM deliveries d WHERE d.status = 'failed'")
    ).rows.map((r) => ({ entity: r.id, title: `فشلت محاولة التسليم ${r.ref} وتحتاج إعادة جدولة`, deliveryId: r.id, customerId: r.customer_id })),

  feedback_request: async (q, p, now) =>
    (
      await q.query<any>(
        `SELECT o.id, o.ref, o.sales_id, o.customer_id FROM orders o JOIN feedback f ON f.order_id = o.id
          WHERE o.derived_status = 'delivered' AND o.delivered_at < $1 AND f.submitted_at IS NULL AND f.expires_at > now()
            AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.order_id = o.id AND n.template_key = 'delivered' AND n.status IN ('sent','delivered','read'))`,
        [ago(now, num(p.days, 1), 'd')],
      )
    ).rows.map((r) => ({ entity: r.id, title: `أرسل رابط التقييم للعميل — الطلب ${r.ref}`, orderId: r.id, customerId: r.customer_id, assigneeId: r.sales_id })),
};

export const RULE_KEYS = Object.keys(RULES);

export interface RuleRunStats {
  created: number;
  closed: number;
  byRule: Record<string, { candidates: number; created: number; closed: number }>;
}

/** Evaluates every enabled rule. System-level (no actor): called by the worker and the "run now" action. */
export async function runTaskRules(db: Db, now = new Date()): Promise<RuleRunStats> {
  return db.tx(async (tx) => {
    const rules = (await tx.query<any>('SELECT key, name_ar, enabled, params, assignee_role, priority FROM task_rules ORDER BY key')).rows;
    // an automatic task is due a configurable time after it is detected (by priority) — not "now", which would make every one overdue at birth
    const cfg = await loadSettings(tx);
    const dueHours: Record<string, number> = {
      urgent: cfg.get<number>('tasks.due_hours_urgent'), high: cfg.get<number>('tasks.due_hours_high'),
      normal: cfg.get<number>('tasks.due_hours_normal'), low: cfg.get<number>('tasks.due_hours_low'),
    };
    const stats: RuleRunStats = { created: 0, closed: 0, byRule: {} };
    for (const rule of rules) {
      const ev = RULES[rule.key];
      if (!ev) continue;
      const cands = rule.enabled ? await ev(tx, rule.params ?? {}, now) : [];
      const keys = cands.map((c) => `${rule.key}:${c.entity}`);
      let created = 0;
      for (const c of cands) {
        const r = await tx.query<{ id: string }>(
          `INSERT INTO tasks(title, description, kind, rule_key, dedupe_key, priority, due_at, assignee_id, assignee_role, order_id, shipment_id, package_id, delivery_id, customer_id, purchase_id)
           VALUES ($1,$2,'auto',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
          [c.title, c.description ?? null, rule.key, `${rule.key}:${c.entity}`, rule.priority, c.dueAt ?? new Date(now.getTime() + (dueHours[rule.priority] ?? 24) * 3600_000), c.assigneeId ?? null, rule.assignee_role, c.orderId ?? null, c.shipmentId ?? null, c.packageId ?? null, c.deliveryId ?? null, c.customerId ?? null, c.purchaseId ?? null],
        );
        if (r.rows[0]) {
          created++;
          await tx.query("INSERT INTO task_events(task_id, action, note) VALUES ($1,'created',$2)", [r.rows[0].id, `قاعدة: ${rule.name_ar}`]);
        }
      }
      // the cause is gone → close automatically (also when the rule was switched off)
      const closed = await tx.query<{ id: string }>(
        `UPDATE tasks SET status = 'done', auto_closed = true, completed_at = $3, resolution_note = 'زال السبب تلقائياً', updated_at = now()
          WHERE rule_key = $1 AND kind = 'auto' AND status IN ('open','in_progress') AND NOT (dedupe_key = ANY($2::text[])) RETURNING id`,
        [rule.key, keys, now],
      );
      for (const t of closed.rows) await tx.query("INSERT INTO task_events(task_id, action, note) VALUES ($1,'auto_closed','زال السبب')", [t.id]);
      stats.created += created;
      stats.closed += closed.rows.length;
      stats.byRule[rule.key] = { candidates: cands.length, created, closed: closed.rows.length };
    }
    return stats;
  });
}

/** Rules are cheap, but a throttle keeps page loads fast: re-evaluates at most every `minSeconds`. */
export async function ensureFreshTasks(db: Db, minSeconds = 120, now = new Date()) {
  const last = (await db.query<{ value: string }>("SELECT value::text AS value FROM settings WHERE key = '_tasks.last_run'")).rows[0];
  const t = last ? Number(JSON.parse(last.value)) : 0;
  if (now.getTime() - t < minSeconds * 1000) return null;
  await db.query(`INSERT INTO settings(key, value) VALUES ('_tasks.last_run', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(now.getTime())]);
  return runTaskRules(db, now);
}

export async function runRulesNow(ctx: Ctx) {
  assertCan(ctx, 'tasks.manage');
  const stats = await runTaskRules(ctx.db, ctx.now());
  return stats;
}

// ───────────────────────────────────────── listing & actions ─────────────────────────────────────────
export interface TaskFilters extends PageInput {
  status?: string; // open | in_progress | done | dismissed | active
  scope?: 'mine' | 'all';
  priority?: string;
  orderId?: string;
  ruleKey?: string;
  overdue?: boolean;
  includeSnoozed?: boolean;
  sort?: string;
  dir?: string;
}

const taskSelect = `SELECT t.id, t.title, t.description, t.kind, t.rule_key, t.status, t.priority, t.due_at, t.assignee_id, au.full_name AS assignee_name, t.assignee_role,
        t.order_id, o.ref AS order_ref, t.shipment_id, s.ref AS shipment_ref, t.package_id, pk.code AS package_code, t.delivery_id, dl.ref AS delivery_ref,
        t.customer_id, t.purchase_id, pu.ref AS purchase_ref, t.snoozed_until, t.completed_at, t.auto_closed, t.resolution_note, t.created_at
   FROM tasks t LEFT JOIN users au ON au.id = t.assignee_id LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN shipments s ON s.id = t.shipment_id
        LEFT JOIN packages pk ON pk.id = t.package_id LEFT JOIN deliveries dl ON dl.id = t.delivery_id LEFT JOIN purchases pu ON pu.id = t.purchase_id`;

async function myRoles(q: Queryable, userId: string) {
  return (await q.query<{ key: string }>('SELECT r.key FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = $1', [userId])).rows.map((r) => r.key);
}

export async function listTasks(ctx: Ctx, f: TaskFilters = {}) {
  const a = ctx.actor;
  if (!a || !(can(a, 'tasks.view_own') || can(a, 'tasks.view_all') || can(a, 'tasks.manage'))) throw forbidden();
  const seeAll = (can(a, 'tasks.view_all') || can(a, 'tasks.manage')) && f.scope !== 'mine';
  const q = reader(ctx);
  const pg = pageOf(f);
  const w = new Where();
  if (!seeAll) {
    const roles = await myRoles(q, a.id);
    w.add('(t.assignee_id = ? OR (t.assignee_id IS NULL AND t.assignee_role = ANY(?::text[])))', a.id, roles);
  }
  if (f.status === 'active') w.add("t.status IN ('open','in_progress')");
  else if (f.status) w.add('t.status = ?', f.status);
  if (f.priority) w.add('t.priority = ?', f.priority);
  if (f.orderId) w.add('t.order_id = ?', f.orderId);
  if (f.ruleKey) w.add('t.rule_key = ?', f.ruleKey);
  if (f.overdue) w.add("t.status IN ('open','in_progress') AND t.due_at < ?", ctx.now());
  if (!f.includeSnoozed) w.add('(t.snoozed_until IS NULL OR t.snoozed_until <= ?)', ctx.now());
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM tasks t ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { due: 't.due_at', created: 't.created_at' }, 't.due_at');
  const rows = (
    await q.query<any>(
      `${taskSelect} ${w.sql} ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, ${order}, t.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      w.params,
    )
  ).rows.map((t) => ({ ...t, statusLabel: TASK_STATUS_AR[t.status as keyof typeof TASK_STATUS_AR], priorityLabel: PRIORITY_AR[t.priority as keyof typeof PRIORITY_AR], overdue: ['open', 'in_progress'].includes(t.status) && t.due_at && new Date(t.due_at) < ctx.now() }));
  return paged(rows, total, pg);
}

/** Counts used by dashboards: open / overdue tasks visible to the actor. */
export async function taskCounts(ctx: Ctx) {
  const l = await listTasks(ctx, { status: 'active', pageSize: 1 });
  const o = await listTasks(ctx, { status: 'active', overdue: true, pageSize: 1 });
  return { open: l.total, overdue: o.total };
}

async function loadMine(ctx: Ctx, tx: Queryable, id: string) {
  if (!isUuid(id)) throw notFound('المهمة');
  const a = ctx.actor!;
  const t = (await tx.query<any>('SELECT * FROM tasks WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!t) throw notFound('المهمة');
  const manage = can(a, 'tasks.manage') || can(a, 'tasks.view_all');
  if (!manage) {
    const roles = await myRoles(tx, a.id);
    const mine = t.assignee_id === a.id || (t.assignee_id === null && t.assignee_role && roles.includes(t.assignee_role));
    if (!mine) throw notFound('المهمة');
  }
  return t;
}

const need = (ctx: Ctx) => {
  const a = ctx.actor;
  if (!a || !(can(a, 'tasks.view_own') || can(a, 'tasks.manage'))) throw forbidden();
  return a;
};

async function setStatus(ctx: Ctx, id: string, status: 'in_progress' | 'done' | 'dismissed' | 'open', note?: string | null) {
  need(ctx);
  return inTx(ctx, async (tx, c) => {
    const t = await loadMine(c, tx, id);
    if (t.status === status) return { id, status, alreadyApplied: true };
    if (['done', 'dismissed'].includes(t.status) && status !== 'open') throw conflict('INVALID_STATE', 'المهمة مغلقة');
    await tx.query(
      `UPDATE tasks SET status = $2::text,
              completed_at = CASE WHEN $2::text IN ('done','dismissed') THEN $3::timestamptz ELSE NULL END,
              completed_by = CASE WHEN $2::text IN ('done','dismissed') THEN $4::uuid ELSE NULL END,
              resolution_note = COALESCE($5::text, resolution_note),
              assignee_id = COALESCE(assignee_id, CASE WHEN $2::text = 'in_progress' THEN $4::uuid ELSE NULL END), updated_at = now() WHERE id = $1`,
      [id, status, c.now(), c.actor!.id, note?.trim() || null],
    );
    await tx.query('INSERT INTO task_events(task_id, actor_id, action, note) VALUES ($1,$2,$3,$4)', [id, c.actor!.id, status, note?.trim() || null]);
    return { id, status, alreadyApplied: false };
  });
}
export const startTask = (ctx: Ctx, id: string) => setStatus(ctx, id, 'in_progress');
export const completeTask = (ctx: Ctx, id: string, note?: string | null) => setStatus(ctx, id, 'done', note);
export async function dismissTask(ctx: Ctx, id: string, reason: string) {
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإهمال مطلوب');
  return setStatus(ctx, id, 'dismissed', reason);
}
export const reopenTask = (ctx: Ctx, id: string) => setStatus(ctx, id, 'open');

/** Postponing needs a reason and a new date (spec §12); the task reappears when the date arrives. */
export async function snoozeTask(ctx: Ctx, id: string, until: Date | string, reason: string) {
  need(ctx);
  const d = new Date(until);
  if (Number.isNaN(d.getTime()) || d.getTime() <= ctx.now().getTime()) throw badRequest('INVALID_DATE', 'اختر موعداً مستقبلياً');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب التأجيل مطلوب');
  return inTx(ctx, async (tx, c) => {
    await loadMine(c, tx, id);
    await tx.query('UPDATE tasks SET snoozed_until = $2, due_at = $2, updated_at = now() WHERE id = $1', [id, d]);
    await tx.query("INSERT INTO task_events(task_id, actor_id, action, note, data) VALUES ($1,$2,'snoozed',$3,$4::jsonb)", [id, c.actor!.id, reason.trim(), JSON.stringify({ until: d.toISOString() })]);
    return { id, snoozedUntil: d.toISOString() };
  });
}

export interface CreateTaskInput {
  title: string;
  description?: string | null;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  dueAt?: Date | string | null;
  assigneeId?: string | null;
  assigneeRole?: string | null;
  orderId?: string | null;
  shipmentId?: string | null;
  customerId?: string | null;
}
export async function createTask(ctx: Ctx, input: CreateTaskInput) {
  assertCan(ctx, 'tasks.manage');
  if (!input.title?.trim()) throw badRequest('TITLE_REQUIRED', 'عنوان المهمة مطلوب');
  if (!input.assigneeId && !input.assigneeRole) throw badRequest('ASSIGNEE_REQUIRED', 'حدّد موظفاً أو دوراً مسؤولاً');
  return inTx(ctx, async (tx, c) => {
    const r = await tx.query<{ id: string }>(
      `INSERT INTO tasks(title, description, kind, priority, due_at, assignee_id, assignee_role, order_id, shipment_id, customer_id, created_by)
       VALUES ($1,$2,'manual',$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [input.title.trim(), input.description?.trim() || null, input.priority ?? 'normal', input.dueAt ? new Date(input.dueAt) : null, input.assigneeId ?? null, input.assigneeRole ?? null, input.orderId ?? null, input.shipmentId ?? null, input.customerId ?? null, c.actor!.id],
    );
    await tx.query("INSERT INTO task_events(task_id, actor_id, action) VALUES ($1,$2,'created')", [r.rows[0].id, c.actor!.id]);
    return { id: r.rows[0].id };
  });
}

export async function assignTask(ctx: Ctx, id: string, assigneeId: string | null, role?: string | null) {
  assertCan(ctx, 'tasks.manage');
  return inTx(ctx, async (tx, c) => {
    await loadMine(c, tx, id);
    await tx.query('UPDATE tasks SET assignee_id = $2, assignee_role = COALESCE($3, assignee_role), updated_at = now() WHERE id = $1', [id, assigneeId, role ?? null]);
    await tx.query("INSERT INTO task_events(task_id, actor_id, action, data) VALUES ($1,$2,'assigned',$3::jsonb)", [id, c.actor!.id, JSON.stringify({ assigneeId, role })]);
    return { id };
  });
}

export async function getTaskEvents(ctx: Ctx, id: string) {
  need(ctx);
  await loadMine(ctx, reader(ctx), id);
  return (await reader(ctx).query<any>('SELECT e.at, e.action, e.note, e.data, u.full_name AS actor_name FROM task_events e LEFT JOIN users u ON u.id = e.actor_id WHERE e.task_id = $1 ORDER BY e.at, e.id', [id])).rows;
}

// ───────────────────────────────────────── rule administration ─────────────────────────────────────────
export async function listRules(ctx: Ctx) {
  assertCan(ctx, ['tasks.manage', 'settings.manage']);
  return (await reader(ctx).query<any>('SELECT key, name_ar, description, enabled, params, assignee_role, priority, updated_at FROM task_rules ORDER BY key')).rows;
}

export async function updateRule(ctx: Ctx, key: string, patch: { enabled?: boolean; params?: Record<string, number>; assigneeRole?: string | null; priority?: 'low' | 'normal' | 'high' | 'urgent' }) {
  assertCan(ctx, ['tasks.manage', 'settings.manage']);
  if (!RULES[key]) throw notFound('القاعدة');
  if (patch.params) {
    for (const [k, v] of Object.entries(patch.params)) if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 3650) throw badRequest('INVALID_PARAM', `قيمة غير صالحة للمعامل ${k}`);
  }
  return inTx(ctx, async (tx, c) => {
    const before = (await tx.query<any>('SELECT * FROM task_rules WHERE key = $1 FOR UPDATE', [key])).rows[0];
    if (!before) throw notFound('القاعدة');
    await tx.query(
      `UPDATE task_rules SET enabled = COALESCE($2, enabled), params = COALESCE($3::jsonb, params), assignee_role = CASE WHEN $4::boolean THEN $5 ELSE assignee_role END,
              priority = COALESCE($6, priority), updated_at = now(), updated_by = $7 WHERE key = $1`,
      [key, patch.enabled ?? null, patch.params ? JSON.stringify(patch.params) : null, patch.assigneeRole !== undefined, patch.assigneeRole ?? null, patch.priority ?? null, c.actor!.id],
    );
    await audit(c, { action: 'task_rule.update', entityType: 'task_rules', entityId: key, before: { enabled: before.enabled, params: before.params }, after: patch });
    return { key };
  });
}

export { makeCtx };
