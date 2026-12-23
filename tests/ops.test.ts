import { beforeAll, describe, expect, it } from 'vitest';
import { createOrder } from '@/server/orders/service';
import { createDelivery, recordOutcome, rescheduleDelivery, getDelivery } from '@/server/logistics/deliveries';
import { createSettlement, openCollections } from '@/server/finance/settlements';
import { setSetting } from '@/server/settings';
import {
  assignTask, completeTask, createTask, dismissTask, ensureFreshTasks, getTaskEvents, listRules, listTasks, reopenTask, runRulesNow, runTaskRules, snoozeTask, startTask, taskCounts, updateRule,
} from '@/server/ops/tasks';
import { listExceptions, openException, reopenException, resolveException } from '@/server/ops/exceptions';
import {
  cancelNotification, confirmSent, listNotifications, listTemplates, prepareNotification, processQueue, processTrackingEvents, renderTemplate, retryNotification, setWhatsAppProvider,
  cloudApiProvider, updateTemplate, waLink, whatsappStatus, type WhatsAppProvider,
} from '@/server/ops/notifications';
import { ctxOf, world, type World } from './helpers';
import { buy, deliverFully, mkOrder, mkSupplier, receive, shipAndReceive } from './flow-helpers';

let w: World;
let supplier: string;

beforeAll(async () => {
  w = await world();
  supplier = await mkSupplier(w);
}, 60_000);

const later = (hours: number) => new Date(Date.now() + hours * 3600_000 + 60_000);
const one = async (sql: string, p: unknown[] = []) => (await w.db.query<any>(sql, p)).rows[0];
const all = async (sql: string, p: unknown[] = []) => (await w.db.query<any>(sql, p)).rows;
const taskBy = (key: string) => one('SELECT * FROM tasks WHERE dedupe_key = $1', [key]);
const idsOf = (page: { rows: { id: string }[] }) => page.rows.map((r) => r.id);
let phoneSeq = 0;
const phone = () => `+9639441${String(10000 + ++phoneSeq)}`;
const ctxAt = (userId: string, now: Date) => ctxOf(w.db, userId, { now: () => now });

async function awaitingDepositOrder(by = w.sales) {
  const o = await createOrder(by, {
    newCustomer: { fullName: 'عميل عربون', phone: phone() },
    serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '30',
    governorate: 'دمشق', address: 'المزة', items: [{ name: 'سماعة', qty: 1, sellUnitPrice: '100', sitePrice: '60' }], submit: true,
  });
  return o;
}

