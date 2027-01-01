import type { ReactNode } from 'react';

export interface SettingsPageHeaderProps {
  title: string;
  actions?: ReactNode;
}

export function SettingsPageHeader({
  title,
  actions,
}: SettingsPageHeaderProps) {
  return (
    <header className="settings-page-header">
      <div className="settings-page-header-copy">
        <h2 className="settings-heading">{title}</h2>
      </div>
      {actions ? (
        <div className="live-settings-header-actions">{actions}</div>
      ) : null}
    </header>
  );
}
