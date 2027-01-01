import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Laptop,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Users,
} from 'lucide-react';
import type { ConversationId } from '../api/types';
import { ActionTooltip, Popover } from '../primitives';
import { useAppActions, useAppSession } from '../state/app-store';
import { ApprovalInboxPopover } from './ApprovalInboxPopover';
import { DotMatrixAvatar } from './DotMatrixAvatar';
import './window-bar.css';

export interface WindowBarProps {
  siteName: string;
  contextTitle: string;
  contextAvatarSeed?: string | null;
  hasAttention?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onOpenCommandPalette: () => void;
  onOpenApprovalLog?: () => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
  onToggleSidePane?: () => void;
  sidePaneOpen?: boolean;
  sidePaneDisabled?: boolean;
  showRosterToggle?: boolean;
  rosterCollapsed?: boolean;
  onToggleRoster?: () => void;
}

export function WindowBar({
  siteName,
  contextTitle,
  contextAvatarSeed = null,
  hasAttention = false,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  onOpenCommandPalette,
  onOpenApprovalLog,
  onJumpToConversation,
  onToggleSidePane,
  sidePaneOpen = false,
  sidePaneDisabled = false,
  showRosterToggle = false,
  rosterCollapsed = false,
  onToggleRoster,
}: WindowBarProps) {
  const { isEmbeddedDesktop, activeWorkspaceId, workspaces, org } =
    useAppSession();
  const { refreshWorkspaces, switchToWorkspace, openTeamServerLauncher } =
    useAppActions();

  const [menuOpen, setMenuOpen] = useState(false);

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

  const handleMenuOpenChange = (nextOpen: boolean) => {
    setMenuOpen(nextOpen);
    if (nextOpen) {
      void refreshWorkspaces();
    }
  };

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
        {!isEmbeddedDesktop ? (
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
            <span>{siteName || 'FDBase'}</span>
          </span>
        ) : null}

        <div className="window-nav-cluster" role="group" aria-label="视图导航">
          <ActionTooltip label="返回 (⌘[)" side="bottom">
            <button
              type="button"
              className="window-icon-btn"
              onClick={onGoBack}
              disabled={!canGoBack}
              aria-label="返回上一视图"
            >
              <ChevronLeft size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          <ActionTooltip label="前进 (⌘])" side="bottom">
            <button
              type="button"
              className="window-icon-btn"
              onClick={onGoForward}
              disabled={!canGoForward}
              aria-label="前进下一视图"
            >
              <ChevronRight size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          {showRosterToggle && onToggleRoster ? (
            <ActionTooltip
              label={
                rosterCollapsed
                  ? '展开侧边栏 (⌘⇧S)'
                  : '收起侧边栏 (⌘⇧S)'
              }
              side="bottom"
            >
              <button
                type="button"
                className={`window-icon-btn${!rosterCollapsed ? ' is-open' : ''}`}
                onClick={onToggleRoster}
                aria-label={rosterCollapsed ? '展开侧边栏' : '收起侧边栏'}
                aria-pressed={!rosterCollapsed}
              >
                <PanelLeft size={16} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          ) : null}
        </div>

        {isEmbeddedDesktop ? (
          <div className="workspace-switcher">
            <Popover.Root open={menuOpen} onOpenChange={handleMenuOpenChange}>
              <Popover.Trigger
                className={`workspace-pill-btn${menuOpen ? ' is-open' : ''}`}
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
              </Popover.Trigger>

              <Popover.Portal>
                <Popover.Positioner side="bottom" align="start" sideOffset={6}>
                  <Popover.Popup
                    className="workspace-menu"
                    aria-label="工作区列表"
                  >
                    <div className="workspace-menu-group">
                      <div className="workspace-menu-group-label">本机</div>
                      <button
                        type="button"
                        aria-pressed={isLocalActive}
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
                        <div className="workspace-menu-group-label">
                          团队空间
                        </div>
                        {remoteWorkspaces.map((ws) => {
                          const selected =
                            !isLocalActive && activeWorkspaceId === ws.id;
                          return (
                            <button
                              key={ws.id}
                              type="button"
                              aria-pressed={selected}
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
                        className="workspace-menu-action"
                        onClick={handleOpenLauncher}
                      >
                        <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>连接团队服务器…</span>
                      </button>
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </div>
        ) : null}
      </div>

      <div className="window-bar-right">
        <ActionTooltip label="全局命令搜索 (⌘K)" side="bottom">
          <button
            type="button"
            className="title-pill"
            onClick={onOpenCommandPalette}
            aria-label={`${contextTitle} — 打开全局命令搜索 (⌘K)`}
            title="全局命令搜索 (⌘K)"
          >
            {contextAvatarSeed ? (
              <DotMatrixAvatar seed={contextAvatarSeed} size="sm" />
            ) : (
              <Search
                size={13}
                strokeWidth={1.75}
                className="title-pill-icon"
                aria-hidden="true"
              />
            )}
            <span className="title-pill-text">{contextTitle}</span>
            {hasAttention ? (
              <span
                className="notification-dot needs-you"
                aria-hidden="true"
              />
            ) : null}
          </button>
        </ActionTooltip>

        {onOpenApprovalLog ? (
          <ApprovalInboxPopover
            onOpenApprovalLog={onOpenApprovalLog}
            onJumpToConversation={onJumpToConversation}
          />
        ) : null}

        {onToggleSidePane ? (
          <ActionTooltip
            label={sidePaneOpen ? '收起副屏 (⌘J)' : '打开副屏 (⌘J)'}
            side="bottom"
          >
            <button
              type="button"
              className={`window-icon-btn${sidePaneOpen ? ' is-active' : ''}`}
              onClick={onToggleSidePane}
              disabled={sidePaneDisabled}
              aria-label={sidePaneOpen ? '收起右侧副屏' : '打开右侧副屏'}
              aria-pressed={sidePaneOpen}
              data-testid="windowbar-sidepane-toggle"
            >
              <PanelRight size={16} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}
      </div>
    </header>
  );
}
