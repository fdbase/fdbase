import type { ReactNode } from 'react';

export interface SettingsPageHeaderProps {
  title: string;
  description?: string;
  actions?: ReactNode;
}

export function SettingsPageHeader({
  title,
  description,
  actions,
}: SettingsPageHeaderProps) {
  return (
    <header className="settings-page-header">
      <div className="settings-page-header-copy">
        <h2 className="settings-heading">{title}</h2>
        {description ? <p className="settings-desc">{description}</p> : null}
      </div>
      {actions ? (
        <div className="live-settings-header-actions">{actions}</div>
      ) : null}
    </header>
  );
}
