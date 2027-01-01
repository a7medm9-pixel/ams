import { randomUUID } from 'node:crypto';
import { D, round, type Dec } from '@/lib/money';
import { requiredAction, type OrderStatus } from '@/lib/order-status';
import { deriveTrackingToken, formatTrackingToken, trackingTokenHash } from '../crypto';
import { assertCan, audit, can, inTx, makeCtx, reader, type Ctx } from '../ctx';
import { bump, foldSql, fxAt, lockRow, nextRef, orderBy, pageOf, paged, requireFx, searchWords, Where, type PageInput } from '../common';
import { config } from '../env';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../errors';
import { commissionBase, flatRate, policyOfMonthOf } from '../finance/commissions';
import { loadCommissionCosts, loadOrderFinance, loadOrderProfit } from '../finance/loaders';
import { assertAttachmentUsable, linkAttachment } from '../files';
import { createCustomer, type CustomerInput } from '../customers/service';
import { getSetting, loadSettings } from '../settings';
import { phoneSearchPattern } from '../phone';
import { assertConsentToConfirm, consentOf, insertConsent, loadConsentInfo, type OrderTermsView } from './consent';
import { refreshOrder } from './status';
import { dayRange } from '../dates';
import type { Db, Queryable } from '../db';

const dec = (v: Dec | null | undefined, dp = 2) => (v == null ? null : v.toFixed(dp));

// ───────────────────────── visibility ─────────────────────────
/** Row-level visibility: view_all sees everything, view_assigned only orders assigned to them, others nothing. */
export function scopeOrders(ctx: Ctx, w: Where, alias = 'o') {
  const a = ctx.actor;
  if (!a) return void w.add('false');
  if (a.permissions.has('orders.view_all')) return;
  if (a.permissions.has('orders.view_assigned')) return void w.add(`${alias}.sales_id = ?`, a.id);
  w.add('false');
}

export interface OrderRow {
  id: string;
  ref: string;
  customer_id: string;
  sales_id: string | null;
  is_draft: boolean;
  confirmed_at: Date | null;
  cancelled_at: Date | null;
  currency: string;
  fx_rate: string;
  deposit_required: string;
  service_type: 'retail' | 'wholesale' | 'shipping_only';
  derived_status: OrderStatus;
  version: number;
  [k: string]: any;
}

/** Loads an order the actor may see — otherwise 404 (never confirms the existence of other people's orders). */
export async function visibleOrder(ctx: Ctx, id: string, opts: { lock?: boolean } = {}): Promise<OrderRow> {
  const w = new Where().add('o.id = ?', id);
  scopeOrders(ctx, w);
  const q = reader(ctx);
  const r = (await q.query<OrderRow>(`SELECT o.* FROM orders o ${w.sql}${opts.lock ? ' FOR UPDATE' : ''}`, w.params)).rows[0];
  if (!r) throw notFound('الطلب');
  return r;
}

// ───────────────────────── create ─────────────────────────
export interface ItemInputDto {
  name: string;
  url?: string | null;
  qty: number;
  sellUnitPrice: string | number;
  buyUnitPrice?: string | number | null;
  buyCurrency?: string | null;
  buyFxRate?: string | number | null;
  supplierOrderRef?: string | null;
  /** purchase price on the supplier's website, entered by the sales employee: the basis of his commission only */
  sitePrice?: string | number | null;
  siteCurrency?: string | null;
  isCustomerOwned?: boolean;
  notes?: string | null;
  imageAttachmentId?: string | null;
}

export interface CreateOrderInput {
  customerId?: string;
  newCustomer?: CustomerInput;
  serviceType: 'retail' | 'wholesale' | 'shipping_only';
  source?: string;
  purchaseCountry?: string | null;
  destinationCountry?: string;
  shippingMethod?: 'fast' | 'slow';
  currency?: string;
  fxRate?: string | number;
  addressId?: string | null;
  governorate?: string | null;
  address?: string | null;
  salesId?: string | null;
  depositRequired?: string | number | null;
  internalNotes?: string | null;
  customerNotes?: string | null;
  items: ItemInputDto[];
  submit?: boolean;
  legacyRef?: string | null;
}

/** Warehouses goods are shipped from. The choice decides how the sales commission is computed (see finance/commissions.ts). */
export const SHIP_FROM = ['AE', 'CN'] as const;
const assertShipFrom = (country: string | null | undefined) => {
  if (!country) throw badRequest('SHIP_FROM_REQUIRED', 'اختر المستودع الذي ستُشحن منه البضاعة: الإمارات أو الصين');
  if (!(SHIP_FROM as readonly string[]).includes(country)) throw badRequest('INVALID_SHIP_FROM', 'مستودع الشحن يجب أن يكون الإمارات أو الصين');
};
/** The purchase price is written by the sales employee on every item, except for goods the customer bought himself (shipping only). */
function assertSitePrice(sitePrice: string | number | null | undefined, serviceType: string, name: string) {
  if (serviceType === 'shipping_only') return;
  if (sitePrice == null || sitePrice === '' || !D(sitePrice).gt(0)) throw badRequest('SITE_PRICE_REQUIRED', `سعر الشراء مطلوب للمنتج «${name}»`);
}
async function assertItemsPriced(q: Queryable, orderId: string) {
  const missing = (await q.query<{ name: string }>('SELECT name FROM order_items WHERE order_id = $1 AND NOT is_customer_owned AND site_unit_price IS NULL ORDER BY position LIMIT 1', [orderId])).rows[0];
  if (missing) assertSitePrice(null, 'retail', missing.name);
}

function validateItem(i: ItemInputDto, serviceType: string) {
  if (!i.name?.trim()) throw badRequest('ITEM_NAME_REQUIRED', 'اسم المنتج مطلوب');
  if (!Number.isInteger(i.qty) || i.qty <= 0) throw badRequest('INVALID_QTY', 'الكمية يجب أن تكون عدداً صحيحاً موجباً');
  const p = D(i.sellUnitPrice);
  if (p.isNaN() || p.isNeg()) throw badRequest('INVALID_PRICE', 'سعر البيع غير صالح');
  if (i.buyUnitPrice != null && (D(i.buyUnitPrice).isNaN() || D(i.buyUnitPrice).isNeg())) throw badRequest('INVALID_PRICE', 'سعر الشراء غير صالح');
  if (i.sitePrice != null && (D(i.sitePrice).isNaN() || D(i.sitePrice).isNeg())) throw badRequest('INVALID_PRICE', 'سعر الموقع غير صالح');
  if (i.isCustomerOwned && serviceType !== 'shipping_only') throw badRequest('CUSTOMER_OWNED_ONLY_SHIPPING', 'بضاعة العميل تُستخدم مع خدمة الشحن فقط');
  assertLink(i.url);
}

/** The website price keeps the exchange rate of the day it was entered, like every other money figure. */
async function resolveSiteFields(ctx: Ctx, i: Pick<ItemInputDto, 'sitePrice' | 'siteCurrency'>, q: Queryable) {
  if (i.sitePrice == null || i.sitePrice === '') return { unit: null, ccy: null, fx: null };
  const ccy = i.siteCurrency ?? 'USD';
  const enabled = (await loadSettings(q)).get<string[]>('finance.currencies');
  if (!enabled.includes(ccy)) throw badRequest('CURRENCY_DISABLED', `العملة ${ccy} غير مفعّلة`);
  return { unit: D(i.sitePrice).toString(), ccy, fx: await requireFx(q, ccy, ctx.now()) };
}

