'use client';
import { useApi } from '@/ui/hooks';
import { useSession } from '@/ui/session';

/** Where a customer's payment arrived: that decides who confirms it. Shared by the new-order screen and the payment dialog of an order. */
export interface PaymentBox { id: string; name: string; holderName: string; mine: boolean }

/** the money went straight to the management (a transfer to the owner), not into a cash box */
const MANAGEMENT = 'management';

export function usePaymentBoxes() {
  const s = useSession();
  const { data, error } = useApi<PaymentBox[]>(s.can('payments.record') ? '/payments/boxes' : null);
  const find = (value: string | undefined) => (data ?? []).find((b) => b.id === value);
  return {
    loaded: !!data,
    failed: !!error,
    find,
    /** empty when no box is in use: every payment then goes to the management and there is nothing to ask */
    options: data?.length ? [...data.map((b) => ({ value: b.id, label: `${b.name} — ${b.holderName}` })), { value: MANAGEMENT, label: 'للإدارة مباشرة (ليس للصندوق)' }] : [],
    initial: data?.find((b) => b.mine)?.id ?? (data?.length === 1 ? data[0].id : ''),
    /** who has to answer before the payment counts */
    note: (value: string | undefined) => {
      const box = find(value);
      if (box && !box.mine) return `يصل طلب التأكيد إلى ${box.holderName}: لا تُحتسب الدفعة قبل أن يؤكّد استلام المبلغ.`;
      if (box) return 'يدخل المبلغ رصيد صندوقك فوراً.';
      return s.can('payments.approve') ? '' : 'تنتظر الدفعة اعتماد الإدارة أو المحاسب قبل أن تُحتسب.';
    },
  };
}
