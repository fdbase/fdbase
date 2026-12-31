import { useState } from 'react';
import {
  Blocks,
  BookOpen,
  Bot,
  CalendarDays,
  FolderKanban,
  LogOut,
  MessageSquare,
  Mic,
  RefreshCw,
  Settings,
  ShieldCheck,
  Table2,
  Terminal,
  Workflow,
} from 'lucide-react';
import type {
  OrgSummary,
  Role,
  UpdateCheckResponse,
  UserSummary,
} from '../api/types';
import { ActionTooltip, Popover } from '../primitives';
import { UpdateButton } from './UpdateButton';
import './nav-rail.css';

export type NavSection =
  | 'chat'
  | 'approvals'
  | 'bots'
  | 'kb'
  | 'tables'
  | 'calendar'
  | 'meetings'
  | 'projects'
  | 'workflows'
  | 'devstudio'
  | 'extensions'
  | 'settings';

export interface NavRailProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  enabledPlugins?: Record<string, boolean>;
  pendingApprovalCount: number;
  updateCheck: UpdateCheckResponse | null;
  onOpenWhatsNew: () => void;
  onCheckUpdates: () => void;
  user: UserSummary | null;
  org: OrgSummary | null;
  onSignOut: () => void;
}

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

export function NavRail({
  activeSection,
  onSelectSection,
  enabledPlugins,
  pendingApprovalCount,
  updateCheck,
  onOpenWhatsNew,
  onCheckUpdates,
  user,
  org,
  onSignOut,
}: NavRailProps) {
  const [menuOpen, setMenuOpen] = useState(false);

  const initials = getInitials(user?.display_name);
  const roleLabel = user ? ROLE_LABELS[user.role] : '';
  const isEnabled = (pluginId: string): boolean =>
    enabledPlugins?.[pluginId] ?? true;

  return (
    <nav className="nav-rail" aria-label="主导航">
      <div className="nav-rail-group">
        {isEnabled('core.chat') ? (
          <ActionTooltip label="对话工作台">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'chat' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('chat')}
              aria-label="对话工作台"
              aria-current={activeSection === 'chat' ? 'page' : undefined}
            >
              <MessageSquare size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        <ActionTooltip
          label={
            pendingApprovalCount > 0
              ? `审批中心（${pendingApprovalCount} 项待处理）`
              : '审批中心'
          }
        >
          <button
            type="button"
            className={`nav-rail-btn${activeSection === 'approvals' ? ' is-active' : ''}`}
            onClick={() => onSelectSection('approvals')}
            aria-label="审批中心"
            aria-current={activeSection === 'approvals' ? 'page' : undefined}
          >
            <ShieldCheck size={19} strokeWidth={1.75} />
            {pendingApprovalCount > 0 ? (
              <span className="nav-rail-dot" aria-hidden="true">
                <span className="notification-dot needs-you" />
              </span>
            ) : null}
          </button>
        </ActionTooltip>

        {isEnabled('core.bots') ? (
          <ActionTooltip label="多 Bot 协作">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'bots' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('bots')}
              aria-label="多 Bot 协作"
              aria-current={activeSection === 'bots' ? 'page' : undefined}
            >
              <Bot size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.kb') ? (
          <ActionTooltip label="知识库">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'kb' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('kb')}
              aria-label="知识库"
              aria-current={activeSection === 'kb' ? 'page' : undefined}
            >
              <BookOpen size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.tables') ? (
          <ActionTooltip label="数据表">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'tables' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('tables')}
              aria-label="数据表"
              aria-current={activeSection === 'tables' ? 'page' : undefined}
            >
              <Table2 size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.calendar') ? (
          <ActionTooltip label="日程日历">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'calendar' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('calendar')}
              aria-label="日程日历"
              aria-current={activeSection === 'calendar' ? 'page' : undefined}
            >
              <CalendarDays size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.meetings') ? (
          <ActionTooltip label="会议纪要">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'meetings' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('meetings')}
              aria-label="会议纪要"
              aria-current={activeSection === 'meetings' ? 'page' : undefined}
            >
              <Mic size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.projects') ? (
          <ActionTooltip label="项目管理">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'projects' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('projects')}
              aria-label="项目管理"
              aria-current={activeSection === 'projects' ? 'page' : undefined}
            >
              <FolderKanban size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.workflows') || isEnabled('core.ontology') ? (
          <ActionTooltip label="工作流">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'workflows' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('workflows')}
              aria-label="工作流"
              aria-current={activeSection === 'workflows' ? 'page' : undefined}
            >
              <Workflow size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        {isEnabled('core.devstudio') ||
        isEnabled('core.connectors') ||
        isEnabled('core.channels') ? (
          <ActionTooltip label="开发台">
            <button
              type="button"
              className={`nav-rail-btn${activeSection === 'devstudio' ? ' is-active' : ''}`}
              onClick={() => onSelectSection('devstudio')}
              aria-label="开发台"
              aria-current={activeSection === 'devstudio' ? 'page' : undefined}
            >
              <Terminal size={19} strokeWidth={1.75} />
            </button>
          </ActionTooltip>
        ) : null}

        <ActionTooltip label="扩展中心">
          <button
            type="button"
            className={`nav-rail-btn${activeSection === 'extensions' ? ' is-active' : ''}`}
            onClick={() => onSelectSection('extensions')}
            aria-label="扩展中心"
            aria-current={activeSection === 'extensions' ? 'page' : undefined}
          >
            <Blocks size={19} strokeWidth={1.75} />
          </button>
        </ActionTooltip>
      </div>

      <div className="nav-rail-bottom">
        <UpdateButton
          updateCheck={updateCheck}
          onOpenWhatsNew={onOpenWhatsNew}
        />

        <ActionTooltip label="系统设置">
          <button
            type="button"
            className={`nav-rail-btn${activeSection === 'settings' ? ' is-active' : ''}`}
            onClick={() => onSelectSection('settings')}
            aria-label="系统设置"
            aria-current={activeSection === 'settings' ? 'page' : undefined}
          >
            <Settings size={19} strokeWidth={1.75} />
          </button>
        </ActionTooltip>

        <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <Popover.Trigger
            className="nav-user-avatar"
            aria-label={
              user ? `${user.display_name} 账号菜单` : '当前账号菜单'
            }
          >
            {initials}
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="right" align="end" sideOffset={10}>
              <Popover.Popup className="nav-user-popover">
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

                <div className="nav-user-popover-divider" />

                <div className="nav-user-popover-actions">
                  <button
                    type="button"
                    className="nav-user-popover-item"
                    onClick={() => {
                      setMenuOpen(false);
                      onCheckUpdates();
                    }}
                  >
                    <RefreshCw size={14} strokeWidth={1.75} />
                    <span>检查更新</span>
                  </button>

                  <button
                    type="button"
                    className="nav-user-popover-item is-danger"
                    onClick={() => {
                      setMenuOpen(false);
                      onSignOut();
                    }}
                  >
                    <LogOut size={14} strokeWidth={1.75} />
                    <span>退出登录</span>
                  </button>
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </nav>
  );
}