async function resolveBuyFields(ctx: Ctx, i: ItemInputDto) {
  if (i.buyUnitPrice == null) return { unit: null, ccy: null, fx: null };
  if (!can(ctx.actor, 'orders.view_costs')) throw forbidden('لا تملك صلاحية إدخال أسعار الشراء');
  const ccy = i.buyCurrency ?? 'USD';
  const fx = i.buyFxRate != null ? D(i.buyFxRate).toString() : await requireFx(reader(ctx), ccy, ctx.now());
  return { unit: D(i.buyUnitPrice).toString(), ccy, fx };
}

/** `imported`: records of the previous system may lack the warehouse and the purchase prices; nobody else may leave them out. */
export async function createOrder(ctx: Ctx, input: CreateOrderInput, opts: { imported?: boolean } = {}) {
  assertCan(ctx, 'orders.create');
  const actor = ctx.actor!;
  if (!input.items?.length) throw badRequest('ITEMS_REQUIRED', 'أضف منتجاً واحداً على الأقل');
  for (const i of input.items) validateItem(i, input.serviceType);
  if (!opts.imported) {
    assertShipFrom(input.purchaseCountry);
    for (const i of input.items) assertSitePrice(i.sitePrice, input.serviceType, i.name.trim());
  }
  const s = await loadSettings(reader(ctx));
  const currency = input.currency ?? 'USD';
  if (!s.get<string[]>('finance.currencies').includes(currency)) throw badRequest('CURRENCY_DISABLED', `العملة ${currency} غير مفعّلة`);
  if (input.source && !s.get<string[]>('orders.sources').includes(input.source)) throw badRequest('INVALID_SOURCE', 'مصدر الطلب غير معرّف في الإعدادات');
  let fx: string;
  if (input.fxRate != null) {
    if (!can(actor, 'fx.manage')) throw forbidden('تحديد سعر الصرف يدوياً يتطلب صلاحية إدارة أسعار الصرف');
    fx = D(input.fxRate).toString();
    if (D(fx).lte(0)) throw badRequest('INVALID_FX', 'سعر الصرف غير صالح');
  } else fx = await requireFx(reader(ctx), currency, ctx.now());

  let salesId = input.salesId ?? null;
  if (salesId && salesId !== actor.id && !can(actor, 'orders.reassign')) throw forbidden('إسناد الطلب لموظف آخر يتطلب صلاحية خاصة');
  if (!salesId && can(actor, 'orders.view_assigned') && !can(actor, 'orders.view_all')) salesId = actor.id;
  if (!salesId && !input.salesId && can(actor, 'orders.view_assigned')) salesId = actor.id;

  return inTx(ctx, async (tx, c) => {
    let customerId = input.customerId;
    if (!customerId) {
      if (!input.newCustomer) throw badRequest('CUSTOMER_REQUIRED', 'اختر العميل أو أدخل بياناته');
      customerId = (await createCustomer(c, input.newCustomer)).id;
    } else if (!(await tx.query('SELECT 1 FROM customers WHERE id = $1 AND merged_into_id IS NULL', [customerId])).rowCount) throw notFound('العميل');

    const id = randomUUID();
    const token = deriveTrackingToken(id, 1);
    const ref = await nextRef(tx, 'ORD', 'order', c.now());
    const itemsTotal = input.items.reduce((a, i) => a.plus(D(i.sellUnitPrice).mul(i.qty)), D(0));
    const ratio = s.get<number>('orders.default_deposit_ratio');
    const deposit = input.depositRequired != null ? D(input.depositRequired) : round(itemsTotal.mul(ratio), 2);
    if (deposit.isNeg() || deposit.isNaN()) throw badRequest('INVALID_DEPOSIT', 'قيمة العربون غير صالحة');
    await tx.query(
      `INSERT INTO orders(id, ref, legacy_ref, tracking_token_hash, customer_id, address_id, delivery_governorate, delivery_address, sales_id, source,
                          service_type, purchase_country, destination_country, shipping_method, currency, fx_rate, is_draft, deposit_required,
                          internal_notes, customer_notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true,$17,$18,$19,$20)`,
      [
        id, ref, input.legacyRef ?? null, trackingTokenHash(token), customerId, input.addressId ?? null, input.governorate ?? null, input.address ?? null,
        salesId, input.source ?? 'other', input.serviceType, input.purchaseCountry ?? null, input.destinationCountry ?? 'SY', input.shippingMethod ?? 'fast',
        currency, fx, deposit.toString(), input.internalNotes ?? null, input.customerNotes ?? null, actor.id,
      ],
    );
    let pos = 0;
    for (const i of input.items) {
      const b = await resolveBuyFields(c, i);
      const st = await resolveSiteFields(c, i, tx);
      await assertAttachmentUsable(c, i.imageAttachmentId);
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO order_items(order_id, position, name, url, image_attachment_id, qty, sell_unit_price, buy_unit_price, buy_currency, buy_fx_rate,
                                 supplier_order_ref, is_customer_owned, notes, site_unit_price, site_currency, site_fx_rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [id, pos++, i.name.trim(), i.url ?? null, i.imageAttachmentId ?? null, i.qty, D(i.sellUnitPrice).toString(), b.unit, b.ccy, b.fx, i.supplierOrderRef ?? null, !!i.isCustomerOwned, i.notes ?? null, st.unit, st.ccy, st.fx],
      );
      await linkAttachment(c, i.imageAttachmentId, 'order_items', ins.rows[0].id);
    }
    if (input.submit) await tx.query('UPDATE orders SET is_draft = false WHERE id = $1', [id]);
    await refreshOrder(tx, id, { actorId: actor.id, now: c.now() });
    return { id, ref, trackingToken: formatTrackingToken(token) };
  });
}

/** Moves a draft into the pipeline (status "received" / "awaiting deposit"). */
export async function submitOrder(ctx: Ctx, id: string, expectedVersion?: number) {
  assertCan(ctx, 'orders.edit');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    const o = await lockRow(tx, 'orders', id, expectedVersion);
    if (!o.is_draft) throw conflict('NOT_DRAFT', 'الطلب ليس مسودة');
    const n = (await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM order_items WHERE order_id = $1', [id])).rows[0].n;
    if (!n) throw badRequest('ITEMS_REQUIRED', 'أضف منتجاً واحداً على الأقل');
    if (!o.legacy_ref) {
      assertShipFrom(o.purchase_country);
      if (o.service_type !== 'shipping_only') await assertItemsPriced(tx, id);
    }
    await tx.query('UPDATE orders SET is_draft = false, version = version + 1 WHERE id = $1', [id]);
    return refreshOrder(tx, id, { actorId: c.actor!.id, now: c.now() });
  });
}

// ───────────────────────── read ─────────────────────────
export interface OrderFilters extends PageInput {
  q?: string;
  status?: string;
  paymentStatus?: string;
  serviceType?: string;
  salesId?: string;
  customerId?: string;
  from?: string;
  to?: string;
  country?: string;
  shippingMethod?: string;
  openExceptions?: boolean;
  includeDrafts?: boolean;
  /** dashboard drill-down: 'active' = not delivered/cancelled, 'late' = active and past the expected date */
  scope?: 'active' | 'late';
  sort?: string;
  dir?: string;
}

