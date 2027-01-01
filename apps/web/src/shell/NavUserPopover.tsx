import { useContext, useMemo } from 'react';
import {
  Brain,
  Check,
  Folder,
  Laptop,
  LogOut,
  Moon,
  Plus,
  RefreshCw,
  Settings,
  Sun,
  Users,
} from 'lucide-react';
import type {
  OrgSummary,
  Role,
  SpaceId,
  SpaceSummary,
  UserSummary,
} from '../api/types';
import { Popover } from '../primitives';
import {
  AppActionsContext,
  AppSessionContext,
} from '../state/app-store-contexts';

const ROLE_LABELS: Record<Role, string> = {
  owner: '所有者',
  admin: '管理员',
  member: '成员',
};

function getInitials(displayName: string | undefined): string {
  const trimmed = displayName?.trim();
  if (!trimmed) return 'FD';
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export interface NavUserPopoverProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly user: UserSummary | null;
  readonly org: OrgSummary | null;
  readonly versionLabel: string;
  readonly resolvedTheme: 'light' | 'dark';
  readonly spaces?: readonly SpaceSummary[];
  readonly activeSpaceId?: SpaceId | null;
  readonly onSelectSpace?: (spaceId: SpaceId) => void;
  readonly onOpenSettings: () => void;
  readonly onToggleTheme: () => void;
  readonly onOpenMemoryInspector?: () => void;
  readonly onCheckUpdates: () => void;
  readonly onSignOut: () => void;
}

