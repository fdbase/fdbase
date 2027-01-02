import {
  ArrowLeft, Blocks, CheckSquare, Cpu, DatabaseBackup, FolderKanban,
  Globe, KeyRound, Palette, ScrollText, SlidersHorizontal, Type, Users,
  type LucideIcon,
} from 'lucide-react';
import type { LiveSettingsSection } from '../../hooks/settings/types';
import {
  SETTINGS_NAV_GROUPS,
  type SettingsNavIconName,
} from './settingsSearch';

const NAV_ICON_MAP: Record<SettingsNavIconName, LucideIcon> = {
  SlidersHorizontal, Palette, Type, Cpu, FolderKanban, Blocks,
  Users, KeyRound, Globe, DatabaseBackup, CheckSquare, ScrollText,
};

export interface SettingsSidebarProps {
  activeSection: LiveSettingsSection;
  onSelectSection: (section: LiveSettingsSection) => void;
  onBackToWorkspace?: () => void;
}

export function SettingsSidebar({
  activeSection,
  onSelectSection,
  onBackToWorkspace,
}: SettingsSidebarProps) {
  return (
    <aside className="live-settings-sidebar" aria-label="设置导航栏">
      {onBackToWorkspace ? (
        <div className="live-settings-sidebar-top">
          <button type="button" className="settings-back-btn" onClick={onBackToWorkspace}>
            <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>返回工作区</span>
          </button>
        </div>
      ) : null}

      <nav className="live-settings-nav" aria-label="设置分组">
        {SETTINGS_NAV_GROUPS.map((group) => (
          <div key={group.id} className="live-settings-nav-group">
            <span className="live-settings-nav-label">{group.label}</span>
            <div className="live-settings-nav-items">
              {group.items.map((item) => {
                const Icon = NAV_ICON_MAP[item.icon];
                const isActive = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`live-settings-nav-btn${isActive ? ' is-active' : ''}`}
                    aria-current={isActive ? 'page' : undefined}
                    onClick={() => onSelectSection(item.id)}
                  >
                    <Icon size={16} strokeWidth={1.75} className="live-settings-nav-icon" aria-hidden="true" />
                    <span className="live-settings-nav-text truncate">{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
    </aside>
  );
}
