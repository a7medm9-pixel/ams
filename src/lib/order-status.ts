/**
 * Order status model (spec §5.1). The overall status is DERIVED from the state of the quantities,
 * packages and shipments — never from a fixed progress percentage.
 * Payment status and dispute status are separate dimensions.
 */
export const STAGES = [
  'received',
  'awaiting_deposit',
  'confirmed',
  'purchased',
  'supplier_transit',
  'origin_received',
  'preparing',
  'international_transit',
  'customs',
  'destination_received',
  'ready_for_delivery',
  'out_for_delivery',
  'delivered',
] as const;
export type Stage = (typeof STAGES)[number];
export type OrderStatus = Stage | 'draft' | 'cancelled';
export const STAGE_INDEX = Object.fromEntries(STAGES.map((s, i) => [s, i])) as Record<Stage, number>;

/** Customer-facing wording — exactly the texts in spec §5.1. */
export const STAGE_LABEL_AR: Record<Stage, string> = {
  received: 'تم استلام طلبك',
  awaiting_deposit: 'بانتظار تأكيد الدفع',
  confirmed: 'تم تأكيد الطلب',
  purchased: 'تم شراء منتجاتك',
  supplier_transit: 'في الطريق إلى مستودعنا',
  origin_received: 'وصل إلى مستودعنا',
  preparing: 'قيد التجهيز للشحن',
  international_transit: 'في الطريق إلى سوريا',
  customs: 'قيد إجراءات التخليص',
  destination_received: 'وصل إلى مستودع دمشق',
  ready_for_delivery: 'جاهز للتسليم',
  out_for_delivery: 'خرج للتوصيل',
  delivered: 'تم تسليم طلبك',
};
export const STAGE_LABEL_EN: Record<Stage, string> = {
  received: 'Order received',
  awaiting_deposit: 'Awaiting payment confirmation',
  confirmed: 'Order confirmed',
  purchased: 'Items purchased',
  supplier_transit: 'On the way to our warehouse',
  origin_received: 'Arrived at our warehouse',
  preparing: 'Preparing for shipment',
  international_transit: 'On the way to Syria',
  customs: 'Customs clearance in progress',
  destination_received: 'Arrived at the Damascus warehouse',
  ready_for_delivery: 'Ready for delivery',
  out_for_delivery: 'Out for delivery',
  delivered: 'Delivered',
};
export const STATUS_LABEL_AR: Record<OrderStatus, string> = {
  ...STAGE_LABEL_AR,
  draft: 'مسودة',
  cancelled: 'ملغي',
};
/** Neutral wording for staff screens, reports and exports (the customer wording above addresses the customer directly). */
export const STATUS_LABEL_STAFF_AR: Record<OrderStatus, string> = {
  draft: 'مسودة',
  received: 'مستلم',
  awaiting_deposit: 'بانتظار الدفعة',
  confirmed: 'مؤكد',
  purchased: 'تم الشراء',
  supplier_transit: 'في الطريق إلى المستودع',
  origin_received: 'وصل مستودع المنشأ',
  preparing: 'قيد التجهيز للشحن',
  international_transit: 'في الشحن الدولي',
  customs: 'قيد التخليص',
  destination_received: 'وصل مستودع دمشق',
  ready_for_delivery: 'جاهز للتسليم',
  out_for_delivery: 'خرج للتوصيل',
  delivered: 'تم التسليم',
  cancelled: 'ملغي',
};

type PkgStage = 'origin_received' | 'preparing' | 'international_transit' | 'customs' | 'destination_received' | 'ready_for_delivery' | 'out_for_delivery';
export const PKG_STAGES: PkgStage[] = ['origin_received', 'preparing', 'international_transit', 'customs', 'destination_received', 'ready_for_delivery', 'out_for_delivery'];

export interface ItemUnits {
  qty: number;
  cancelled: number;
  returned: number;
  customerOwned: boolean;
  /** units bought from a supplier whose purchase is still 'ordered' (supplier has not shipped yet) */
  purchasedOrdered: number;
  /** units bought and shipped by the supplier / on their way to our warehouse and not yet packaged */
  purchasedShipped: number;
  /** units currently inside packages, by package status (excludes delivered / lost / returned units) */
  pkg: Partial<Record<PkgStage, number>>;
  /** units delivered to the customer (net of returns) */
  delivered: number;
}

export interface OrderUnitsInput {
  isDraft: boolean;
  confirmed: boolean;
  depositRequired: boolean;
  depositSatisfied: boolean;
  items: ItemUnits[];
}

export interface DerivedStatus {
  status: OrderStatus;
  /** units that should reach the customer (ordered − cancelled − returned) */
  total: number;
  delivered: number;
  /** undelivered units by the stage they are currently at */
  byStage: Partial<Record<Stage, number>>;
  /** units that reached (or passed) each stage, delivered units included */
  reached: Partial<Record<Stage, number>>;
  partial: boolean;
  complete: boolean;
}