export async function listOrders(ctx: Ctx, f: OrderFilters = {}) {
  const a = ctx.actor;
  if (!a || !(can(a, 'orders.view_all') || can(a, 'orders.view_assigned'))) throw forbidden();
  const pg = pageOf(f);
  const w = new Where();
  scopeOrders(ctx, w);
  if (!f.includeDrafts) w.add('NOT o.is_draft');
  if (f.q?.trim()) {
    // every word must be found somewhere in the order: its number, the customer, or what was ordered
    const words = searchWords(f.q).map((t) => {
      const p = w.p(t);
      return `(o.ref ILIKE ${p} OR ${foldSql('c.full_name')} ILIKE ${p} OR o.legacy_ref ILIKE ${p} OR EXISTS (SELECT 1 FROM order_items si WHERE si.order_id = o.id AND ${foldSql('si.name')} ILIKE ${p}))`;
    });
    w.add(`((${words.join(' AND ') || 'TRUE'}) OR c.phone LIKE ${w.p(phoneSearchPattern(f.q) ?? '%__none__%')})`);
  }
  if (f.status) w.add('o.derived_status = ?', f.status);
  if (f.paymentStatus) w.add('o.payment_status = ?', f.paymentStatus);
  if (f.serviceType) w.add('o.service_type = ?', f.serviceType);
  if (f.salesId) w.add('o.sales_id = ?', f.salesId);
  if (f.customerId) w.add('o.customer_id = ?', f.customerId);
  if (f.country) w.add('o.purchase_country = ?', f.country);
  if (f.shippingMethod) w.add('o.shipping_method = ?', f.shippingMethod);
  const range = await dayRange(reader(ctx), f.from, f.to);
  if (range.lo) w.add('o.created_at >= ?', range.lo);
  if (range.hi) w.add('o.created_at < ?', range.hi);
  if (f.openExceptions) w.add("EXISTS (SELECT 1 FROM exceptions e WHERE e.order_id = o.id AND e.status = 'open')");
  if (f.scope === 'active' || f.scope === 'late') w.add("o.cancelled_at IS NULL AND o.derived_status NOT IN ('delivered','cancelled')");
  if (f.scope === 'late') w.add('o.expected_at IS NOT NULL AND o.expected_at < ?', ctx.now());
  const q = reader(ctx);
  const total = (await q.query<{ n: number }>(`SELECT count(*)::int AS n FROM orders o JOIN customers c ON c.id = o.customer_id ${w.sql}`, w.params)).rows[0].n;
  const order = orderBy(f.sort, f.dir, { created: 'o.created_at', ref: 'o.ref', status: 'o.derived_status', customer: 'c.full_name', updated: 'o.status_updated_at', expected: 'o.expected_at' }, 'o.created_at');
  // what was ordered, for whoever picks an order from a list: the items that match the search come first
  const hit = w.params.length + 1;
  const rows = (
    await q.query<any>(
      `SELECT o.id, o.ref, o.is_draft, o.derived_status, o.status_parts, o.payment_status, o.dispute_status, o.service_type, o.currency, o.purchase_country,
              o.shipping_method, o.is_paused, o.created_at, o.expected_at, o.sales_id, o.version, c.id AS customer_id, c.full_name AS customer_name,
              c.phone AS customer_phone, u.full_name AS sales_name,
              EXISTS (SELECT 1 FROM exceptions e WHERE e.order_id = o.id AND e.status = 'open') AS has_open_exception,
              ARRAY(SELECT i.name FROM order_items i WHERE i.order_id = o.id ORDER BY (${foldSql('i.name')} ILIKE ANY($${hit}::text[])) DESC, i.position, i.id LIMIT 3) AS item_names,
              (SELECT count(*)::int FROM order_items i WHERE i.order_id = o.id) AS items_count
         FROM orders o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.sales_id
         ${w.sql} ORDER BY ${order}, o.id LIMIT ${pg.limit} OFFSET ${pg.offset}`,
      [...w.params, searchWords(f.q ?? '')],
    )
  ).rows;
  const prices = can(a, 'orders.view_prices');
  const fin = prices ? await loadOrderFinance(q, rows.map((r: any) => r.id)) : new Map();
  const consents = await loadConsentInfo(q, rows.filter((r: any) => !r.is_draft && !['delivered', 'cancelled'].includes(r.derived_status)).map((r: any) => r.id));
  return paged(
    rows.map((r: any) => {
      const f2 = fin.get(r.id);
      const remainingUsd = f2 ? f2.balance.remaining.div(D(f2.fxRate)) : null;
      return {
        id: r.id, ref: r.ref, isDraft: r.is_draft, status: r.derived_status, statusParts: r.status_parts, paymentStatus: r.payment_status, disputeStatus: r.dispute_status,
        serviceType: r.service_type, currency: r.currency, purchaseCountry: r.purchase_country, shippingMethod: r.shipping_method, paused: r.is_paused,
        createdAt: r.created_at, expectedAt: r.expected_at, salesId: r.sales_id, salesName: r.sales_name, version: r.version,
        customer: { id: r.customer_id, name: r.customer_name, phone: can(a, 'customers.view') ? r.customer_phone : null },
        itemNames: r.item_names, itemsCount: r.items_count,
        netValue: f2 ? dec(f2.netValueCcy) : null,
        paid: f2 ? dec(f2.paidApprovedCcy) : null,
        remaining: f2 ? dec(f2.balance.remaining) : null,
        creditBalance: f2 && f2.balance.creditBalance.gt(0) ? dec(f2.balance.creditBalance) : null,
        hasOpenException: r.has_open_exception,
        requiredAction: requiredAction({ status: r.derived_status, serviceType: r.service_type, remainingUsd: remainingUsd ? remainingUsd.toNumber() : null, paused: r.is_paused, hasOpenException: r.has_open_exception, consent: consents.get(r.id) }),
      };
    }),
    total,
    pg,
  );
}

