'use client';
import { downloadUrl, type Query } from './api';
import { MenuButton } from './kit';
import { useSession } from './session';

/**
 * Export menu (Excel / CSV / PDF). The file is produced by the server with the SAME filters and permissions as the screen it is shown on,
 * so what the person downloads is what they are looking at. Hidden for people without the export permission.
 */
export function ExportMenu({ dataset, query, small = true }: { dataset: string; query?: Query; small?: boolean }) {
  const s = useSession();
  if (!s.can('exports.run')) return null;
  return (
    <MenuButton
      label="تصدير"
      icon="download"
      small={small}
      items={[
        { label: 'Excel (xlsx)', icon: 'download', href: downloadUrl(`/exports/${dataset}`, { ...query, format: 'xlsx' }), download: true },
        { label: 'CSV', icon: 'download', href: downloadUrl(`/exports/${dataset}`, { ...query, format: 'csv' }), download: true },
        { label: 'PDF', icon: 'file', href: downloadUrl(`/exports/${dataset}`, { ...query, format: 'pdf' }), download: true },
      ]}
    />
  );
}