export function deriveOrderStatus(input: OrderUnitsInput): DerivedStatus {
  const byStage: Partial<Record<Stage, number>> = {};
  const add = (s: Stage, n: number) => {
    if (n > 0) byStage[s] = (byStage[s] ?? 0) + n;
  };
  let total = 0;
  let delivered = 0;
  const preStage: Stage = input.depositRequired && !input.depositSatisfied ? 'awaiting_deposit' : 'received';

  for (const it of input.items) {
    const netActive = Math.max(it.qty - it.cancelled - it.returned, 0);
    total += netActive;
    const del = Math.min(it.delivered, netActive);
    delivered += del;
    const inPkgs = PKG_STAGES.reduce((a, s) => a + (it.pkg[s] ?? 0), 0);
    const remaining = netActive - del;
    if (!input.confirmed) {
      add(preStage, remaining);
      continue;
    }
    for (const s of PKG_STAGES) add(s, it.pkg[s] ?? 0);
    const unpackaged = Math.max(remaining - inPkgs, 0);
    const shipped = it.customerOwned ? 0 : Math.min(it.purchasedShipped, unpackaged);
    const ordered = it.customerOwned ? 0 : Math.min(it.purchasedOrdered, unpackaged - shipped);
    add('supplier_transit', shipped);
    add('purchased', ordered);
    add('confirmed', unpackaged - shipped - ordered);
  }

  let status: OrderStatus;
  if (input.isDraft) status = 'draft';
  else if (total === 0) status = 'cancelled';
  else if (delivered >= total) status = 'delivered';
  else {
    const present = (Object.keys(byStage) as Stage[]).filter((s) => (byStage[s] ?? 0) > 0);
    status = present.sort((a, b) => STAGE_INDEX[a] - STAGE_INDEX[b])[0] ?? 'received';
  }

  const reached: Partial<Record<Stage, number>> = {};
  for (const s of STAGES) {
    let n = delivered;
    for (const k of Object.keys(byStage) as Stage[]) if (STAGE_INDEX[k] >= STAGE_INDEX[s]) n += byStage[k] ?? 0;
    if (n > 0) reached[s] = n;
  }
  const distinct = Object.keys(byStage).length + (delivered > 0 ? 1 : 0);
  return { status, total, delivered, byStage, reached, partial: distinct > 1, complete: status === 'delivered' };
}

/** The customer's own answer on the approval link: not asked yet, approved, asked for a change, void because the order changed, or skipped by management. */
export type ConsentState = 'none' | 'approved' | 'changes' | 'stale' | 'waived';

/** "Required action" shown in the staff order list (spec §12). */
export function requiredAction(o: {
  status: OrderStatus;
  serviceType: 'retail' | 'wholesale' | 'shipping_only';
  remainingUsd: number | null;
  paused?: boolean;
  hasOpenException?: boolean;
  /** the customer's approval, only when it is still needed or was given and the order is not confirmed yet */
  consent?: { needed: boolean; state: ConsentState; valid: boolean } | null;
}): string {
  if (o.paused) return 'الطلب متوقف مؤقتاً — راجع السبب';
  if (o.hasOpenException) return 'حالة استثنائية مفتوحة — معالجة';
  if (o.consent?.needed) {
    if (o.consent.state === 'changes') return 'الزبون طلب تعديلاً — راجع ملاحظته';
    if (o.consent.state === 'stale') return 'تغيّر الطلب — أعد إرساله للزبون ليوافق';
    return 'بانتظار موافقة الزبون';
  }
  if (o.consent?.valid && o.status === 'received') return 'الزبون وافق — جاهز للتأكيد';
  switch (o.status) {
    case 'draft':
      return 'إكمال المسودة وتأكيد الطلب';
    case 'received':
      return 'تسعير الطلب وطلب العربون';
    case 'awaiting_deposit':
      return 'متابعة العربون مع العميل';
    case 'confirmed':
      return o.serviceType === 'shipping_only' ? 'بانتظار وصول بضاعة العميل' : 'جاهز للشراء';
    case 'purchased':
      return 'متابعة المورد حتى الشحن';
    case 'supplier_transit':
      return 'بانتظار الاستلام في المستودع';
    case 'origin_received':
      return 'إضافة الطرد إلى شحنة';
    case 'preparing':
      return 'بانتظار مغادرة الشحنة';
    case 'international_transit':
    case 'customs':
      return 'بانتظار وصول الشحنة';
    case 'destination_received':
      return 'تجهيز للتسليم والتواصل مع العميل';
    case 'ready_for_delivery':
      return 'إسناد إلى مندوب';
    case 'out_for_delivery':
      return 'بانتظار نتيجة التسليم';
    case 'delivered':
      return o.remainingUsd !== null && o.remainingUsd > 0 ? 'تحصيل المتبقي' : 'متابعة رضا العميل';
    case 'cancelled':
      return '—';
  }
}