export async function getOrder(ctx: Ctx, id: string) {
  const a = ctx.actor!;
  const o = await visibleOrder(ctx, id);
  const q = reader(ctx);
  const prices = can(a, 'orders.view_prices');
  const costs = can(a, 'orders.view_costs');
  const profitPerm = can(a, 'orders.view_profit');
  const consent = await consentOf(q, id);
  const [customer, items, adjustments, events, exceptions] = await Promise.all([
    q.query<any>('SELECT id, full_name, phone, whatsapp_phone, classification, contact_preference FROM customers WHERE id = $1', [o.customer_id]).then((r) => r.rows[0]),
    q.query<any>(
      `SELECT oi.*, COALESCE((SELECT SUM(pi.qty) FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE pi.order_item_id = oi.id AND NOT pi.cancelled AND p.status <> 'cancelled'), 0)::int AS qty_purchased,
              (COALESCE((SELECT SUM(pi.qty - pi.qty_lost) FROM package_items pi JOIN packages p ON p.id = pi.package_id
                          WHERE pi.order_item_id = oi.id AND p.status <> 'cancelled' AND NOT p.packed_from_stock), 0)
               + COALESCE((SELECT SUM(r.qty - r.qty_voided) FROM item_receipts r WHERE r.order_item_id = oi.id), 0)
               - COALESCE((SELECT SUM(pi.qty_lost) FROM package_items pi JOIN packages p ON p.id = pi.package_id
                          WHERE pi.order_item_id = oi.id AND p.status <> 'cancelled' AND p.packed_from_stock), 0))::int AS qty_packaged,
              COALESCE((SELECT SUM(pi.qty_delivered) FROM package_items pi WHERE pi.order_item_id = oi.id), 0)::int AS qty_delivered
         FROM order_items oi WHERE oi.order_id = $1 ORDER BY oi.position, oi.created_at`,
      [id],
    ).then((r) => r.rows),
    prices ? q.query<any>('SELECT * FROM order_adjustments WHERE order_id = $1 ORDER BY created_at', [id]).then((r) => r.rows) : Promise.resolve([]),
    q.query<any>('SELECT id, status_key, qty_reached, qty_total, visibility, title, note, occurred_at, source FROM tracking_events WHERE order_id = $1 ORDER BY occurred_at, id', [id]).then((r) => r.rows),
    q.query<any>('SELECT * FROM exceptions WHERE order_id = $1 ORDER BY created_at DESC', [id]).then((r) => r.rows),
  ]);
  // the money engine also runs for people who may see costs but not selling prices (purchasing): each field is released by its own permission below
  const fin = prices || costs || profitPerm ? (await loadOrderFinance(q, [id])).get(id)! : null;
  const detail = costs || profitPerm ? await loadOrderProfit(q, id, fin ?? undefined) : null;
  const commissionPolicy = prices ? await policyOfMonthOf(q, o.delivered_at ?? ctx.now()) : null;
  const commissionCosts = commissionPolicy?.policy.deduct_cn_costs ? (await loadCommissionCosts(q, [id])).get(id) : undefined;
  const base = fin ? commissionBase(fin, commissionCosts) : null;
  // the rate itself is for the employee who earns it and for whoever manages commissions
  const seesCommission = can(a, 'commissions.view_all') || can(a, 'commissions.manage') || can(a, 'commissions.approve') || (can(a, 'commissions.view_own') && o.sales_id === a.id);
  const commissionRate = commissionPolicy && seesCommission ? flatRate(commissionPolicy.policy) : null;
  const moneyItems = new Map((fin?.money.items ?? []).map((m) => [m.itemId, m]));
  const phoneOk = can(a, 'customers.view');
  return {
    order: {
      id: o.id, ref: o.ref, legacyRef: o.legacy_ref, status: o.derived_status, statusParts: o.status_parts, isDraft: o.is_draft, confirmedAt: o.confirmed_at, cancelledAt: o.cancelled_at,
      cancelReason: o.cancel_reason, paused: o.is_paused, pauseReason: o.pause_reason, paymentStatus: o.payment_status, disputeStatus: o.dispute_status, serviceType: o.service_type,
      source: o.source, purchaseCountry: o.purchase_country, destinationCountry: o.destination_country, shippingMethod: o.shipping_method, currency: o.currency,
      fxRate: prices ? o.fx_rate : null, depositRequired: prices ? dec(D(o.deposit_required)) : null, governorate: o.delivery_governorate, address: o.delivery_address, addressId: o.address_id,
      salesId: o.sales_id, expectedAt: o.expected_at, etaFrom: o.eta_from, etaTo: o.eta_to, internalNotes: o.internal_notes, customerNotes: o.customer_notes, createdAt: o.created_at,
      deliveredAt: o.delivered_at, accountingApprovedAt: o.accounting_approved_at, version: o.version, statusUpdatedAt: o.status_updated_at,
    },
    customer: customer ? { ...customer, phone: phoneOk ? customer.phone : null, whatsapp_phone: phoneOk ? customer.whatsapp_phone : null, classification: can(a, 'customers.view_internal') ? customer.classification : null } : null,
    items: items.map((i: any) => ({
      id: i.id, position: i.position, name: i.name, url: i.url, imageAttachmentId: i.image_attachment_id, qty: i.qty, qtyCancelled: i.qty_cancelled, qtyReturned: i.qty_returned,
      qtyPurchased: i.qty_purchased, qtyPackaged: i.qty_packaged, qtyDelivered: i.qty_delivered, isCustomerOwned: i.is_customer_owned, notes: i.notes,
      sellUnitPrice: prices ? i.sell_unit_price : null,
      lineTotal: prices ? dec(D(i.sell_unit_price).mul(Math.max(i.qty - i.qty_cancelled - i.qty_returned, 0))) : null,
      buyUnitPrice: costs ? i.buy_unit_price : null, buyCurrency: costs ? i.buy_currency : null, buyFxRate: costs ? i.buy_fx_rate : null, supplierOrderRef: costs ? i.supplier_order_ref : null,
      costUsd: costs ? dec(moneyItems.get(i.id)?.costUsd ?? null) : null,
      costIsPlanned: costs ? moneyItems.get(i.id)?.costIsPlanned ?? false : null,
      sitePrice: prices ? i.site_unit_price : null, siteCurrency: prices ? i.site_currency : null,
    })),
    adjustments: adjustments.map((x: any) => ({ id: x.id, kind: x.kind, amount: x.amount, reason: x.reason, status: x.status, createdBy: x.created_by, approvedBy: x.approved_by, createdAt: x.created_at })),
    finance: fin
      ? {
          currency: fin.currency,
          netValue: prices ? dec(fin.netValueCcy) : null, netValueUsd: prices ? dec(fin.money.netValueUsd) : null, itemsSellUsd: prices ? dec(fin.money.itemsSellUsd) : null,
          adjustmentsUsd: prices ? dec(fin.money.adjustmentsUsd) : null,
          paid: prices ? dec(fin.paidApprovedCcy) : null, paidPending: prices ? dec(fin.paidPendingCcy) : null, remaining: prices ? dec(fin.balance.remaining) : null,
          creditBalance: prices ? dec(fin.balance.creditBalance) : null, depositSatisfied: prices ? fin.depositSatisfied : null,
          receivedUsd: prices ? dec(fin.receivedUsd) : null, fxDiffUsd: prices ? dec(fin.fxDiffUsd) : null,
          costUsd: costs ? dec(fin.money.costUsd) : null, costIsPlanned: costs ? fin.money.costIsPlanned : null,
          // gross profit = sell − purchase: it reveals the selling price, so it needs prices too (unless the role is explicitly allowed to see profit)
          grossProfitUsd: (costs && prices) || profitPerm ? dec(fin.money.grossProfitUsd) : null,
          // the employee's own figure (sell − the website prices he entered): it reveals nothing beyond the prices he may already see
          // China warehouse: the order's own shipping/customs/delivery expenses are deducted first, exactly as in the monthly statement
          commissionGpUsd: prices ? dec(base) : null,
          commissionBeforeCostsUsd: prices ? dec(fin.money.commissionGpUsd) : null,
          // how that figure comes about: the purchase prices the employee recorded, in dollars, and the rate applied to the PROFIT
          commissionPurchaseUsd: prices && fin.money.commissionGpUsd !== null ? dec(fin.money.netValueUsd.minus(fin.money.commissionGpUsd)) : null,
          commissionRate,
          commissionUsd: prices && commissionRate !== null && base !== null ? dec(round(base.mul(commissionRate), 2)) : null,
          commissionCosts: prices && commissionCosts ? { totalUsd: dec(commissionCosts.totalUsd), pending: commissionCosts.pending, shared: commissionCosts.sharedShipmentCost } : null,
          itemsWithoutSitePrice: prices ? fin.money.itemsWithoutSitePrice : null,
          netProfitBeforeCommissionUsd: profitPerm ? dec(detail?.profit.netProfitBeforeCommissionUsd) : null,
          profitUnavailableReason: profitPerm ? detail?.profit.unavailableReason ?? null : null,
          marginPct: profitPerm ? dec(detail?.profit.marginPct) : null,
          profitProvisional: profitPerm ? detail?.profit.provisional ?? null : null,
          directExpensesUsd: profitPerm ? dec(detail?.directExpensesUsd) : null,
        }
      : null,
    consent: { needed: consent.needed, valid: consent.valid, state: consent.state, at: consent.at, note: consent.note, byName: consent.byName },
    events,
    exceptions,
  };
}