export function NavUserPopover({
  open,
  onOpenChange,
  user,
  org,
  versionLabel,
  resolvedTheme,
  spaces = [],
  activeSpaceId = null,
  onSelectSpace,
  onOpenSettings,
  onToggleTheme,
  onOpenMemoryInspector,
  onCheckUpdates,
  onSignOut,
}: NavUserPopoverProps) {
  const session = useContext(AppSessionContext);
  const actions = useContext(AppActionsContext);
  const isEmbeddedDesktop = session?.isEmbeddedDesktop ?? false;
  const activeWorkspaceId = session?.activeWorkspaceId ?? null;
  const workspaces = useMemo(() => session?.workspaces ?? [], [session?.workspaces]);

  const initials = getInitials(user?.display_name);
  const roleLabel = user ? ROLE_LABELS[user.role] : '';
  const isLocalActive = !activeWorkspaceId || activeWorkspaceId === 'local';

  const remoteWorkspaces = useMemo(
    () =>
      workspaces.filter(
        (ws) => ws.id !== 'local' && ws.kind !== 'local' && !ws.isLocal,
      ),
    [workspaces],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (nextOpen && isEmbeddedDesktop) {
      void actions?.refreshWorkspaces();
    }
  };

  const handleSelectWorkspace = (serverId: string) => {
    onOpenChange(false);
    if (
      (serverId === 'local' && isLocalActive) ||
      serverId === activeWorkspaceId
    ) {
      return;
    }
    void actions?.switchToWorkspace(serverId);
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        className="nav-user-avatar"
        aria-label={user ? `${user.display_name} 账号菜单` : '当前账号菜单'}
        data-testid="nav-user-avatar-trigger"
      >
        {initials}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="right" align="end" sideOffset={10}>
          <Popover.Popup className="nav-user-popover" aria-label="账号与工作区">
            <div className="nav-user-popover-header">
              <div className="nav-user-popover-name-row">
                <span className="nav-user-popover-name">
                  {user?.display_name ?? '已登录用户'}
                </span>
                {roleLabel ? (
                  <span className="nav-user-popover-role">{roleLabel}</span>
                ) : null}
              </div>
              {user?.email ? (
                <span className="nav-user-popover-email">{user.email}</span>
              ) : null}
              {org?.name ? (
                <span className="nav-user-popover-org">{org.name}</span>
              ) : null}
            </div>

            {isEmbeddedDesktop ? (
              <>
                <div className="nav-user-popover-divider" />
                <div className="nav-popover-section-label">工作区</div>
                <div className="nav-user-popover-actions">
                  <button
                    type="button"
                    className={`nav-user-popover-item${isLocalActive ? ' is-selected' : ''}`}
                    aria-pressed={isLocalActive}
                    onClick={() => handleSelectWorkspace('local')}
                  >
                    <Laptop size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="nav-more-item-label">我的本机</span>
                    {isLocalActive ? (
                      <Check size={13} strokeWidth={2} aria-hidden="true" />
                    ) : null}
                  </button>
                  {remoteWorkspaces.map((ws) => {
                    const selected =
                      !isLocalActive && activeWorkspaceId === ws.id;
                    return (
                      <button
                        key={ws.id}
                        type="button"
                        className={`nav-user-popover-item${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        onClick={() => handleSelectWorkspace(ws.id)}
                      >
                        <Users size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span className="nav-more-item-label">{ws.name}</span>
                        {selected ? (
                          <Check size={13} strokeWidth={2} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className="nav-user-popover-item"
                    onClick={() => {
                      onOpenChange(false);
                      void actions?.openTeamServerLauncher();
                    }}
                  >
                    <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>连接团队服务器…</span>
                  </button>
                </div>
              </>
            ) : null}

            {spaces.length > 0 && onSelectSpace ? (
              <>
                <div className="nav-user-popover-divider" />
                <div className="nav-popover-section-label">切换空间</div>
                <div className="nav-user-popover-spaces">
                  {spaces.map((sp) => {
                    const selected = sp.id === activeSpaceId;
                    return (
                      <button
                        key={sp.id}
                        type="button"
                        className={`nav-user-popover-item${selected ? ' is-selected' : ''}`}
                        aria-pressed={selected}
                        onClick={() => {
                          onOpenChange(false);
                          onSelectSpace(sp.id);
                        }}
                      >
                        <Folder size={13} strokeWidth={1.75} aria-hidden="true" />
                        <span className="nav-more-item-label">{sp.name}</span>
                        {selected ? (
                          <Check size={13} strokeWidth={2} aria-hidden="true" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : null}

            <div className="nav-user-popover-divider" />

            <div className="nav-user-popover-actions">
              <button
                type="button"
                className="nav-user-popover-item"
                data-testid="nav-user-settings-item"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSettings();
                }}
              >
                <Settings size={14} strokeWidth={1.75} aria-hidden="true" />
                <span className="nav-more-item-label">系统设置</span>
                <span className="nav-user-popover-kbd">⌘,</span>
              </button>

              <button
                type="button"
                className="nav-user-popover-item"
                onClick={onToggleTheme}
              >
                {resolvedTheme === 'dark' ? (
                  <Sun size={14} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Moon size={14} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>
                  {resolvedTheme === 'dark' ? '切换浅色模式' : '切换深色模式'}
                </span>
              </button>

              {onOpenMemoryInspector ? (
                <button
                  type="button"
                  className="nav-user-popover-item"
                  onClick={() => {
                    onOpenChange(false);
                    onOpenMemoryInspector();
                  }}
                >
                  <Brain size={14} strokeWidth={1.75} aria-hidden="true" />
                  <span>空间记忆</span>
                </button>
              ) : null}

              <button
                type="button"
                className="nav-user-popover-item"
                onClick={() => {
                  onOpenChange(false);
                  onCheckUpdates();
                }}
              >
                <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>检查更新</span>
              </button>
            </div>

            <div className="nav-user-popover-divider" />

            <div className="nav-user-popover-actions">
              <button
                type="button"
                className="nav-user-popover-item is-danger"
                onClick={() => {
                  onOpenChange(false);
                  onSignOut();
                }}
              >
                <LogOut size={14} strokeWidth={1.75} aria-hidden="true" />
                <span>退出登录</span>
              </button>
            </div>

            <div className="nav-user-popover-version tabular-nums">
              FDBase {versionLabel}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
