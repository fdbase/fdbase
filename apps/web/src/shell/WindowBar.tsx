import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  Laptop,
  LayoutPanelLeft,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Sun,
  Users,
} from 'lucide-react';
import { ActionTooltip } from '../primitives/BasePrimitives';
import { useAppState } from '../state/app-store';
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
  onOpenMemoryInspector?: () => void;
  memoryInspectorOpen?: boolean;
  onOpenDesktopInspector?: () => void;
  desktopInspectorOpen?: boolean;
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
  onOpenMemoryInspector,
  memoryInspectorOpen = false,
  onOpenDesktopInspector,
  desktopInspectorOpen = false,
  showRosterToggle = false,
  rosterCollapsed = false,
  onToggleRoster,
}: WindowBarProps) {
  const {
    isEmbeddedDesktop,
    activeWorkspaceId,
    workspaces,
    org,
    refreshWorkspaces,
    switchToWorkspace,
    openTeamServerLauncher,
  } = useAppState();

  const [menuOpen, setMenuOpen] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  const isLocalActive = !activeWorkspaceId || activeWorkspaceId === 'local';

  const remoteWorkspaces = useMemo(
    () =>
      workspaces.filter(
        (ws) => ws.id !== 'local' && ws.kind !== 'local' && !ws.isLocal,
      ),
    [workspaces],
  );

  const activeWorkspaceLabel = useMemo(() => {
    if (isLocalActive) return '我的本机';
    const matched = remoteWorkspaces.find((ws) => ws.id === activeWorkspaceId);
    return matched?.name || org?.name || siteName || '团队空间';
  }, [activeWorkspaceId, isLocalActive, org?.name, remoteWorkspaces, siteName]);

  useEffect(() => {
    if (!menuOpen) return;
    void refreshWorkspaces();

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (
        switcherRef.current &&
        target &&
        !switcherRef.current.contains(target)
      ) {
        setMenuOpen(false);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen, refreshWorkspaces]);

  const handleSelectWorkspace = (serverId: string) => {
    setMenuOpen(false);
    if (
      (serverId === 'local' && isLocalActive) ||
      serverId === activeWorkspaceId
    ) {
      return;
    }
    void switchToWorkspace(serverId);
  };

  const handleOpenLauncher = () => {
    setMenuOpen(false);
    void openTeamServerLauncher();
  };

  const isMacDesktop = useMemo(() => {
    if (!isEmbeddedDesktop || typeof window === 'undefined') return false;
    const plat = (window as { fdbase?: { platform?: string } }).fdbase?.platform;
    return plat ? plat === 'darwin' : /mac/i.test(navigator.userAgent);
  }, [isEmbeddedDesktop]);

  return (
    <header
      className={`window-bar${isEmbeddedDesktop ? ' is-desktop-embedded' : ''}${isMacDesktop ? ' is-desktop-mac' : ''}`}
      role="banner"
    >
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
              <path d="M 106 256 C 106 128.5 128.5 106 256 106 C 372 106 401.09 124.62 405.39 224 L 352 224 A 128 128 0 0 0 224 352 L 224 405.39 C 124.62 401.09 106 372 106 256 Z" />
              <circle cx="340" cy="340" r="66" />
            </svg>
          </span>
          {!isEmbeddedDesktop && <span>{siteName || 'FDBase'}</span>}
        </span>
        {isEmbeddedDesktop ? (
          <div className="workspace-switcher" ref={switcherRef}>
            <button
              type="button"
              className={`workspace-pill-btn${menuOpen ? ' is-open' : ''}`}
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="切换工作区"
            >
              {isLocalActive ? (
                <Laptop size={13} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Users size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
              <span className="workspace-pill-label">
                {activeWorkspaceLabel}
              </span>
              <ChevronDown
                size={12}
                strokeWidth={1.75}
                className="workspace-pill-chevron"
                aria-hidden="true"
              />
            </button>

            {menuOpen ? (
              <div
                className="workspace-menu"
                role="menu"
                aria-label="工作区列表"
              >
                <div className="workspace-menu-group">
                  <div className="workspace-menu-group-label">本机</div>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={isLocalActive}
                    className={`workspace-menu-item${isLocalActive ? ' is-selected' : ''}`}
                    onClick={() => handleSelectWorkspace('local')}
                  >
                    <Laptop
                      size={14}
                      strokeWidth={1.75}
                      className="workspace-menu-icon"
                      aria-hidden="true"
                    />
                    <span className="workspace-menu-body">
                      <span className="workspace-menu-title">我的本机</span>
                      <span className="workspace-menu-sub">
                        仅存本机 · 离线可用
                      </span>
                    </span>
                    {isLocalActive ? (
                      <Check
                        size={14}
                        strokeWidth={2}
                        className="workspace-menu-check"
                        aria-hidden="true"
                      />
                    ) : null}
                  </button>
                </div>

                {remoteWorkspaces.length > 0 ? (
                  <div className="workspace-menu-group">
                    <div className="workspace-menu-group-label">团队空间</div>
                    {remoteWorkspaces.map((ws) => {
                      const selected =
                        !isLocalActive && activeWorkspaceId === ws.id;
                      return (
                        <button
                          key={ws.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          className={`workspace-menu-item${selected ? ' is-selected' : ''}`}
                          onClick={() => handleSelectWorkspace(ws.id)}
                        >
                          <Users
                            size={14}
                            strokeWidth={1.75}
                            className="workspace-menu-icon"
                            aria-hidden="true"
                          />
                          <span className="workspace-menu-body">
                            <span className="workspace-menu-title">
                              {ws.name}
                            </span>
                          </span>
                          {selected ? (
                            <Check
                              size={14}
                              strokeWidth={2}
                              className="workspace-menu-check"
                              aria-hidden="true"
                            />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <div className="workspace-menu-footer">
                  <button
                    type="button"
                    role="menuitem"
                    className="workspace-menu-action"
                    onClick={handleOpenLauncher}
                  >
                    <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>连接团队服务器…</span>
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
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

        {onOpenDesktopInspector ? (
          <ActionTooltip label="桌面工作台" side="bottom">
            <button
              type="button"
              className={`window-icon-btn${desktopInspectorOpen ? ' is-active' : ''}`}
              onClick={onOpenDesktopInspector}
              aria-label="打开桌面工作台 Inspector"
              aria-pressed={desktopInspectorOpen}
            >
              <LayoutPanelLeft size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {onOpenMemoryInspector ? (
          <ActionTooltip label="空间记忆" side="bottom">
            <button
              type="button"
              className={`window-icon-btn${memoryInspectorOpen ? ' is-active' : ''}`}
              onClick={onOpenMemoryInspector}
              aria-label="打开空间记忆"
              aria-pressed={memoryInspectorOpen}
            >
              <Brain size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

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
