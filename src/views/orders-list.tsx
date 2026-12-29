'use client';
import Link from 'next/link';
import { DataTable, type Col, type FilterDef } from '@/ui/table';
import { Icon } from '@/ui/icons';
import { Badge, Money, PageHead, Phone, Ref, StatusBadge } from '@/ui/kit';
import { COUNTRY, ORDER_STATUS, PAYMENT_STATUS, SERVICE_TYPE, SHIPPING_METHOD, flag, optionsOf, optionsOfL } from '@/ui/labels';
import { fmtDate } from '@/ui/format';
import { useSession } from '@/ui/session';
import { useUserOptions } from '@/ui/refs';
import { useUrlParams } from '@/ui/hooks';

export interface OrderRow {
  id: string; ref: string; isDraft: boolean; status: string; statusParts?: { total: number; partial: boolean; delivered: number };
  paymentStatus: string; disputeStatus: string; serviceType: string; currency: string; purchaseCountry: string | null; shippingMethod: string | null;
  paused: boolean; createdAt: string; expectedAt: string | null; salesId: string | null; salesName: string | null;
  customer: { id: string; name: string; phone: string | null } | null; netValue: string | null; paid: string | null; remaining: string | null;
  hasOpenException: boolean; requiredAction: string | null;
}

export function OrdersListView() {
  const s = useSession();
  const u = useUrlParams();
  const canAll = s.can('orders.view_all');
  const users = useUserOptions('sales', canAll);
  const filters: FilterDef[] = [
    { type: 'select', name: 'status', label: 'الحالة', all: 'كل الحالات', options: optionsOfL(ORDER_STATUS) },
    { type: 'select', name: 'paymentStatus', label: 'الدفع', all: 'كل حالات الدفع', options: optionsOfL(PAYMENT_STATUS) },
    { type: 'select', name: 'serviceType', label: 'الخدمة', all: 'كل الخدمات', options: optionsOf(SERVICE_TYPE) },
    { type: 'select', name: 'country', label: 'مستودع الشحن', all: 'كل البلدان', options: s.list('orders.purchase_countries', ['AE', 'CN']).map((c) => ({ value: c, label: `${flag(c)} ${COUNTRY[c] ?? c}` })) },
    { type: 'select', name: 'shippingMethod', label: 'الشحن', all: 'كل طرق الشحن', options: optionsOf(SHIPPING_METHOD) },
    ...(canAll ? ([{ type: 'select', name: 'salesId', label: 'موظف المبيعات', all: 'كل الموظفين', options: users.options }] as FilterDef[]) : []),
    { type: 'date', name: 'from', label: 'من' },
    { type: 'date', name: 'to', label: 'إلى' },
    { type: 'check', name: 'openExceptions', label: 'بها مشكلة مفتوحة' },
    { type: 'check', name: 'includeDrafts', label: 'المسودات' },
  ];
  const scope = u.get('scope');
  const columns: Col<OrderRow>[] = [
    {
      key: 'ref', header: 'رقم الطلب', sort: 'ref', primary: true, nowrap: true,
      cell: (r) => (
        <div>
          <span className="row-nowrap">
            <Ref>{r.ref}</Ref>
            {r.isDraft && <Badge tone="gray">مسودة</Badge>}
            {r.paused && <Badge tone="amber">موقوف</Badge>}
            {r.hasOpenException && <span title="بها مشكلة مفتوحة" style={{ color: 'var(--red)' }}><Icon name="alert" size={15} /></span>}
          </span>
          {r.purchaseCountry && <div className="muted tiny">{flag(r.purchaseCountry)} {COUNTRY[r.purchaseCountry] ?? r.purchaseCountry}</div>}
        </div>
      ),
    },
    {
      key: 'customer', header: 'العميل', label: 'العميل',
      cell: (r) => (
        <div>
          <div style={{ fontWeight: 600 }}>{r.customer?.name ?? '—'}</div>
          <Phone v={r.customer?.phone} />
        </div>
      ),
    },
    {
      key: 'status', header: 'الحالة', sort: 'status',
      cell: (r) => (
        <div className="stack-xs">
          <StatusBadge map={ORDER_STATUS} value={r.status} />
          {r.statusParts?.partial && <span className="small muted">جزئي: {r.statusParts.delivered}/{r.statusParts.total} بند مُسلَّم</span>}
        </div>
      ),
    },
    { key: 'pay', header: 'الدفع', cell: (r) => <StatusBadge map={PAYMENT_STATUS} value={r.paymentStatus} /> },
    { key: 'total', header: 'الإجمالي', sort: 'total', align: 'end', cell: (r) => <Money v={r.netValue} cur={r.currency} /> },
    { key: 'remaining', header: 'المتبقي', align: 'end', hideOnMobile: true, cell: (r) => <Money v={r.remaining} cur={r.currency} /> },
    ...(canAll ? ([{ key: 'sales', header: 'المبيعات', hideOnMobile: true, cell: (r: OrderRow) => r.salesName ?? '—' }] as Col<OrderRow>[]) : []),
    { key: 'action', header: 'المطلوب الآن', hideOnMobile: true, cell: (r) => <span className="small">{r.requiredAction ?? '—'}</span> },
    { key: 'created', header: 'التاريخ', sort: 'created_at', nowrap: true, cell: (r) => <span className="num">{fmtDate(r.createdAt)}</span> },
  ];
  return (
    <>
      <PageHead
        title="الطلبات"
        sub={scope === 'late' ? 'الطلبات المتأخرة عن الموعد المتوقع' : scope === 'active' ? 'الطلبات النشطة (غير المسلّمة وغير الملغاة)' : 'كل الطلبات حسب صلاحياتك'}
        actions={s.can('orders.create') && <Link href="/app/orders/new" className="btn btn-primary"><Icon name="plus" size={16} /> طلب جديد</Link>}
      />
      <DataTable<OrderRow>
        path="/orders"
        columns={columns}
        rowKey={(r) => r.id}
        rowHref={(r) => `/app/orders/${r.id}`}
        filters={filters}
        fixedQuery={{ scope: scope || undefined }}
        defaultSort={{ sort: 'created_at', dir: 'desc' }}
        search="ابحث برقم الطلب أو اسم العميل أو هاتفه أو القطعة"
        exportDataset="orders"
        emptyTitle="لا توجد طلبات"
        emptyHint={s.can('orders.create') ? 'ابدأ بإنشاء أول طلب.' : undefined}
      />
    </>
  );
}
