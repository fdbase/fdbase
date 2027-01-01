import { useMemo, useState, type ReactNode } from 'react';
import {
  Blocks,
  CalendarDays,
  Check,
  LayoutGrid,
  Mic,
  Search,
} from 'lucide-react';
import type {
  ConversationId,
  SpaceId,
  SpaceSummary,
  UpdateCheckResponse,
  UserSummary,
} from '../api/types';
import { ActionTooltip, Popover } from '../primitives';
import { ApprovalInboxPopover } from './ApprovalInboxPopover';
import { NavPrimaryItems } from './NavPrimaryItems';
import { NavUserPopover } from './NavUserPopover';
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
  onOpenCommandPalette?: () => void;
  onOpenApprovalLog?: () => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
  spaces?: readonly SpaceSummary[];
  activeSpaceId?: SpaceId | null;
  onSelectSpace?: (spaceId: SpaceId) => void;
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
  onOpenCommandPalette,
  onOpenApprovalLog,
  onJumpToConversation,
  spaces = [],
  activeSpaceId = null,
  onSelectSpace,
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

      {/* Bottom-left utility zone: Search (⌘K), Notifications (Three Dots), Account Menu (Settings + Workspace/Space Switcher) */}
      <div className="nav-rail-bottom" aria-label="快捷工具与账号">
        <UpdateButton
          updateCheck={updateCheck}
          onOpenWhatsNew={onOpenWhatsNew}
        />

        {onOpenCommandPalette ? (
          <ActionTooltip label="查找 (⌘K)" side="right">
            <button
              type="button"
              className="nav-rail-btn"
              onClick={onOpenCommandPalette}
              aria-label="全局查找"
              data-testid="nav-rail-search-btn"
            >
              <Search size={18} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </ActionTooltip>
        ) : null}

        {onOpenApprovalLog ? (
          <ApprovalInboxPopover
            placement="nav-rail"
            onOpenApprovalLog={onOpenApprovalLog}
            onJumpToConversation={onJumpToConversation}
          />
        ) : null}

        <NavUserPopover
          open={openPopover === 'user'}
          onOpenChange={(open) => setOpenPopover(open ? 'user' : 'none')}
          user={user}
          isSettingsActive={isSettingsActive}
          isTriggerActive={isUserMenuActive}
          resolvedTheme={resolvedTheme}
          spaces={spaces}
          activeSpaceId={activeSpaceId}
          onSelectSpace={onSelectSpace}
          onOpenSettings={() => onSelectSection('settings')}
          onToggleTheme={onToggleTheme}
          onOpenMemoryInspector={onOpenMemoryInspector}
          onCheckUpdates={onCheckUpdates}
          onSignOut={onSignOut}
        />
      </div>
    </nav>
  );
}