export async function getTrackingLink(ctx: Ctx, orderId: string) {
  const o = await visibleOrder(ctx, orderId);
  const token = formatTrackingToken(deriveTrackingToken(o.id, o.tracking_token_version));
  return { token, url: `${config.appUrl}/track/${token}` };
}

/** Invalidates the old public link (e.g. after it leaked) and issues a new one. */
export async function regenerateTrackingLink(ctx: Ctx, orderId: string, reason: string) {
  assertCan(ctx, 'orders.edit');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب إعادة إنشاء الرابط مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const o = await visibleOrder(c, orderId, { lock: true });
    const v = o.tracking_token_version + 1;
    await tx.query('UPDATE orders SET tracking_token_version = $2, tracking_token_hash = $3 WHERE id = $1', [orderId, v, trackingTokenHash(deriveTrackingToken(orderId, v))]);
    await audit(c, { action: 'order.regenerate_tracking', entityType: 'orders', entityId: orderId, reason });
    const token = formatTrackingToken(deriveTrackingToken(orderId, v));
    return { token, url: `${config.appUrl}/track/${token}` };
  });
}

// ───────────────────────── edit ─────────────────────────
export interface UpdateOrderInput {
  source?: string;
  purchaseCountry?: string | null;
  destinationCountry?: string;
  shippingMethod?: 'fast' | 'slow';
  governorate?: string | null;
  address?: string | null;
  addressId?: string | null;
  internalNotes?: string | null;
  customerNotes?: string | null;
  expectedAt?: string | null;
  depositRequired?: string | number;
  serviceType?: 'retail' | 'wholesale' | 'shipping_only';
  currency?: string;
  fxRate?: string | number;
}

export async function updateOrder(ctx: Ctx, id: string, patch: UpdateOrderInput, expectedVersion?: number) {
  assertCan(ctx, 'orders.edit');
  return inTx(ctx, async (tx, c) => {
    const vis = await visibleOrder(c, id, { lock: true });
    const o = await lockRow(tx, 'orders', id, expectedVersion);
    if (o.cancelled_at) throw conflict('ORDER_CANCELLED', 'الطلب ملغي ولا يمكن تعديله');
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    const s = await loadSettings(tx);
    if (patch.source !== undefined) set('source', patch.source);
    if (patch.purchaseCountry !== undefined && patch.purchaseCountry !== o.purchase_country) {
      // it decides how the commission is computed: after confirmation only an approver may change it, and the change is audited
      if (o.confirmed_at && !can(c.actor, 'orders.approve_adjustment')) throw forbidden('تغيير مستودع الشحن بعد تأكيد الطلب يتطلب صلاحية الاعتماد');
      assertShipFrom(patch.purchaseCountry);
      set('purchase_country', patch.purchaseCountry);
      if (o.confirmed_at) await audit(c, { action: 'order.ship_from', entityType: 'orders', entityId: id, before: { purchaseCountry: o.purchase_country }, after: { purchaseCountry: patch.purchaseCountry } });
    }
    if (patch.destinationCountry !== undefined) set('destination_country', patch.destinationCountry);
    if (patch.shippingMethod !== undefined) set('shipping_method', patch.shippingMethod);
    if (patch.governorate !== undefined) set('delivery_governorate', patch.governorate);
    if (patch.address !== undefined) set('delivery_address', patch.address);
    if (patch.addressId !== undefined) set('address_id', patch.addressId);
    if (patch.internalNotes !== undefined) set('internal_notes', patch.internalNotes);
    if (patch.customerNotes !== undefined) set('customer_notes', patch.customerNotes);
    if (patch.expectedAt !== undefined) set('expected_at', patch.expectedAt);
    if (patch.depositRequired !== undefined) {
      const d = D(patch.depositRequired);
      if (d.isNaN() || d.isNeg()) throw badRequest('INVALID_DEPOSIT', 'قيمة العربون غير صالحة');
      set('deposit_required', d.toString());
    }
    if (patch.serviceType !== undefined || patch.currency !== undefined || patch.fxRate !== undefined) {
      const hasPayments = (await tx.query('SELECT 1 FROM payments WHERE order_id = $1 LIMIT 1', [id])).rowCount > 0;
      const hasPurchases = (await tx.query('SELECT 1 FROM purchase_items pi JOIN order_items oi ON oi.id = pi.order_item_id WHERE oi.order_id = $1 LIMIT 1', [id])).rowCount > 0;
      if (patch.serviceType !== undefined && patch.serviceType !== o.service_type) {
        if (!o.is_draft && hasPurchases) throw conflict('LOCKED', 'لا يمكن تغيير نوع الخدمة بعد تسجيل مشتريات');
        if (o.service_type === 'shipping_only' && !o.legacy_ref) await assertItemsPriced(tx, id);
        set('service_type', patch.serviceType);
      }
      if (patch.currency !== undefined && patch.currency !== o.currency) {
        if (hasPayments || hasPurchases) throw conflict('LOCKED', 'لا يمكن تغيير عملة الطلب بعد وجود دفعات أو مشتريات');
        if (!s.get<string[]>('finance.currencies').includes(patch.currency)) throw badRequest('CURRENCY_DISABLED', 'العملة غير مفعّلة');
        set('currency', patch.currency);
        set('fx_rate', patch.fxRate != null ? D(patch.fxRate).toString() : await requireFx(tx, patch.currency, c.now()));
      } else if (patch.fxRate !== undefined) {
        if (hasPayments || hasPurchases) throw conflict('LOCKED', 'سعر الصرف مقفل بعد وجود دفعات أو مشتريات');
        if (!can(c.actor, 'fx.manage')) throw forbidden();
        set('fx_rate', D(patch.fxRate).toString());
      }
    }
    if (sets.length) {
      vals.push(id);
      await tx.query(`UPDATE orders SET ${sets.join(', ')}, version = version + 1 WHERE id = $${vals.length}`, vals);
    }
    void vis;
    return refreshOrder(tx, id, { actorId: c.actor!.id, now: c.now() });
  });
}

/** Units that are already committed (bought or physically with us) and therefore cannot be cancelled / removed from the order. */
async function committedQty(q: ReturnType<typeof reader>, itemId: string): Promise<number> {
  const r = (
    await q.query<{ purchased: number; packaged: number }>(
      `SELECT COALESCE((SELECT SUM(pi.qty) FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id WHERE pi.order_item_id = $1 AND NOT pi.cancelled AND p.status <> 'cancelled'), 0)::int AS purchased,
              COALESCE((SELECT SUM(pk.qty - pk.qty_lost) FROM package_items pk WHERE pk.order_item_id = $1), 0)::int AS packaged`,
      [itemId],
    )
  ).rows[0];
  return Math.max(r.purchased, r.packaged);
}

