import { Bell, GitFork, Hash, MessageCircle, Users } from 'lucide-react';
import { ActionTooltip } from '../primitives';
import type { CommListTab, CommRailTab } from './commContactsTypes';

export interface CommIconRailProps {
  readonly activeRail: CommRailTab;
  readonly needsYouCount: number;
  readonly showWorkflows: boolean;
  readonly onSelectListTab: (tab: CommListTab) => void;
  readonly onOpenNeedsYou: () => void;
  readonly onToggleWorkflows: () => void;
}

const PRIMARY_ITEMS: ReadonlyArray<{ readonly id: CommListTab; readonly label: string }> = [
  { id: 'messages', label: '消息' },
  { id: 'contacts', label: '联系人' },
  { id: 'topics', label: '话题' },
];

export function CommIconRail({
  activeRail, needsYouCount, showWorkflows, onSelectListTab, onOpenNeedsYou, onToggleWorkflows,
}: CommIconRailProps) {
  const needsYouActive = activeRail === 'needs_you';
  const workflowsActive = activeRail === 'workflows';

  return (
    <nav className="comm-icon-rail" aria-label="沟通二级导航" data-comm-icon-rail="">
      <div className="comm-rail-group" role="tablist" aria-orientation="vertical" aria-label="沟通视图">
        {PRIMARY_ITEMS.map((item) => {
          const active = activeRail === item.id;
          return (
            <ActionTooltip key={item.id} label={item.label} side="right">
              <button
                type="button" role="tab" aria-selected={active} aria-label={item.label} title={item.label}
                className={`comm-rail-btn${active ? ' is-active' : ''}`}
                data-comm-rail={item.id} data-comm-subtab={item.id} onClick={() => onSelectListTab(item.id)}
              >
                {item.id === 'messages' ? <MessageCircle size={18} strokeWidth={1.75} aria-hidden="true" />
                  : item.id === 'contacts' ? <Users size={18} strokeWidth={1.75} aria-hidden="true" />
                    : <Hash size={18} strokeWidth={1.85} aria-hidden="true" />}
              </button>
            </ActionTooltip>
          );
        })}
      </div>

      <div className="comm-rail-group is-bottom" aria-label="沟通辅助入口">
        <ActionTooltip label="待处理" side="right">
          <button
            type="button" aria-label="待处理" aria-pressed={needsYouActive} title="待处理"
            className={`comm-rail-btn${needsYouActive ? ' is-active' : ''}`} data-comm-rail="needs_you" onClick={onOpenNeedsYou}
          >
            <Bell size={18} strokeWidth={1.75} aria-hidden="true" />
            {needsYouCount > 0 ? <span className="comm-rail-dot notification-dot needs-you" data-comm-needs-you-dot="" aria-hidden="true" /> : null}
          </button>
        </ActionTooltip>
        {showWorkflows ? (
          <ActionTooltip label="工作流" side="right">
            <button
              type="button" aria-label="工作流" aria-pressed={workflowsActive} title="工作流"
              className={`comm-rail-btn${workflowsActive ? ' is-active' : ''}`} data-comm-rail="workflows" onClick={onToggleWorkflows}
            >
              <GitFork size={18} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </ActionTooltip>
        ) : null}
      </div>
    </nav>
  );
}
