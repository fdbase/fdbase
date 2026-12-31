import { useMemo, useState, type ReactNode } from 'react';
import {
  Blocks,
  BookOpen,
  Bot,
  Brain,
  CalendarDays,
  Check,
  FolderKanban,
  LayoutGrid,
  LogOut,
  MessageSquare,
  Mic,
  Moon,
  RefreshCw,
  Settings,
  ShieldCheck,
  Sun,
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

export type NavDotKind = 'needs-you' | 'failed' | 'unread';

export interface NavRailProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  enabledPlugins?: Record<string, boolean>;
  pendingApprovalCount: number;
  chatDot?: NavDotKind | null;
  updateCheck: UpdateCheckResponse | null;
  versionLabel: string;
  resolvedTheme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenMemoryInspector?: () => void;
  onOpenWhatsNew: () => void;
  onCheckUpdates: () => void;
  user: UserSummary | null;
  org: OrgSummary | null;
  onSignOut: () => void;
}

type NavPopoverKind = 'none' | 'more' | 'user';

const SECONDARY_SECTIONS = new Set<NavSection>([
  'calendar',
  'meetings',
  'projects',
  'workflows',
  'devstudio',
  'extensions',
]);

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

interface SecondaryNavItem {
  section: NavSection;
  label: string;
  icon: ReactNode;
}

export function NavRail({
  activeSection,
  onSelectSection,
  enabledPlugins,
  pendingApprovalCount,
  chatDot = null,
  updateCheck,
  versionLabel,
  resolvedTheme,
  onToggleTheme,
  onOpenMemoryInspector,
  onOpenWhatsNew,
  onCheckUpdates,
  user,
  org,
  onSignOut,
}: NavRailProps) {
  const [openPopover, setOpenPopover] = useState<NavPopoverKind>('none');

  const initials = getInitials(user?.display_name);
  const roleLabel = user ? ROLE_LABELS[user.role] : '';
  const isEnabled = (pluginId: string): boolean =>
    enabledPlugins?.[pluginId] ?? true;

  const secondaryItems = useMemo<SecondaryNavItem[]>(() => {
    const items: SecondaryNavItem[] = [];
    if (isEnabled('core.calendar')) {
      items.push({
        section: 'calendar',
        label: '日程日历',
        icon: <CalendarDays size={15} strokeWidth={1.75} />,
      });
    }
    if (isEnabled('core.meetings')) {
      items.push({
        section: 'meetings',
        label: '会议纪要',
        icon: <Mic size={15} strokeWidth={1.75} />,
      });
    }
    if (isEnabled('core.projects')) {
      items.push({
        section: 'projects',
        label: '项目管理',
        icon: <FolderKanban size={15} strokeWidth={1.75} />,
      });
    }
    if (isEnabled('core.workflows') || isEnabled('core.ontology')) {
      items.push({
        section: 'workflows',
        label: '工作流',
        icon: <Workflow size={15} strokeWidth={1.75} />,
      });
    }
    if (
      isEnabled('core.devstudio') ||
      isEnabled('core.connectors') ||
      isEnabled('core.channels')
    ) {
      items.push({
        section: 'devstudio',
        label: '开发台',
        icon: <Terminal size={15} strokeWidth={1.75} />,
      });
    }
    items.push({
      section: 'extensions',
      label: '扩展中心',
      icon: <Blocks size={15} strokeWidth={1.75} />,
    });
    return items;
  }, [enabledPlugins]); // eslint-disable-line react-hooks/exhaustive-deps -- isEnabled reads enabledPlugins directly

  const isMoreActive =
    SECONDARY_SECTIONS.has(activeSection) || openPopover === 'more';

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
              {chatDot ? (
                <span className="nav-rail-dot" aria-hidden="true">
                  <span className={`notification-dot ${chatDot}`} />
                </span>
              ) : null}
            </button>
          </ActionTooltip>
        ) : null}

        <ActionTooltip
          label={
            pendingApprovalCount > 0 ? '审批中心（有待处理事项）' : '审批中心'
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

        <Popover.Root
          open={openPopover === 'more'}
          onOpenChange={(open) => setOpenPopover(open ? 'more' : 'none')}
        >
          <ActionTooltip label="更多模块">
            <Popover.Trigger
              className={`nav-rail-btn${isMoreActive ? ' is-active' : ''}`}
              aria-label="更多模块"
            >
              <LayoutGrid size={19} strokeWidth={1.75} />
            </Popover.Trigger>
          </ActionTooltip>
          <Popover.Portal>
            <Popover.Positioner side="right" align="start" sideOffset={10}>
              <Popover.Popup className="nav-more-popover" aria-label="更多模块">
                <div className="nav-popover-section-label">更多模块</div>
                <div className="nav-more-list">
                  {secondaryItems.map((item) => {
                    const selected = activeSection === item.section;
                    return (
                      <button
                        key={item.section}
                        type="button"
                        className={`nav-more-item${selected ? ' is-selected' : ''}`}
                        aria-current={selected ? 'page' : undefined}
                        onClick={() => {
                          setOpenPopover('none');
                          onSelectSection(item.section);
                        }}
                      >
                        <span className="nav-more-item-icon" aria-hidden="true">
                          {item.icon}
                        </span>
                        <span className="nav-more-item-label">
                          {item.label}
                        </span>
                        {selected ? (
                          <Check
                            size={14}
                            strokeWidth={2}
                            className="nav-more-item-check"
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>

      <div className="nav-rail-bottom">
        <UpdateButton
          updateCheck={updateCheck}
          onOpenWhatsNew={onOpenWhatsNew}
        />

        <ActionTooltip label="系统设置 (⌘,)">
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

        <Popover.Root
          open={openPopover === 'user'}
          onOpenChange={(open) => setOpenPopover(open ? 'user' : 'none')}
        >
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
                      onToggleTheme();
                    }}
                  >
                    {resolvedTheme === 'dark' ? (
                      <Sun size={14} strokeWidth={1.75} />
                    ) : (
                      <Moon size={14} strokeWidth={1.75} />
                    )}
                    <span>
                      {resolvedTheme === 'dark'
                        ? '切换浅色模式'
                        : '切换深色模式'}
                    </span>
                  </button>

                  {onOpenMemoryInspector ? (
                    <button
                      type="button"
                      className="nav-user-popover-item"
                      onClick={() => {
                        setOpenPopover('none');
                        onOpenMemoryInspector();
                      }}
                    >
                      <Brain size={14} strokeWidth={1.75} />
                      <span>空间记忆</span>
                    </button>
                  ) : null}

                  <button
                    type="button"
                    className="nav-user-popover-item"
                    onClick={() => {
                      setOpenPopover('none');
                      onCheckUpdates();
                    }}
                  >
                    <RefreshCw size={14} strokeWidth={1.75} />
                    <span>检查更新</span>
                  </button>
                </div>

                <div className="nav-user-popover-divider" />

                <div className="nav-user-popover-actions">
                  <button
                    type="button"
                    className="nav-user-popover-item is-danger"
                    onClick={() => {
                      setOpenPopover('none');
                      onSignOut();
                    }}
                  >
                    <LogOut size={14} strokeWidth={1.75} />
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
      </div>
    </nav>
  );
}
