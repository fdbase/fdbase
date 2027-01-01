import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import {
  ArrowLeft, Blocks, CheckSquare, Cpu, DatabaseBackup, FolderKanban,
  KeyRound, Palette, ScrollText, Search, SlidersHorizontal, Users, X,
  type LucideIcon,
} from 'lucide-react';
import type { OrgSummary, UserSummary } from '../../api/types';
import { ROLE_LABELS, type LiveSettingsSection } from '../../hooks/settings/types';
import { createImeCompositionGuard } from '../../lib/ime';
import {
  SETTINGS_NAV_GROUPS, SETTINGS_NAV_ITEMS, searchSettings,
  type SettingsNavIconName, type SettingsSearchResult,
} from './settingsSearch';

const NAV_ICON_MAP: Record<SettingsNavIconName, LucideIcon> = {
  SlidersHorizontal, Palette, Cpu, FolderKanban, Blocks,
  Users, KeyRound, DatabaseBackup, CheckSquare, ScrollText,
};

const SECTION_ICON_MAP: Record<LiveSettingsSection, LucideIcon> =
  Object.fromEntries(SETTINGS_NAV_ITEMS.map((i) => [i.id, NAV_ICON_MAP[i.icon]])) as Record<LiveSettingsSection, LucideIcon>;

function getUserInitials(displayName: string | undefined): string {
  const trimmed = displayName?.trim();
  if (!trimmed) return 'FD';
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.length >= 2 ? `${parts[0][0]}${parts[1][0]}`.toUpperCase() : trimmed.slice(0, 2).toUpperCase();
}

export interface SettingsSidebarProps {
  activeSection: LiveSettingsSection;
  query: string;
  onQueryChange: (next: string) => void;
  onSelectSection: (section: LiveSettingsSection) => void;
  onSelectSearchResult: (result: SettingsSearchResult) => void;
  onBackToWorkspace?: () => void;
  searchInputRef: RefObject<HTMLInputElement | null>;
  user: UserSummary | null;
  org: OrgSummary | null;
}

export function SettingsSidebar({
  activeSection, query, onQueryChange, onSelectSection,
  onSelectSearchResult, onBackToWorkspace, searchInputRef, user, org,
}: SettingsSidebarProps) {
  const imeGuardRef = useRef(createImeCompositionGuard());
  const [selectedIndex, setSelectedIndex] = useState(0);
  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchResults = useMemo(() => (isSearching ? searchSettings(trimmedQuery) : []), [isSearching, trimmedQuery]);

  useEffect(() => { setSelectedIndex(0); }, [trimmedQuery]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (imeGuardRef.current.shouldBlockKeyEvent(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (isSearching) onQueryChange('');
      else onBackToWorkspace?.();
      return;
    }
    if (!isSearching || searchResults.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setSelectedIndex((prev) => (prev + delta + searchResults.length) % searchResults.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = searchResults[selectedIndex] ?? searchResults[0];
      if (target) onSelectSearchResult(target);
    }
  };

  const roleLabel = user ? ROLE_LABELS[user.role] : '';
  const initials = getUserInitials(user?.display_name);

  return (
    <aside className="live-settings-sidebar" aria-label="设置导航栏">
      <div className="live-settings-sidebar-top">
        {onBackToWorkspace ? (
          <button type="button" className="settings-back-btn" onClick={onBackToWorkspace}>
            <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>返回工作区</span>
          </button>
        ) : null}
        <div className="settings-search-box">
          <Search size={14} strokeWidth={1.75} className="settings-search-icon" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="settings-search-input"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索设置…"
            aria-label="搜索设置"
          />
          {isSearching ? (
            <button
              type="button"
              className="settings-search-clear"
              aria-label="清空搜索"
              onClick={() => { onQueryChange(''); searchInputRef.current?.focus(); }}
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : (
            <kbd className="settings-search-kbd" aria-hidden="true">⌘/</kbd>
          )}
        </div>
      </div>

      <nav className="live-settings-nav" aria-label="设置分组">
        {isSearching ? (
          searchResults.length === 0 ? (
            <div className="settings-search-empty" role="status">未找到匹配的设置项</div>
          ) : (
            <div className="settings-search-results" role="listbox" aria-label="搜索结果">
              {searchResults.map((result, idx) => {
                const Icon = SECTION_ICON_MAP[result.section];
                const highlighted = idx === selectedIndex;
                return (
                  <button
                    key={result.id}
                    type="button"
                    role="option"
                    aria-selected={highlighted}
                    className={`settings-search-result-btn${highlighted ? ' is-highlighted' : ''}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => onSelectSearchResult(result)}
                  >
                    <Icon size={16} strokeWidth={1.75} className="live-settings-nav-icon" aria-hidden="true" />
                    <span className="settings-search-result-copy">
                      <span className="settings-search-result-title truncate">{result.title}</span>
                      <span className="settings-search-result-sub truncate">{result.groupLabel} · {result.subtitle}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )
        ) : (
          SETTINGS_NAV_GROUPS.map((group) => (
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
          ))
        )}
      </nav>
      {user ? (
        <div className="live-settings-footer" aria-label="当前账号信息">
          <span className="live-settings-footer-avatar" aria-hidden="true">{initials}</span>
          <div className="live-settings-footer-copy">
            <span className="live-settings-footer-name truncate">{user.display_name}</span>
            <span className="live-settings-footer-meta truncate">{org?.name || user.email}</span>
          </div>
          {roleLabel ? <span className="live-settings-footer-role">{roleLabel}</span> : null}
        </div>
      ) : null}
    </aside>
  );
}
