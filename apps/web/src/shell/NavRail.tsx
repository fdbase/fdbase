import { useMemo, useState, type ReactNode } from 'react';
import {
  Blocks,
  Brain,
  CalendarDays,
  Check,
  LayoutGrid,
  LogOut,
  Mic,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
import type {
  UpdateCheckResponse,
  UserSummary,
} from '../api/types';
import { ActionTooltip, Popover } from '../primitives';
import { NavPrimaryItems } from './NavPrimaryItems';
import type { PrimaryWebNavKey } from './navOrder';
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
  | 'workflows'
  | 'extensions'
  | 'settings';

export type NavDotKind = 'needs-you' | 'failed' | 'unread';

export interface NavRailProps {
  activeSection: NavSection;
  onSelectSection: (section: NavSection) => void;
  enabledPlugins?: Record<string, boolean>;
  chatDot?: NavDotKind | null;
  updateCheck: UpdateCheckResponse | null;
  resolvedTheme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenMemoryInspector?: () => void;
  onOpenWhatsNew: () => void;
  onCheckUpdates: () => void;
  user: UserSummary | null;
  onSignOut: () => void;
}

type NavPopoverKind = 'none' | 'more' | 'user';

const SECONDARY_SECTIONS = new Set<NavSection>([
  'calendar',
  'meetings',
  'extensions',
]);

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
  chatDot = null,
  updateCheck,
  resolvedTheme,
  onToggleTheme,
  onOpenMemoryInspector,
  onOpenWhatsNew,
  onCheckUpdates,
  user,
  onSignOut,
}: NavRailProps) {
  const [openPopover, setOpenPopover] = useState<NavPopoverKind>('none');
  const [contextResetPos, setContextResetPos] = useState<{
    x: number;
    y: number;
  } | null>(null);

  const initials = getInitials(user?.display_name);
  const isEnabled = (pluginId: string): boolean =>
    enabledPlugins?.[pluginId] ?? true;
  const agentHubEnabled = isEnabled('core.agent') || isEnabled('core.chat');

  const availablePrimaryKeys = useMemo<PrimaryWebNavKey[]>(() => {
    const keys: PrimaryWebNavKey[] = [];
    if (agentHubEnabled) keys.push('chat');
    if (isEnabled('core.workspace')) keys.push('kb');
    if (isEnabled('core.tables')) keys.push('tables');
    return keys;
  }, [agentHubEnabled, enabledPlugins]); // eslint-disable-line react-hooks/exhaustive-deps -- isEnabled reads enabledPlugins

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
        label: '会议录音与纪要',
        icon: <Mic size={15} strokeWidth={1.75} />,
      });
    }
    items.push({
      section: 'extensions',
      label: '扩展中心',
      icon: <Blocks size={15} strokeWidth={1.75} />,
    });
    return items;
  }, [enabledPlugins]); // eslint-disable-line react-hooks/exhaustive-deps -- isEnabled reads enabledPlugins directly

  const isAgentHubActive =
    activeSection === 'chat' ||
    activeSection === 'bots' ||
    activeSection === 'workflows';
  const isMoreActive =
    SECONDARY_SECTIONS.has(activeSection) || openPopover === 'more';
  const isSettingsActive =
    activeSection === 'settings' || activeSection === 'approvals';
  const isUserMenuActive = isSettingsActive || openPopover === 'user';

  return (
    <nav
      className="nav-rail"
      aria-label="主导航"
      onClick={() => {
        if (contextResetPos) setContextResetPos(null);
      }}
    >
      <div className="nav-rail-group">
        <NavPrimaryItems
          activeSection={activeSection}
          isAgentHubActive={isAgentHubActive}
          availablePrimaryKeys={availablePrimaryKeys}
          chatDot={chatDot}
          contextResetPos={contextResetPos}
          onSetContextResetPos={setContextResetPos}
          onSelectSection={onSelectSection}
        />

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

        <Popover.Root
          open={openPopover === 'user'}
          onOpenChange={(open) => setOpenPopover(open ? 'user' : 'none')}
        >
          <Popover.Trigger
            className={`nav-rail-btn${isUserMenuActive ? ' is-active' : ''}`}
            aria-label={
              user ? `${user.display_name} 账号菜单` : '当前账号菜单'
            }
          >
            <span className="nav-user-avatar" aria-hidden="true">
              {initials}
            </span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="top" align="start" sideOffset={8}>
              <Popover.Popup className="nav-user-popover">
                <div className="nav-user-popover-header">
                  <span className="nav-user-popover-name">
                    {user?.display_name ?? '已登录用户'}
                  </span>
                </div>

                <div className="nav-user-popover-divider" />

                <div className="nav-user-popover-actions">
                  <button
                    type="button"
                    className={`nav-user-popover-item${isSettingsActive ? ' is-selected' : ''}`}
                    aria-current={isSettingsActive ? 'page' : undefined}
                    onClick={() => {
                      setOpenPopover('none');
                      onSelectSection('settings');
                    }}
                  >
                    <Settings size={14} strokeWidth={1.75} />
                    <span className="nav-user-popover-item-label">系统设置</span>
                    <span className="nav-user-popover-item-shortcut tabular-nums">
                      ⌘,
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
                      <span className="nav-user-popover-item-label">
                        空间记忆
                      </span>
                    </button>
                  ) : null}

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
                    <span className="nav-user-popover-item-label">
                      {resolvedTheme === 'dark'
                        ? '切换浅色模式'
                        : '切换深色模式'}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="nav-user-popover-item"
                    onClick={() => {
                      setOpenPopover('none');
                      onCheckUpdates();
                    }}
                  >
                    <RefreshCw size={14} strokeWidth={1.75} />
                    <span className="nav-user-popover-item-label">检查更新</span>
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
                    <span className="nav-user-popover-item-label">退出登录</span>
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