export async function addItem(ctx: Ctx, orderId: string, item: ItemInputDto, expectedVersion?: number) {
  assertCan(ctx, 'orders.edit');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, orderId, { lock: true });
    const o = await lockRow(tx, 'orders', orderId, expectedVersion);
    if (o.cancelled_at) throw conflict('ORDER_CANCELLED', 'الطلب ملغي');
    if (o.derived_status === 'delivered') throw conflict('ORDER_DELIVERED', 'الطلب مُسلَّم بالكامل. أنشئ طلباً جديداً.');
    validateItem(item, o.service_type);
    assertSitePrice(item.sitePrice, o.service_type, item.name.trim());
    if (o.confirmed_at && !(await getSetting<boolean>(tx, 'orders.allow_edit_after_purchase')) && !can(c.actor, 'orders.approve_adjustment')) {
      throw forbidden('إضافة بنود بعد تأكيد الطلب تتطلب صلاحية الاعتماد');
    }
    const b = await resolveBuyFields(c, item);
    const st = await resolveSiteFields(c, item, tx);
    await assertAttachmentUsable(c, item.imageAttachmentId);
    const pos = (await tx.query<{ p: number }>('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM order_items WHERE order_id = $1', [orderId])).rows[0].p;
    const r = await tx.query<{ id: string }>(
      `INSERT INTO order_items(order_id, position, name, url, image_attachment_id, qty, sell_unit_price, buy_unit_price, buy_currency, buy_fx_rate, supplier_order_ref, is_customer_owned, notes,
                               site_unit_price, site_currency, site_fx_rate)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [orderId, pos, item.name.trim(), item.url ?? null, item.imageAttachmentId ?? null, item.qty, D(item.sellUnitPrice).toString(), b.unit, b.ccy, b.fx, item.supplierOrderRef ?? null, !!item.isCustomerOwned, item.notes ?? null,
       st.unit, st.ccy, st.fx],
    );
    await linkAttachment(c, item.imageAttachmentId, 'order_items', r.rows[0].id);
    await bump(tx, 'orders', orderId);
    await refreshOrder(tx, orderId, { actorId: c.actor!.id, now: c.now() });
    return { id: r.rows[0].id };
  });
}

function assertLink(url: string | null | undefined) {
  if (url && !/^https?:\/\//i.test(url)) throw badRequest('INVALID_URL', 'رابط المنتج يجب أن يبدأ بـ http أو https');
}

export async function updateItem(
  ctx: Ctx,
  itemId: string,
  patch: Partial<Pick<ItemInputDto, 'name' | 'url' | 'qty' | 'sellUnitPrice' | 'buyUnitPrice' | 'buyCurrency' | 'buyFxRate' | 'supplierOrderRef' | 'notes' | 'sitePrice' | 'siteCurrency'>>,
  expectedVersion?: number,
) {
  assertCan(ctx, 'orders.edit');
  return inTx(ctx, async (tx, c) => {
    const it = (await tx.query<any>('SELECT * FROM order_items WHERE id = $1 FOR UPDATE', [itemId])).rows[0];
    if (!it) throw notFound('البند');
    await visibleOrder(c, it.order_id, { lock: true });
    const o = await lockRow(tx, 'orders', it.order_id, expectedVersion);
    if (o.cancelled_at) throw conflict('ORDER_CANCELLED', 'الطلب ملغي');
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    const allowAfter = await getSetting<boolean>(tx, 'orders.allow_edit_after_purchase');
    const committed = await committedQty(tx, itemId);
    if (patch.name !== undefined) set('name', patch.name.trim());
    if (patch.url !== undefined) {
      assertLink(patch.url);
      set('url', patch.url || null);
    }
    if (patch.notes !== undefined) set('notes', patch.notes);
    if (patch.qty !== undefined) {
      if (!Number.isInteger(patch.qty) || patch.qty <= 0) throw badRequest('INVALID_QTY', 'الكمية غير صالحة');
      if (patch.qty - it.qty_cancelled - it.qty_returned < committed) throw unprocessable('QTY_BELOW_COMMITTED', `لا يمكن تقليل الكمية عن ${committed + it.qty_cancelled + it.qty_returned} (تم شراء/استلام ${committed}). أبطل المشتريات أولاً.`);
      if (o.confirmed_at && committed > 0 && !allowAfter) throw forbidden('تعديل الكمية بعد الشراء غير مسموح (يمكن تفعيله من الإعدادات)');
      set('qty', patch.qty);
    }
    if (patch.sellUnitPrice !== undefined) {
      const p = D(patch.sellUnitPrice);
      if (p.isNaN() || p.isNeg()) throw badRequest('INVALID_PRICE', 'سعر البيع غير صالح');
      if (o.confirmed_at && !can(c.actor, 'orders.approve_adjustment')) throw forbidden('تعديل سعر البيع بعد التأكيد يتطلب صلاحية الاعتماد — استخدم طلب خصم/تعديل');
      set('sell_unit_price', p.toString());
    }
    if (patch.sitePrice !== undefined || patch.siteCurrency !== undefined) {
      // it decides the employee's commission: after confirmation only an approver may change it, and the change is audited
      if (o.confirmed_at && !can(c.actor, 'orders.approve_adjustment')) throw forbidden('تعديل سعر الموقع بعد تأكيد الطلب يتطلب صلاحية الاعتماد');
      if (patch.sitePrice != null && (D(patch.sitePrice).isNaN() || D(patch.sitePrice).isNeg())) throw badRequest('INVALID_PRICE', 'سعر الموقع غير صالح');
      const price = patch.sitePrice !== undefined ? patch.sitePrice : it.site_unit_price;
      if (!it.is_customer_owned) assertSitePrice(price, o.service_type, it.name);
      const st = await resolveSiteFields(c, { sitePrice: price, siteCurrency: patch.siteCurrency ?? it.site_currency }, tx);
      set('site_unit_price', st.unit);
      set('site_currency', st.ccy);
      set('site_fx_rate', st.fx);
      if (o.confirmed_at) {
        await audit(c, { action: 'order.site_price', entityType: 'order_items', entityId: itemId, after: { from: it.site_unit_price, fromCurrency: it.site_currency, to: st.unit, toCurrency: st.ccy } });
      }
    }
    if (patch.buyUnitPrice !== undefined || patch.buyCurrency !== undefined || patch.buyFxRate !== undefined || patch.supplierOrderRef !== undefined) {
      if (!can(c.actor, 'orders.view_costs')) throw forbidden('لا تملك صلاحية تعديل بيانات الشراء');
      if (patch.buyUnitPrice !== undefined) {
        if (patch.buyUnitPrice === null) {
          set('buy_unit_price', null);
          set('buy_currency', null);
          set('buy_fx_rate', null);
        } else {
          const b = await resolveBuyFields(c, { name: it.name, qty: 1, sellUnitPrice: 0, buyUnitPrice: patch.buyUnitPrice, buyCurrency: patch.buyCurrency ?? it.buy_currency, buyFxRate: patch.buyFxRate });
          set('buy_unit_price', b.unit);
          set('buy_currency', b.ccy);
          set('buy_fx_rate', b.fx);
        }
      }
      if (patch.supplierOrderRef !== undefined) set('supplier_order_ref', patch.supplierOrderRef);
    }
    if (sets.length) {
      vals.push(itemId);
      await tx.query(`UPDATE order_items SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
      await bump(tx, 'orders', it.order_id);
    }
    return refreshOrder(tx, it.order_id, { actorId: c.actor!.id, now: c.now() });
  });
}

