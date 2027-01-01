import {
  AlertCircle,
  Bot,
  Loader2,
  Star,
  Workflow,
} from 'lucide-react';
import type {
  AgentDotPriority,
  SupervisorWorkCapsule,
  WorkerConversationSummary,
} from '../api/agentHub';
import type { ConversationId, SpaceId } from '../api/types';
import type { AgentHubMode } from '../hooks/useAgentHub';
import '../components/agent-hub/agent-hub.css';

function toCssDotClass(dot: AgentDotPriority): string | null {
  if (dot === 'needs_you') return 'needs-you';
  if (dot === 'failed') return 'failed';
  if (dot === 'unread') return 'unread';
  return null;
}

export interface AgentHubSidebarTopProps {
  readonly hubMode: AgentHubMode;
  readonly selectedConversationId: ConversationId | null;
  readonly supervisorConversationId: ConversationId | null;
  readonly supervisorDot: AgentDotPriority;
  readonly supervisorCapsule: SupervisorWorkCapsule | null;
  readonly openingSupervisor?: boolean;
  readonly needsYouCount: number;
  readonly activeWorkers: readonly WorkerConversationSummary[];
  readonly onOpenSupervisor: () => void;
  readonly onOpenNeedsYou: () => void;
  readonly onOpenWorker: (id: ConversationId, spaceId?: SpaceId) => void;
}

export function AgentHubSidebarTop({
  hubMode,
  selectedConversationId,
  supervisorConversationId,
  supervisorDot,
  supervisorCapsule,
  openingSupervisor = false,
  needsYouCount,
  activeWorkers,
  onOpenSupervisor,
  onOpenNeedsYou,
  onOpenWorker,
}: AgentHubSidebarTopProps) {
  const supervisorSelected =
    hubMode === 'chat' &&
    Boolean(supervisorConversationId) &&
    selectedConversationId === supervisorConversationId;
  const supervisorDotClass = toCssDotClass(supervisorDot);

  return (
    <>
      <div className="hub-pinned-section" aria-label="AI 中枢置顶入口">
        <button
          type="button"
          className={`hub-sidebar-row${supervisorSelected ? ' is-selected' : ''}`}
          aria-current={supervisorSelected ? 'page' : undefined}
          disabled={openingSupervisor}
          onClick={onOpenSupervisor}
          data-hub-entry="supervisor"
        >
          <span className="hub-sidebar-icon" aria-hidden="true">
            <Star size={14} strokeWidth={1.85} />
          </span>
          <span className="hub-sidebar-row-body">
            <span className="hub-sidebar-row-title truncate">
              总管（Super Agent）
            </span>
            {supervisorCapsule?.headline ? (
              <span className="hub-sidebar-row-sub truncate">
                {supervisorCapsule.headline}
              </span>
            ) : null}
          </span>
          {supervisorDotClass ? (
            <span className="roster-item-trail" aria-hidden="true">
              <span className={`notification-dot ${supervisorDotClass}`} />
            </span>
          ) : null}
        </button>

        {needsYouCount > 0 ? (
          <button
            type="button"
            className={`hub-sidebar-row${hubMode === 'needs_you' ? ' is-selected' : ''}`}
            aria-current={hubMode === 'needs_you' ? 'page' : undefined}
            onClick={onOpenNeedsYou}
            data-hub-entry="needs-you"
          >
            <span className="hub-sidebar-icon" aria-hidden="true">
              <AlertCircle size={14} strokeWidth={1.85} />
            </span>
            <span className="hub-sidebar-row-body">
              <span className="hub-sidebar-row-title truncate">需要我处理</span>
              <span className="hub-sidebar-row-sub truncate">
                审批、提问与阻塞事项
              </span>
            </span>
            <span className="roster-item-trail" aria-hidden="true">
              <span className="notification-dot needs-you" />
            </span>
          </button>
        ) : null}
      </div>

      {activeWorkers.length > 0 ? (
        <section className="roster-group" aria-label="后台进行中">
          <div className="roster-group-header">
            <span className="roster-group-label">
              <span className="roster-group-name">后台进行中</span>
            </span>
          </div>
          {activeWorkers.map((worker) => {
            const conv = worker.conversation;
            const isSelected =
              hubMode === 'chat' && selectedConversationId === conv.id;
            const dotClass =
              toCssDotClass(worker.dot_priority) ??
              (worker.status === 'blocked' ? 'needs-you' : null);

            return (
              <button
                key={conv.id}
                type="button"
                className={`hub-sidebar-row${isSelected ? ' is-selected' : ''}`}
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => onOpenWorker(conv.id, conv.space_id)}
                data-hub-worker={conv.id}
              >
                <span className="hub-sidebar-icon" aria-hidden="true">
                  {worker.status === 'running' ? (
                    <Loader2
                      size={13}
                      strokeWidth={2}
                      className="hub-worker-spin"
                    />
                  ) : (
                    <AlertCircle size={13} strokeWidth={1.85} />
                  )}
                </span>
                <span className="hub-sidebar-row-body">
                  <span className="hub-sidebar-row-title truncate">
                    {conv.title || '后台子任务'}
                  </span>
                  <span className="hub-sidebar-row-sub truncate">
                    {worker.blocked_reason ||
                      conv.last_message_preview ||
                      '后台执行中，点击可直接插话'}
                  </span>
                </span>
                {dotClass ? (
                  <span className="roster-item-trail" aria-hidden="true">
                    <span className={`notification-dot ${dotClass}`} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </section>
      ) : null}
    </>
  );
}

export interface AgentHubSidebarFooterProps {
  readonly botsEnabled: boolean;
  readonly workflowsEnabled: boolean;
  readonly roleDrawerOpen: boolean;
  readonly workflowsActive: boolean;
  readonly onToggleRoleDrawer: () => void;
  readonly onToggleWorkflows: () => void;
}

export function AgentHubSidebarFooter({
  botsEnabled,
  workflowsEnabled,
  roleDrawerOpen,
  workflowsActive,
  onToggleRoleDrawer,
  onToggleWorkflows,
}: AgentHubSidebarFooterProps) {
  if (!botsEnabled && !workflowsEnabled) return null;

  return (
    <div className="hub-sidebar-submodes" aria-label="AI 中枢扩展能力">
      {botsEnabled ? (
        <button
          type="button"
          className={`hub-submode-btn${roleDrawerOpen ? ' is-active' : ''}`}
          aria-pressed={roleDrawerOpen}
          onClick={onToggleRoleDrawer}
          data-hub-submode="roles"
        >
          <Bot size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>专职岗位</span>
        </button>
      ) : null}
      {workflowsEnabled ? (
        <button
          type="button"
          className={`hub-submode-btn${workflowsActive ? ' is-active' : ''}`}
          aria-pressed={workflowsActive}
          onClick={onToggleWorkflows}
          data-hub-submode="workflows"
        >
          <Workflow size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>自动化</span>
        </button>
      ) : null}
    </div>
  );
}