describe('smart tasks — creation, de-duplication, automatic closing', () => {
  it('ready_to_purchase: one task per order, never duplicated, closed automatically once purchased', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '50' }] });
    const key = `ready_to_purchase:${o.orderId}`;
    const s1 = await runTaskRules(w.db, later(0));
    expect(s1.byRule.ready_to_purchase.created).toBeGreaterThanOrEqual(1);
    const t = await taskBy(key);
    expect(t).toMatchObject({ status: 'open', kind: 'auto', assignee_role: 'purchasing', priority: 'high', order_id: o.orderId, rule_key: 'ready_to_purchase' });

    // running again (or concurrently from several workers) never duplicates
    const s2 = await runTaskRules(w.db, later(0));
    expect(s2.created).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM tasks WHERE dedupe_key = $1', [key])).n).toBe(1);

    // visible to the purchasing role, not to sales
    expect(idsOf(await listTasks(w.purchasing, { status: 'active', pageSize: 200 }))).toContain(t.id);
    expect(idsOf(await listTasks(w.sales, { status: 'active', pageSize: 200 }))).not.toContain(t.id);

    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '20' }]);
    const s3 = await runTaskRules(w.db, later(0));
    expect(s3.byRule.ready_to_purchase.closed).toBeGreaterThanOrEqual(1);
    expect(await taskBy(key)).toMatchObject({ status: 'done', auto_closed: true });
    expect((await getTaskEvents(w.admin, t.id)).map((e: any) => e.action)).toEqual(['created', 'auto_closed']);

    // the cause is gone, so nothing is recreated
    await runTaskRules(w.db, later(1));
    expect((await one('SELECT count(*)::int AS n FROM tasks WHERE dedupe_key = $1', [key])).n).toBe(1);
  });

  it('an automatic task is due a configurable time after detection (by priority), so it is not overdue at birth', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '40' }] });
    const now = later(0);
    await runTaskRules(w.db, now);
    const t = await taskBy(`ready_to_purchase:${o.orderId}`);
    expect(t.priority).toBe('high');
    // default: 24h for "high"
    expect(new Date(t.due_at).getTime() - now.getTime()).toBe(24 * 3600_000);
    const mine = await listTasks(w.purchasing, { status: 'active', pageSize: 200 });
    expect(mine.rows.find((r: any) => r.id === t.id)).toMatchObject({ overdue: false });
    // the policy is editable without touching code
    await setSetting(w.admin, 'tasks.due_hours_high', 6, 'اختبار');
    const o2 = await mkOrder(w, { items: [{ qty: 1, sell: '41' }] });
    await runTaskRules(w.db, now);
    const t2 = await taskBy(`ready_to_purchase:${o2.orderId}`);
    expect(new Date(t2.due_at).getTime() - now.getTime()).toBe(6 * 3600_000);
    await setSetting(w.admin, 'tasks.due_hours_high', 24, 'إعادة');
    // once the grace period has passed it is reported as overdue
    const lateList = await listTasks(await ctxAt(w.ids.purchasing, later(30)), { status: 'active', pageSize: 200 });
    expect(lateList.rows.find((r: any) => r.id === t.id)).toMatchObject({ overdue: true });
  });

  it('deposit_overdue waits for the configured delay, is assigned to the order owner, and a dismissed task is not recreated while the cause persists', async () => {
    const o = await awaitingDepositOrder();
    expect((await one('SELECT derived_status FROM orders WHERE id = $1', [o.id])).derived_status).toBe('awaiting_deposit');
    const key = `deposit_overdue:${o.id}`;

    await runTaskRules(w.db, later(1)); // 1h < 48h → nothing yet
    expect(await taskBy(key)).toBeUndefined();

    await runTaskRules(w.db, later(49));
    const t = await taskBy(key);
    expect(t).toMatchObject({ status: 'open', assignee_id: w.ids.sales, priority: 'high', order_id: o.id });

    // other sales staff cannot see or touch it (IDOR)
    expect(idsOf(await listTasks(w.sales2, { status: 'active', pageSize: 200 }))).not.toContain(t.id);
    await expect(completeTask(w.sales2, t.id)).rejects.toMatchObject({ status: 404 });
    // the owner sees it
    expect(idsOf(await listTasks(w.sales, { status: 'active', pageSize: 200 }))).toContain(t.id);

    await expect(dismissTask(w.sales, t.id, '  ')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    expect(await dismissTask(w.sales, t.id, 'العميل سيدفع الأسبوع القادم')).toMatchObject({ status: 'dismissed' });

    await runTaskRules(w.db, later(100)); // cause still there → no new task
    expect(await all('SELECT status FROM tasks WHERE dedupe_key = $1', [key])).toEqual([{ status: 'dismissed' }]);
    // closed tasks cannot be started again, only re-opened explicitly
    await expect(startTask(w.sales, t.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect((await reopenTask(w.sales, t.id)).status).toBe('open');
  });

  it('draft_stale uses the editable threshold: changing the rule parameter changes the outcome without any code change', async () => {
    const d = await createOrder(w.sales, {
      newCustomer: { fullName: 'مسودة', phone: phone() }, serviceType: 'retail', purchaseCountry: 'AE', shippingMethod: 'fast', currency: 'USD', depositRequired: '0',
      governorate: 'دمشق', address: 'x', items: [{ name: 'منتج', qty: 1, sellUnitPrice: '10', sitePrice: '6' }], submit: false,
    });
    const key = `draft_stale:${d.id}`;
    await runTaskRules(w.db, later(23));
    expect(await taskBy(key)).toBeUndefined();
    await runTaskRules(w.db, later(25));
    expect((await taskBy(key)).status).toBe('open');

    await expect(updateRule(w.sales, 'draft_stale', { params: { hours: 100 } })).rejects.toMatchObject({ status: 403 });
    await expect(updateRule(w.admin, 'draft_stale', { params: { hours: -5 } })).rejects.toMatchObject({ code: 'INVALID_PARAM' });
    await expect(updateRule(w.admin, 'draft_stale', { params: { hours: 'x' as any } })).rejects.toMatchObject({ code: 'INVALID_PARAM' });
    await expect(updateRule(w.admin, 'no_such_rule', { enabled: false })).rejects.toMatchObject({ status: 404 });

    await updateRule(w.admin, 'draft_stale', { params: { hours: 100 } });
    const s = await runTaskRules(w.db, later(25));
    expect(s.byRule.draft_stale.closed).toBeGreaterThanOrEqual(1);
    expect(await taskBy(key)).toMatchObject({ status: 'done', auto_closed: true });
    expect(await one("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'task_rule.update' AND entity_id = 'draft_stale'")).toMatchObject({ n: 1 });

    // switching the rule off closes what it opened and stops creating
    await updateRule(w.admin, 'draft_stale', { params: { hours: 1 }, enabled: true });
    await runTaskRules(w.db, later(25));
    expect((await taskBy(key)).status).toBe('done'); // closed tasks are not reopened by the engine
    await updateRule(w.admin, 'draft_stale', { enabled: false });
    expect((await runTaskRules(w.db, later(30))).byRule.draft_stale.candidates).toBe(0);
    await updateRule(w.admin, 'draft_stale', { enabled: true, params: { hours: 24 } });
    const rules = await listRules(w.admin);
    expect(rules.length).toBe(17);
    expect(rules.find((r: any) => r.key === 'draft_stale')).toMatchObject({ enabled: true, params: { hours: 24 } });
  });

  it('failed deliveries create a logistics task which closes when the trip is rescheduled', async () => {
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '40' }] });
    await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '20' }]);
    const pk = await receive(w, w.wh.ae, [{ itemId: o.itemIds[0], qty: 1 }]);
    await shipAndReceive(w, { origin: 'AE', packageIds: [pk.id], originWh: w.wh.ae });
    const d = await createDelivery(w.logistics, { courierId: w.ids.courier, items: [{ packageId: pk.id, orderItemId: o.itemIds[0], qty: 1 }] });
    const di = (await getDelivery(w.logistics, d.id)).items[0];
    await recordOutcome(w.courier, d.id, { items: [{ deliveryItemId: di.id, delivered: 0 }], reason: 'لا أحد في المنزل', nextAttemptAt: new Date(Date.now() + 86400_000) });

    await runTaskRules(w.db, later(0));
    const key = `failed_delivery:${d.id}`;
    expect(await taskBy(key)).toMatchObject({ status: 'open', assignee_role: 'logistics', delivery_id: d.id });
    expect(idsOf(await listTasks(w.logistics, { status: 'active', pageSize: 200 }))).toContain((await taskBy(key)).id);

    await rescheduleDelivery(w.logistics, d.id, { courierId: w.ids.courier, scheduledFor: new Date(Date.now() + 2 * 86400_000) });
    await runTaskRules(w.db, later(0));
    expect(await taskBy(key)).toMatchObject({ status: 'done', auto_closed: true });
  });

  it('courier_unsettled follows the real outstanding cash of the courier, not a status flag', async () => {
    const x = await deliverFully(w, { sell: '60', cost: '30', supplierId: supplier, collect: '60' });
    await runTaskRules(w.db, later(24)); // 1 day < 2 days
    expect(await taskBy(`courier_unsettled:${w.ids.courier}`)).toBeUndefined();
    await runTaskRules(w.db, later(24 * 3));
    const t = await taskBy(`courier_unsettled:${w.ids.courier}`);
    expect(t).toMatchObject({ status: 'open', assignee_role: 'accountant', priority: 'high' });
    expect(idsOf(await listTasks(w.accountant, { status: 'active', pageSize: 200 }))).toContain(t.id);

    const open = await openCollections(w.accountant, w.ids.courier);
    const mine = open.find((c: any) => c.order_id === x.orderId)!;
    // settle everything this courier holds (other tests may have left more collections) → task closes
    await createSettlement(w.accountant, { courierId: w.ids.courier, items: open.map((c: any) => ({ paymentId: c.id, amount: c.open_amount })) });
    expect(mine).toBeTruthy();
    await runTaskRules(w.db, later(24 * 3));
    expect(await taskBy(`courier_unsettled:${w.ids.courier}`)).toMatchObject({ status: 'done', auto_closed: true });
  });

  it('balance_after_delivery flags delivered orders that still owe money — cash already held by a courier does not count as owed', async () => {
    // 80 sold, 20 deposit, nothing collected on delivery → 60 really owed
    const owing = await deliverFully(w, { sell: '80', cost: '30', supplierId: supplier, deposit: '20' });
    // 80 sold, 20 deposit, the courier collected the remaining 60 (still in his hands) → nothing owed by the customer
    const collected = await deliverFully(w, { sell: '80', cost: '30', supplierId: supplier, deposit: '20', collect: '60' });
    await runTaskRules(w.db, later(24)); // 1 day < 2 days
    expect(await taskBy(`balance_after_delivery:${owing.orderId}`)).toBeUndefined();
    await runTaskRules(w.db, later(24 * 3));
    const t = await taskBy(`balance_after_delivery:${owing.orderId}`);
    expect(t).toMatchObject({ status: 'open', assignee_role: 'accountant', priority: 'high', order_id: owing.orderId });
    expect(t.title).toContain('60.00 USD');
    expect(await taskBy(`balance_after_delivery:${collected.orderId}`)).toBeUndefined();
  });
});

