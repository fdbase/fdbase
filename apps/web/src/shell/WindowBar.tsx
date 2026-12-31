import { Moon, PanelLeft, Search, Sun } from 'lucide-react';
import { ActionTooltip } from '../primitives/BasePrimitives';
import './window-bar.css';

export interface WindowBarProps {
  siteName: string;
  contextTitle: string;
  contextSubtitle?: string;
  hasAttention?: boolean;
  versionLabel: string;
  resolvedTheme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenCommandPalette: () => void;
  showRosterToggle?: boolean;
  rosterCollapsed?: boolean;
  onToggleRoster?: () => void;
}

export function WindowBar({
  siteName,
  contextTitle,
  contextSubtitle,
  hasAttention = false,
  versionLabel,
  resolvedTheme,
  onToggleTheme,
  onOpenCommandPalette,
  showRosterToggle = false,
  rosterCollapsed = false,
  onToggleRoster,
}: WindowBarProps) {
  return (
    <header className="window-bar" role="banner">
      <div className="window-bar-left">
        <span className="window-brand">
          <span className="window-brand-mark" aria-hidden="true">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="96 96 320 320"
              width={16}
              height={16}
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z" />
              <circle cx="340" cy="340" r="66" />
            </svg>
          </span>
          <span>{siteName || 'FDBase'}</span>
        </span>
        <span className="window-version-tag tabular-nums">{versionLabel}</span>
      </div>

      <div className="window-bar-right">
        <div className="title-pill" title={contextTitle}>
          <span
            className={`title-pill-dot${hasAttention ? ' is-attention' : ''}`}
            aria-hidden="true"
          />
          <span className="title-pill-text">{contextTitle}</span>
          {contextSubtitle ? (
            <span className="title-pill-sub">{contextSubtitle}</span>
          ) : null}
        </div>

        <ActionTooltip label="全局命令搜索 (⌘K)" side="bottom">
          <button
            type="button"
            className="window-cmd-btn"
            onClick={onOpenCommandPalette}
            aria-label="打开全局命令搜索"
          >
            <Search size={13} strokeWidth={1.75} aria-hidden="true" />
            <kbd className="window-cmd-kbd">⌘K</kbd>
          </button>
        </ActionTooltip>

        <ActionTooltip
          label={resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'}
          side="bottom"
        >
          <button
            type="button"
            className="window-icon-btn"
            onClick={onToggleTheme}
            aria-label={
              resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'
            }
          >
            {resolvedTheme === 'dark' ? (
              <Sun size={16} strokeWidth={1.75} />
            ) : (
              <Moon size={16} strokeWidth={1.75} />
            )}
          </button>
        </ActionTooltip>

        {showRosterToggle && onToggleRoster ? (
          <ActionTooltip
            label={rosterCollapsed ? '展开侧边会话栏' : '收起侧边会话栏'}
            side="bottom"
          >
            <button
              type="button"
              className={`window-icon-btn${!rosterCollapsed ? ' is-active' : ''}`}
              onClick={onToggleRoster}
              aria-label={rosterCollapsed ? '展开侧边会话栏' : '收起侧边会话栏'}
              aria-pressed={!rosterCollapsed}
            >
              <PanelLeft size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}
      </div>
    </header>
  );
}