/** Cancels part (or all) of an item's quantity. Only units that are not yet bought / received can be cancelled. */
export async function cancelItemQty(ctx: Ctx, itemId: string, qty: number, reason: string) {
  assertCan(ctx, 'orders.cancel');
  if (!Number.isInteger(qty) || qty <= 0) throw badRequest('INVALID_QTY', 'الكمية غير صالحة');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    const it = (await tx.query<any>('SELECT * FROM order_items WHERE id = $1 FOR UPDATE', [itemId])).rows[0];
    if (!it) throw notFound('البند');
    await visibleOrder(c, it.order_id, { lock: true });
    const committed = await committedQty(tx, itemId);
    const available = it.qty - it.qty_cancelled - it.qty_returned - committed;
    if (qty > available) {
      throw unprocessable('QTY_COMMITTED', available > 0 ? `يمكن إلغاء ${available} فقط؛ البقية تم شراؤها أو استلامها.` : 'تم شراء/استلام كل الكمية. أبطل الشراء أولاً أو سجّل مرتجعاً.');
    }
    await tx.query('UPDATE order_items SET qty_cancelled = qty_cancelled + $2 WHERE id = $1', [itemId, qty]);
    await bump(tx, 'orders', it.order_id);
    await audit(c, { action: 'order.item_cancel', entityType: 'order_items', entityId: itemId, after: { qty }, reason });
    return refreshOrder(tx, it.order_id, { actorId: c.actor!.id, now: c.now() });
  });
}

export async function removeDraftItem(ctx: Ctx, itemId: string) {
  assertCan(ctx, 'orders.edit');
  return inTx(ctx, async (tx, c) => {
    const it = (await tx.query<any>('SELECT order_id FROM order_items WHERE id = $1 FOR UPDATE', [itemId])).rows[0];
    if (!it) throw notFound('البند');
    await visibleOrder(c, it.order_id, { lock: true });
    const o = await lockRow(tx, 'orders', it.order_id);
    if (!o.is_draft) throw conflict('NOT_DRAFT', 'يمكن حذف البنود من المسودة فقط؛ استخدم الإلغاء بعد ذلك');
    await tx.query('DELETE FROM order_items WHERE id = $1', [itemId]);
    await bump(tx, 'orders', it.order_id);
  });
}

// ───────────────────────── lifecycle ─────────────────────────
export async function confirmOrder(ctx: Ctx, id: string, opts: { overrideReason?: string; expectedVersion?: number } = {}) {
  assertCan(ctx, 'orders.confirm');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    const o = await lockRow(tx, 'orders', id, opts.expectedVersion);
    if (o.is_draft) throw conflict('IS_DRAFT', 'أرسل المسودة أولاً');
    if (o.cancelled_at) throw conflict('ORDER_CANCELLED', 'الطلب ملغي');
    if (o.confirmed_at) throw conflict('ALREADY_CONFIRMED', 'الطلب مؤكد مسبقاً');
    const fin = (await loadOrderFinance(tx, [id])).get(id)!;
    if (fin.netValueCcy.lte(0)) throw unprocessable('NO_VALUE', 'لا يمكن تأكيد طلب قيمته صفر. أدخل الأسعار أو رسوم الشحن.');
    await assertConsentToConfirm(tx, id);
    let overridden: string | null = null;
    const need = (await getSetting<boolean>(tx, 'orders.require_deposit_to_confirm')) && D(o.deposit_required).gt(0) && !fin.depositSatisfied;
    if (need) {
      if (!can(c.actor, 'orders.confirm_without_deposit')) throw unprocessable('DEPOSIT_REQUIRED', 'لا يمكن تأكيد الطلب قبل اعتماد العربون. اطلب الاستثناء من الإدارة.');
      if (!opts.overrideReason?.trim()) throw badRequest('OVERRIDE_REASON_REQUIRED', 'سبب تأكيد الطلب دون عربون مطلوب');
      overridden = opts.overrideReason.trim();
    }
    await tx.query('UPDATE orders SET confirmed_at = $2, confirmed_by = $3, confirm_override_reason = $4, version = version + 1 WHERE id = $1', [id, c.now(), c.actor!.id, overridden]);
    if (overridden) await audit(c, { action: 'order.confirm_without_deposit', entityType: 'orders', entityId: id, reason: overridden });
    return refreshOrder(tx, id, { actorId: c.actor!.id, now: c.now() });
  });
}

/**
 * The customer's own approval on the link is the go-ahead: the order becomes ready to buy at once, without waiting for the cash box holder to
 * confirm the deposit (they are still asked, and the money counts only then). Where the management wants the deposit first
 * (`orders.require_deposit_to_confirm`) the order stays, and goes on by itself once the deposit is approved.
 */
export async function confirmApproved(tx: Queryable, id: string, now: Date): Promise<boolean> {
  const o = (await tx.query<any>('SELECT is_draft, cancelled_at, confirmed_at, deposit_required FROM orders WHERE id = $1 FOR UPDATE', [id])).rows[0];
  if (!o || o.is_draft || o.cancelled_at || o.confirmed_at) return false;
  if ((await consentOf(tx, id)).state !== 'approved') return false;
  const fin = (await loadOrderFinance(tx, [id])).get(id)!;
  if (fin.netValueCcy.lte(0)) return false;
  if (D(o.deposit_required).gt(0) && !fin.depositSatisfied && (await getSetting<boolean>(tx, 'orders.require_deposit_to_confirm'))) return false;
  await tx.query('UPDATE orders SET confirmed_at = $2, version = version + 1 WHERE id = $1', [id, now]); // confirmed_by stays empty: nobody here pressed it
  await refreshOrder(tx, id, { now });
  return true;
}

/** Orders approved by the customer and still waiting (approved before this rule, or whose deposit was needed first): they go on now. */
export async function confirmApprovedOrders(db: Db, now = new Date()): Promise<number> {
  const ids = (
    await db.query<{ id: string }>(
      `SELECT o.id FROM orders o WHERE NOT o.is_draft AND o.cancelled_at IS NULL AND o.confirmed_at IS NULL
          AND (SELECT oc.kind FROM order_consents oc WHERE oc.order_id = o.id ORDER BY oc.id DESC LIMIT 1) = 'approved'`,
    )
  ).rows;
  let n = 0;
  for (const { id } of ids) if (await inTx(makeCtx(db, null, { now: () => now }), (tx) => confirmApproved(tx, id, now))) n++;
  return n;
}

/** Management goes ahead without the customer's answer on the link (e.g. they agreed by phone): always with a written reason. */
export async function waiveConsent(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'orders.confirm_without_consent');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب المتابعة دون موافقة الزبون مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    const info = await consentOf(tx, id);
    if (!info.needed) throw conflict('CONSENT_NOT_NEEDED', 'هذا الطلب لا ينتظر موافقة الزبون');
    await insertConsent(tx, id, info, { kind: 'waived', note: reason.trim(), actorId: c.actor!.id, at: c.now() });
    await audit(c, { action: 'order.consent_waived', entityType: 'orders', entityId: id, reason });
    return { state: 'waived' as const };
  });
}

/** Every answer kept on the order with what was shown at that moment: the proof of what the customer agreed to. */
export async function listConsents(ctx: Ctx, id: string) {
  assertCan(ctx, 'orders.view_prices');
  await visibleOrder(ctx, id);
  const rows = (
    await reader(ctx).query<any>(
      `SELECT oc.id, oc.kind, oc.snapshot, oc.policy_text, oc.note, oc.ip, oc.user_agent, oc.created_at, u.full_name AS by_name
         FROM order_consents oc LEFT JOIN users u ON u.id = oc.actor_id WHERE oc.order_id = $1 ORDER BY oc.id DESC`,
      [id],
    )
  ).rows;
  const tech = can(ctx.actor, 'audit.view'); // where the answer came from is personal data: only for people who read the audit log
  return rows.map((r) => ({
    id: String(r.id), kind: r.kind as 'approved' | 'changes' | 'waived', at: r.created_at, note: r.note, byName: r.by_name, snapshot: r.snapshot as OrderTermsView, policy: r.policy_text as string,
    ip: tech ? r.ip : null, userAgent: tech ? r.user_agent : null,
  }));
}

