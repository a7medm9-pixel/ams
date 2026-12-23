'use client';
import { useMemo } from 'react';
import { useUrlParams } from '@/ui/hooks';
import { Empty, PageHead, Tabs } from '@/ui/kit';
import { useSession } from '@/ui/session';
import { CommissionRateTab } from './commission-rate';
import { ImportsTab } from './imports';
import { RegistryTab } from './settings-registry';
import { ExpenseCategoriesTab, NotificationsTab, SystemTab, TaskRulesTab } from './settings-ops';

type Tab = 'policies' | 'commission' | 'tasks' | 'notifications' | 'expenses' | 'imports' | 'system';

/**
 * /app/settings — everything an administrator may change without touching code: commercial and operational policies,
 * task rules, customer-message templates (and the honest state of the WhatsApp channel), expense categories, and data imports.
 */
export function SettingsView() {
  const s = useSession();
  const u = useUrlParams();
  const tabs = useMemo(
    () =>
      [
        { key: 'policies' as const, label: 'السياسات والإعدادات', show: s.can('settings.manage') },
        { key: 'commission' as const, label: 'نسبة العمولة', show: s.canAny('commissions.manage', 'commissions.approve') },
        { key: 'tasks' as const, label: 'قواعد المهام', show: s.canAny('tasks.manage', 'settings.manage') },
        { key: 'notifications' as const, label: 'الإشعارات والرسائل', show: s.canAny('notifications.view', 'settings.manage') },
        { key: 'expenses' as const, label: 'فئات المصاريف', show: s.can('settings.manage') },
        { key: 'imports' as const, label: 'استيراد البيانات', show: s.can('imports.manage') },
        { key: 'system' as const, label: 'حالة النظام والنسخ الاحتياطي', show: s.can('settings.manage') },
      ].map((t) => ({ ...t, hidden: !t.show })),
    [s],
  );
  const visible = tabs.filter((t) => t.show);
  if (!visible.length) {
    return (
      <>
        <PageHead title="الإعدادات" />
        <Empty title="لا تملك صلاحية الإعدادات" hint="تواصل مع مدير النظام إن احتجت تعديل السياسات أو استيراد البيانات." icon="lock" />
      </>
    );
  }
  const wanted = u.get('tab') as Tab;
  const tab: Tab = visible.some((t) => t.key === wanted) ? wanted : visible[0].key;
  const go = (k: Tab) => u.set({ tab: k, g: '', q: '', page: '', sort: '', dir: '', status: '' });

  return (
    <>
      <PageHead title="الإعدادات" sub="السياسات التجارية، قواعد المهام، قوالب الرسائل، فئات المصاريف واستيراد البيانات — كلها قابلة للتعديل دون تغيير الكود" />
      <Tabs tabs={tabs} value={tab} onChange={go} label="أقسام الإعدادات" />
      {tab === 'policies' && <RegistryTab />}
      {tab === 'commission' && <CommissionRateTab />}
      {tab === 'tasks' && <TaskRulesTab />}
      {tab === 'notifications' && <NotificationsTab />}
      {tab === 'expenses' && <ExpenseCategoriesTab />}
      {tab === 'imports' && <ImportsTab />}
      {tab === 'system' && <SystemTab />}
    </>
  );
}