describe('tasks — snooze, manual tasks, permissions, counters', () => {
  it('snoozing requires a future date and a reason; the task reappears when the date arrives', async () => {
    const { id } = await createTask(w.admin, { title: 'اتصل بالمورد', assigneeId: w.ids.sales, dueAt: new Date(Date.now() - 3600_000), priority: 'high' });
    await expect(snoozeTask(w.sales, id, new Date(Date.now() - 1000), 'x')).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(snoozeTask(w.sales, id, 'not-a-date', 'x')).rejects.toMatchObject({ code: 'INVALID_DATE' });
    await expect(snoozeTask(w.sales, id, later(48), '')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await expect(snoozeTask(w.sales2, id, later(48), 'محاولة')).rejects.toMatchObject({ status: 404 });

    const until = later(48);
    await snoozeTask(w.sales, id, until, 'بانتظار رد المورد');
    expect(idsOf(await listTasks(w.sales, { status: 'active', pageSize: 200 }))).not.toContain(id);
    expect(idsOf(await listTasks(w.sales, { status: 'active', includeSnoozed: true, pageSize: 200 }))).toContain(id);
    const afterDate = await ctxAt(w.ids.sales, new Date(until.getTime() + 1000));
    expect(idsOf(await listTasks(afterDate, { status: 'active', pageSize: 200 }))).toContain(id);
    const ev = (await getTaskEvents(w.admin, id)).find((e: any) => e.action === 'snoozed');
    expect(ev.note).toBe('بانتظار رد المورد');
    expect(ev.data.until).toBe(until.toISOString());
  });

  it('manual tasks: only managers create/assign; the assignee works them; role tasks reach the right role only', async () => {
    await expect(createTask(w.sales, { title: 'x', assigneeId: w.ids.sales })).rejects.toMatchObject({ status: 403 });
    await expect(createTask(w.admin, { title: ' ', assigneeId: w.ids.sales })).rejects.toMatchObject({ code: 'TITLE_REQUIRED' });
    await expect(createTask(w.admin, { title: 'بدون مسؤول' })).rejects.toMatchObject({ code: 'ASSIGNEE_REQUIRED' });

    const personal = await createTask(w.admin, { title: 'راجع عرض سعر', assigneeId: w.ids.sales });
    const forRole = await createTask(w.admin, { title: 'جرد المستودع', assigneeRole: 'warehouse', priority: 'urgent' });
    expect(idsOf(await listTasks(w.sales, { status: 'active', pageSize: 200 }))).toContain(personal.id);
    expect(idsOf(await listTasks(w.sales2, { status: 'active', pageSize: 200 }))).not.toContain(personal.id);
    expect(idsOf(await listTasks(w.warehouse, { status: 'active', pageSize: 200 }))).toContain(forRole.id);
    for (const other of [w.purchasing, w.logistics, w.sales, w.accountant]) expect(idsOf(await listTasks(other, { status: 'active', pageSize: 200 }))).not.toContain(forRole.id);

    // the assignee starts and completes; repeating is harmless
    expect((await startTask(w.sales, personal.id)).status).toBe('in_progress');
    expect((await completeTask(w.sales, personal.id, 'تمت المراجعة')).alreadyApplied).toBe(false);
    expect((await completeTask(w.sales, personal.id)).alreadyApplied).toBe(true);
    expect((await getTaskEvents(w.admin, personal.id)).map((e: any) => e.action)).toEqual(['created', 'in_progress', 'done']);

    // a warehouse worker takes a role task: it is then assigned to them alone
    expect((await startTask(w.warehouse, forRole.id)).status).toBe('in_progress');
    expect((await one('SELECT assignee_id FROM tasks WHERE id = $1', [forRole.id])).assignee_id).toBe(w.ids.warehouse);
    await assignTask(w.admin, forRole.id, w.ids.logistics);
    expect(idsOf(await listTasks(w.logistics, { status: 'active', pageSize: 200 }))).toContain(forRole.id);
    await expect(assignTask(w.warehouse, forRole.id, w.ids.warehouse)).rejects.toMatchObject({ status: 403 });
  });

  it('listings are paginated/sortable, the scope=mine switch narrows managers, counters match, and non-task roles are refused', async () => {
    const mineOnly = await listTasks(w.admin, { scope: 'mine', pageSize: 200 });
    const everything = await listTasks(w.admin, { pageSize: 200 });
    expect(everything.total).toBeGreaterThan(mineOnly.total);
    const urgentFirst = await listTasks(w.admin, { status: 'active', pageSize: 200 });
    const rank = (p: string) => ({ urgent: 0, high: 1, normal: 2, low: 3 })[p as 'urgent'];
    const ranks = urgentFirst.rows.map((r: any) => rank(r.priority));
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    const page1 = await listTasks(w.admin, { status: 'active', pageSize: 2, page: 1 });
    expect(page1.rows.length).toBeLessThanOrEqual(2);
    const counts = await taskCounts(w.admin);
    expect(counts.open).toBe((await listTasks(w.admin, { status: 'active', pageSize: 1 })).total);
    expect(counts.overdue).toBeLessThanOrEqual(counts.open);
    await expect(listTasks(w.courier, { status: 'active' })).resolves.toBeDefined(); // couriers have tasks.view_own
    await expect(runRulesNow(w.sales)).rejects.toMatchObject({ status: 403 });
    expect((await runRulesNow(w.admin)).created).toBeGreaterThanOrEqual(0);
  });

  it('ensureFreshTasks throttles evaluation so page loads stay fast', async () => {
    const t = new Date(Date.now() + 10 * 86400_000);
    expect(await ensureFreshTasks(w.db, 120, t)).not.toBeNull();
    expect(await ensureFreshTasks(w.db, 120, new Date(t.getTime() + 30_000))).toBeNull();
    expect(await ensureFreshTasks(w.db, 120, new Date(t.getTime() + 121_000))).not.toBeNull();
  });
});

describe('exceptions', () => {
  it('opened by the order owner, hidden from other sales staff, resolved once, reopened with a reason', async () => {
    const o = await mkOrder(w, { items: [{ qty: 2, sell: '30' }] });
    await expect(openException(w.sales, { orderId: o.orderId, type: 'nope' as any, description: 'x' })).rejects.toMatchObject({ code: 'INVALID_TYPE' });
    await expect(openException(w.sales, { orderId: o.orderId, type: 'damage', description: ' ' })).rejects.toMatchObject({ code: 'DESCRIPTION_REQUIRED' });
    await expect(openException(w.sales2, { orderId: o.orderId, type: 'damage', description: 'تلف' })).rejects.toMatchObject({ status: 404 });
    await expect(openException(w.courier, { orderId: o.orderId, type: 'damage', description: 'تلف' })).rejects.toMatchObject({ status: 403 });
    await expect(openException(w.sales, { orderId: o.orderId, type: 'damage', description: 'تلف', orderItemId: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'INVALID_ITEM' });

    const x = await openException(w.sales, { orderId: o.orderId, type: 'shortage', description: 'وصلت قطعة واحدة من اثنتين', orderItemId: o.itemIds[0], qty: 1 });
    expect(idsOf(await listExceptions(w.sales, { orderId: o.orderId }))).toContain(x.id);
    expect((await listExceptions(w.sales2, { orderId: o.orderId })).total).toBe(0);
    const listed = (await listExceptions(w.admin, { status: 'open' })).rows.find((r: any) => r.id === x.id);
    expect(listed).toMatchObject({ typeLabel: 'نقص كمية', statusLabel: 'مفتوحة', order_ref: o.ref });

    // the open_exception rule raises an urgent task for the owner after the configured delay, and closes it on resolution
    await runTaskRules(w.db, later(25));
    const key = `open_exception:${x.id}`;
    expect(await taskBy(key)).toMatchObject({ status: 'open', priority: 'urgent', assignee_id: w.ids.sales });

    await expect(resolveException(w.sales, x.id, { resolution: '' })).rejects.toMatchObject({ code: 'RESOLUTION_REQUIRED' });
    await expect(resolveException(w.sales2, x.id, { resolution: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(await resolveException(w.sales, x.id, { resolution: 'تم إرسال القطعة الناقصة' })).toMatchObject({ status: 'resolved', alreadyApplied: false });
    expect(await resolveException(w.sales, x.id, { resolution: 'تكرار' })).toMatchObject({ status: 'resolved', alreadyApplied: true });
    await runTaskRules(w.db, later(25));
    expect(await taskBy(key)).toMatchObject({ status: 'done', auto_closed: true });

    await expect(reopenException(w.sales, x.id, '')).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await reopenException(w.sales, x.id, 'ما زالت القطعة لم تصل');
    await expect(reopenException(w.sales, x.id, 'مرة ثانية')).rejects.toMatchObject({ code: 'ALREADY_OPEN' });
    expect((await one('SELECT status, resolved_at FROM exceptions WHERE id = $1', [x.id]))).toMatchObject({ status: 'open', resolved_at: null });
    expect(await all("SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'exception.%' ORDER BY at, id", [x.id]).then((r) => r.map((a: any) => a.action))).toEqual(['exception.open', 'exception.resolved', 'exception.reopen']);
  });
});

describe('notifications — manual WhatsApp links, honest automatic channel', () => {
  it('renders templates, prepares a wa.me link, and only a human confirmation marks it as sent', async () => {
    expect(renderTemplate('أهلاً {customer_name} {unknown}!', { customer_name: 'سارة' })).toBe('أهلاً سارة !');
    expect(waLink('+963944123456', 'مرحبا بك')).toBe('https://wa.me/963944123456?text=%D9%85%D8%B1%D8%AD%D8%A8%D8%A7%20%D8%A8%D9%83');

    const o = await mkOrder(w, { name: 'سارة العلي', items: [{ qty: 1, sell: '70' }] });
    await expect(prepareNotification(w.sales2, o.orderId, 'order_confirmed')).rejects.toMatchObject({ status: 404 }); // not their order
    await expect(prepareNotification(w.courier, o.orderId, 'order_confirmed')).rejects.toMatchObject({ status: 403 });
    await expect(prepareNotification(w.sales, o.orderId, 'no_such_template')).rejects.toMatchObject({ status: 404 });

    const n = await prepareNotification(w.sales, o.orderId, 'order_confirmed');
    expect(n.body).toContain(o.ref);
    expect(n.body).toMatch(/\/track\/[A-Z0-9-]+/);
    expect(n.waUrl.startsWith('https://wa.me/9639')).toBe(true);
    expect(await one('SELECT status, channel FROM notifications WHERE id = $1', [n.id])).toEqual({ status: 'prepared', channel: 'whatsapp_link' });

    // a prepared message is NOT "sent" until a person confirms it
    expect((await listNotifications(w.sales, { orderId: o.orderId })).rows[0]).toMatchObject({ status: 'prepared', statusLabel: 'جاهزة للإرسال اليدوي' });
    await expect(confirmSent(w.sales2, n.id)).rejects.toMatchObject({ status: 404 });
    expect(await confirmSent(w.sales, n.id)).toMatchObject({ status: 'sent', alreadyApplied: false });
    expect(await confirmSent(w.sales, n.id)).toMatchObject({ status: 'sent', alreadyApplied: true });
    expect(await one('SELECT confirmed_by, sent_at FROM notifications WHERE id = $1', [n.id])).toMatchObject({ confirmed_by: w.ids.sales });
    await expect(cancelNotification(w.sales, n.id)).rejects.toMatchObject({ code: 'INVALID_STATE' });

    // custom text override and cancellation of an unsent message
    const custom = await prepareNotification(w.sales, o.orderId, 'delay_notice', { customBody: 'نص مخصص من الموظف' });
    expect(custom.body).toBe('نص مخصص من الموظف');
    expect(await cancelNotification(w.sales, custom.id)).toMatchObject({ alreadyApplied: false });
    expect(await cancelNotification(w.sales, custom.id)).toMatchObject({ alreadyApplied: true });
  });

  it('automatic mode without a configured provider stores "not configured" — never "sent" — and keeps the manual path open', async () => {
    expect(cloudApiProvider.configured()).toBe(false); // no credentials in the test environment
    expect(await whatsappStatus(w.admin)).toMatchObject({ configured: false, autoEnabled: false });
    await setSetting(w.admin, 'notifications.auto_whatsapp', true, 'اختبار');
    expect((await whatsappStatus(w.admin)).autoEnabled).toBe(true);

    const o = await mkOrder(w, { items: [{ qty: 1, sell: '45' }] });
    const stats = await processTrackingEvents(w.db, new Date());
    expect(stats.mode).toBe('api_not_configured');
    const mine = await all('SELECT * FROM notifications WHERE order_id = $1 ORDER BY created_at', [o.orderId]);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    for (const n of mine) {
      expect(n.status).toBe('not_configured');
      expect(n.channel).toBe('whatsapp_api');
      expect(n.sent_at).toBeNull();
    }
    // idempotent: a second pass creates nothing new
    expect((await processTrackingEvents(w.db, new Date())).created).toBe(0);
    // the queue worker does not touch (and never "sends") unconfigured messages
    expect(await processQueue(w.db)).toEqual({ sent: 0, failed: 0, notConfigured: 0 });
    await expect(retryNotification(w.sales, mine[0].id)).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });

    // staff can still send it by hand from their own WhatsApp and confirm it
    const row = (await listNotifications(w.sales, { orderId: o.orderId })).rows.find((r: any) => r.id === mine[0].id)!;
    expect(row.waUrl).toContain('https://wa.me/');
    expect(row.statusLabel).toContain('غير مهيّأ');
    expect(await confirmSent(w.sales, mine[0].id)).toMatchObject({ status: 'sent' });
    await setSetting(w.admin, 'notifications.auto_whatsapp', false, 'اختبار');
  });

  it('automatic mode with a provider: queued → sent only when the provider accepts; failures back off and are retried; a stage is announced once', async () => {
    let calls = 0;
    let mode: 'ok' | 'fail' | 'reject' = 'ok';
    const fake: WhatsAppProvider = {
      name: 'fake_provider',
      configured: () => true,
      async send(to, body) {
        calls++;
        expect(to).toMatch(/^\+963/);
        expect(body.length).toBeGreaterThan(5);
        if (mode === 'ok') return { ok: true, messageId: `wamid.${calls}` };
        if (mode === 'fail') return { ok: false, error: 'timeout', retryable: true };
        return { ok: false, error: 'رقم غير صالح', retryable: false };
      },
    };
    setWhatsAppProvider(fake);
    try {
      await setSetting(w.admin, 'notifications.auto_whatsapp', true, 'اختبار');
      // a 3-unit order reaching "purchased" in two partial steps must produce ONE notification for that stage
      const o = await mkOrder(w, { items: [{ qty: 3, sell: '20' }] });
      await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 1, cost: '5' }]);
      await buy(w, supplier, [{ itemId: o.itemIds[0], qty: 2, cost: '5' }]);
      expect((await one("SELECT count(*)::int AS n FROM tracking_events WHERE order_id = $1 AND status_key = 'purchased'", [o.orderId])).n).toBeGreaterThanOrEqual(1);

      const s = await processTrackingEvents(w.db, new Date());
      expect(s.mode).toBe('api_queued');
      const queued = await all("SELECT status, template_key, dedupe_key FROM notifications WHERE order_id = $1 ORDER BY created_at", [o.orderId]);
      expect(queued.every((q: any) => q.status === 'queued')).toBe(true);
      expect(queued.filter((q: any) => q.template_key === 'order_purchased')).toHaveLength(1);
      expect(new Set(queued.map((q: any) => q.dedupe_key)).size).toBe(queued.length);
      expect(calls).toBe(0); // nothing is sent while queueing

      // provider rejects temporarily → failed, attempts counted, next attempt scheduled in the future
      mode = 'fail';
      const r1 = await processQueue(w.db, new Date());
      expect(r1.failed).toBe(queued.length);
      expect(r1.sent).toBe(0);
      const failed = await all("SELECT id, status, attempts, last_error, next_attempt_at FROM notifications WHERE order_id = $1", [o.orderId]);
      for (const f of failed) {
        expect(f).toMatchObject({ status: 'failed', attempts: 1, last_error: 'timeout' });
        expect(new Date(f.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
      }
      // not retried before its time
      expect((await processQueue(w.db, new Date())).failed).toBe(0);

      // provider recovers → retried when due → sent with the provider's message id
      mode = 'ok';
      const r2 = await processQueue(w.db, later(1));
      expect(r2.sent).toBe(queued.length);
      const sent = await all("SELECT status, provider, provider_message_id, attempts, sent_at FROM notifications WHERE order_id = $1", [o.orderId]);
      for (const n of sent) {
        expect(n.status).toBe('sent');
        expect(n.provider).toBe('fake_provider');
        expect(n.provider_message_id).toMatch(/^wamid\./);
        expect(n.sent_at).not.toBeNull();
      }
      // already sent: never sent twice
      const before = calls;
      expect(await processQueue(w.db, later(5))).toEqual({ sent: 0, failed: 0, notConfigured: 0 });
      expect(calls).toBe(before);

      // a permanent rejection is not retried and can be sent by hand instead
      mode = 'reject';
      const o2 = await mkOrder(w, { items: [{ qty: 1, sell: '20' }] });
      await processTrackingEvents(w.db, new Date());
      const r3 = await processQueue(w.db, later(1));
      expect(r3.failed).toBeGreaterThanOrEqual(1);
      const bad = await one("SELECT id, status, attempts, last_error, next_attempt_at FROM notifications WHERE order_id = $1", [o2.orderId]);
      expect(bad).toMatchObject({ status: 'failed', attempts: 5, last_error: 'رقم غير صالح', next_attempt_at: null });
      expect((await processQueue(w.db, later(100))).failed).toBe(0);
      expect(await confirmSent(w.sales, bad.id)).toMatchObject({ status: 'sent' });
    } finally {
      setWhatsAppProvider(cloudApiProvider);
      await setSetting(w.admin, 'notifications.auto_whatsapp', false, 'اختبار');
    }
  });

  it('"delivered" is announced only when the whole order is delivered, and the feedback link is included', async () => {
    const x = await deliverFully(w, { sell: '35', cost: '10', supplierId: supplier, qty: 2 });
    await processTrackingEvents(w.db, new Date());
    const n = await one("SELECT body, status FROM notifications WHERE order_id = $1 AND template_key = 'delivered'", [x.orderId]);
    expect(n.status).toBe('prepared');
    expect(n.body).toMatch(/\/feedback\/[A-Z0-9-]+/);
    expect(n.body).toContain(x.ref);
  });

  it('templates are editable by management only; the notification log respects order visibility', async () => {
    expect((await listTemplates(w.admin)).length).toBe(12);
    await expect(updateTemplate(w.sales, 'delivered', { bodyAr: 'x' })).rejects.toMatchObject({ status: 403 });
    await expect(updateTemplate(w.admin, 'delivered', { bodyAr: ' ' })).rejects.toMatchObject({ code: 'INVALID_BODY' });
    await expect(updateTemplate(w.admin, 'nope', { bodyAr: 'x' })).rejects.toMatchObject({ status: 404 });
    await updateTemplate(w.admin, 'delay_notice', { bodyAr: 'نعتذر عن التأخير في {order_ref}' });
    const o = await mkOrder(w, { items: [{ qty: 1, sell: '12' }] });
    expect((await prepareNotification(w.sales, o.orderId, 'delay_notice')).body).toBe(`نعتذر عن التأخير في ${o.ref}`);
    await updateTemplate(w.admin, 'delay_notice', { enabled: false });
    await expect(prepareNotification(w.sales, o.orderId, 'delay_notice')).rejects.toMatchObject({ status: 404 });

    const mine = await listNotifications(w.sales, { orderId: o.orderId });
    expect(mine.total).toBe(1);
    expect((await listNotifications(w.sales2, { orderId: o.orderId })).total).toBe(0);
    await expect(listNotifications(w.courier, {})).rejects.toMatchObject({ status: 403 });
    await expect(whatsappStatus(w.courier)).rejects.toMatchObject({ status: 403 });
  });
});