export async function cancelOrder(ctx: Ctx, id: string, reason: string) {
  assertCan(ctx, 'orders.cancel');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإلغاء مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    const o = await lockRow(tx, 'orders', id);
    if (o.cancelled_at) throw conflict('ALREADY_CANCELLED', 'الطلب ملغي مسبقاً');
    if (o.derived_status === 'delivered') throw conflict('ORDER_DELIVERED', 'الطلب مُسلَّم؛ استخدم المرتجعات');
    const items = (await tx.query<{ id: string }>('SELECT id FROM order_items WHERE order_id = $1', [id])).rows;
    for (const it of items) {
      if ((await committedQty(tx, it.id)) > 0) throw unprocessable('HAS_COMMITMENTS', 'يوجد شراء أو طرود مرتبطة بالطلب. أبطل المشتريات/الطرود أولاً ثم ألغِ الطلب.');
    }
    await tx.query('UPDATE orders SET cancelled_at = $2, cancel_reason = $3, version = version + 1 WHERE id = $1', [id, c.now(), reason.trim()]);
    await audit(c, { action: 'order.cancel', entityType: 'orders', entityId: id, reason });
    return refreshOrder(tx, id, { actorId: c.actor!.id, now: c.now() });
  });
}

export async function reassignSales(ctx: Ctx, id: string, salesId: string | null, reason: string) {
  assertCan(ctx, 'orders.reassign');
  if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب النقل مطلوب');
  return inTx({ ...ctx, reason }, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    if (salesId && !(await tx.query('SELECT 1 FROM users WHERE id = $1 AND is_active', [salesId])).rowCount) throw notFound('الموظف');
    await tx.query('UPDATE orders SET sales_id = $2, version = version + 1 WHERE id = $1', [id, salesId]);
    await audit(c, { action: 'order.reassign', entityType: 'orders', entityId: id, after: { salesId }, reason });
  });
}

export async function setPaused(ctx: Ctx, id: string, paused: boolean, reason?: string) {
  assertCan(ctx, 'orders.edit');
  if (paused && !reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب الإيقاف مطلوب');
  await inTx(ctx, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    await tx.query('UPDATE orders SET is_paused = $2, pause_reason = $3, version = version + 1 WHERE id = $1', [id, paused, paused ? reason!.trim() : null]);
  });
}

export async function setDisputeStatus(ctx: Ctx, id: string, status: 'none' | 'open' | 'resolved', note?: string) {
  assertCan(ctx, 'exceptions.manage');
  await inTx(ctx, async (tx, c) => {
    await visibleOrder(c, id, { lock: true });
    await tx.query('UPDATE orders SET dispute_status = $2 WHERE id = $1', [id, status]);
    await audit(c, { action: 'order.dispute', entityType: 'orders', entityId: id, after: { status }, reason: note ?? null });
  });
}

/** Accountant sign-off after delivery + settlement (a commission eligibility option). */
export async function approveAccounting(ctx: Ctx, id: string) {
  assertCan(ctx, 'orders.approve_accounting');
  await inTx(ctx, async (tx, c) => {
    const o = await lockRow(tx, 'orders', id);
    if (!['delivered', 'cancelled'].includes(o.derived_status)) throw unprocessable('NOT_FINISHED', 'الاعتماد المحاسبي بعد التسليم الكامل أو الإلغاء فقط');
    const fin = (await loadOrderFinance(tx, [id])).get(id)!;
    if (o.derived_status === 'delivered' && fin.balance.remaining.gt(0)) throw unprocessable('BALANCE_DUE', `يوجد رصيد غير مسدد: ${fin.balance.remaining.toFixed(2)} ${fin.currency}`);
    await tx.query('UPDATE orders SET accounting_approved_at = $2, accounting_approved_by = $3, version = version + 1 WHERE id = $1', [id, c.now(), c.actor!.id]);
  });
}

// ───────────────────────── adjustments (discounts / surcharges) ─────────────────────────
export async function proposeAdjustment(ctx: Ctx, orderId: string, input: { kind: 'discount' | 'surcharge' | 'shipping_fee' | 'other'; amount: string | number; reason: string }) {
  assertCan(ctx, 'orders.adjust');
  const amount = D(input.amount);
  if (amount.isNaN() || amount.lte(0)) throw badRequest('INVALID_AMOUNT', 'المبلغ يجب أن يكون أكبر من صفر');
  if (!input.reason?.trim()) throw badRequest('REASON_REQUIRED', 'سبب التعديل مطلوب');
  return inTx(ctx, async (tx, c) => {
    await visibleOrder(c, orderId, { lock: true });
    const o = await lockRow(tx, 'orders', orderId);
    if (o.cancelled_at) throw conflict('ORDER_CANCELLED', 'الطلب ملغي');
    const fin = (await loadOrderFinance(tx, [orderId])).get(orderId)!;
    const gross = fin.money.itemsSellUsd.times(D(o.fx_rate));
    let status: 'pending' | 'approved' = 'pending';
    if (can(c.actor, 'orders.approve_adjustment')) status = 'approved';
    else if (input.kind === 'discount') {
      const limit = await getSetting<number>(tx, 'orders.sales_discount_limit_pct');
      if (limit > 0 && gross.gt(0) && amount.div(gross).times(100).lte(limit)) status = 'approved';
    }
    const r = await tx.query<{ id: string }>(
      `INSERT INTO order_adjustments(order_id, kind, amount, reason, status, created_by, approved_by, approved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [orderId, input.kind, amount.toString(), input.reason.trim(), status, c.actor!.id, status === 'approved' ? c.actor!.id : null, status === 'approved' ? c.now() : null],
    );
    await bump(tx, 'orders', orderId);
    await refreshOrder(tx, orderId, { actorId: c.actor!.id, now: c.now() });
    return { id: r.rows[0].id, status };
  });
}

export async function decideAdjustment(ctx: Ctx, adjustmentId: string, decision: 'approved' | 'rejected') {
  assertCan(ctx, 'orders.approve_adjustment');
  return inTx(ctx, async (tx, c) => {
    const a = (await tx.query<any>('SELECT * FROM order_adjustments WHERE id = $1 FOR UPDATE', [adjustmentId])).rows[0];
    if (!a) throw notFound('التعديل');
    await visibleOrder(c, a.order_id, { lock: true });
    if (a.status !== 'pending') throw conflict('ALREADY_DECIDED', 'تم البت في هذا الطلب مسبقاً');
    if ((await getSetting<boolean>(tx, 'finance.segregation_of_duties')) && a.created_by === c.actor!.id) {
      throw forbidden('لا يمكنك اعتماد تعديل أنشأته بنفسك (الفصل بين الصلاحيات)');
    }
    await tx.query('UPDATE order_adjustments SET status = $2, approved_by = $3, approved_at = $4 WHERE id = $1', [adjustmentId, decision, c.actor!.id, c.now()]);
    await bump(tx, 'orders', a.order_id);
    await refreshOrder(tx, a.order_id, { actorId: c.actor!.id, now: c.now() });
  });
}

export { fxAt };
