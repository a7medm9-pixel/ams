'use client';
import { useMemo } from 'react';
import { useApi } from './hooks';
import type { Opt } from './forms';

/** Staff directory as select options. `role` narrows to holders of a role (needs permission to see roles; otherwise returns the whole directory). */
export function useUserOptions(role?: string, enabled = true): { options: Opt[]; byId: Record<string, string>; loading: boolean } {
  const { data, loading } = useApi<{ id: string; full_name: string; roles?: string[]; is_active?: boolean }[]>(enabled ? '/users' : null);
  return useMemo(() => {
    const list = (data ?? []).filter((u) => u.is_active !== false && (!role || !u.roles?.length || u.roles.includes(role)));
    return { options: list.map((u) => ({ value: u.id, label: u.full_name })), byId: Object.fromEntries((data ?? []).map((u) => [u.id, u.full_name])), loading };
  }, [data, role, loading]);
}

export function useWarehouseOptions(enabled = true): { options: Opt[]; rows: { id: string; code: string; name: string; country: string; kind: string; is_active?: boolean }[]; loading: boolean } {
  const { data, loading } = useApi<any[]>(enabled ? '/warehouses' : null);
  return useMemo(() => {
    const rows = (data ?? []).filter((w) => w.is_active !== false);
    return { rows, options: rows.map((w) => ({ value: w.id, label: `${w.name} (${w.code})` })), loading };
  }, [data, loading]);
}

export function useSupplierOptions(enabled = true): { options: Opt[]; loading: boolean; reload: () => void } {
  const { data, loading, reload } = useApi<any[]>(enabled ? '/suppliers' : null);
  return useMemo(() => ({ options: (data ?? []).map((s) => ({ value: s.id, label: s.name })), loading, reload }), [data, loading, reload]);
}
