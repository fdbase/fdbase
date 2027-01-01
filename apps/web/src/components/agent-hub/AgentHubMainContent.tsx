import { lazy, Suspense } from 'react';
import type {
  ApprovalId,
  ConversationId,
  ConversationSummary,
  DocumentId,
  SpaceId,
  TableId,
} from '../../api/types';
import type { useAgentHub } from '../../hooks/useAgentHub';
import type { NavSection } from '../../shell/NavRail';
import { ChatCanvas } from '../../views/ChatCanvas';
import { NeedsYouPanel } from './NeedsYouPanel';
import { RolePresetsDrawer } from './RolePresetsDrawer';

const WorkflowsView = lazy(() =>
  import('../../views/WorkflowsView').then((m) => ({ default: m.WorkflowsView })),
);

export interface AgentHubMainContentProps {
  readonly agentHub: ReturnType<typeof useAgentHub>;
  readonly selectedConversation: ConversationSummary | null;
  readonly resolvedSpaceId: SpaceId | null;
  readonly botsChildEnabled: boolean;
  readonly workflowsChildEnabled: boolean;
  readonly onCreateConversation: () => void;
  readonly onSelectConversation: (convId: ConversationId, spaceId?: SpaceId) => void;
  readonly onOpenDocument: (docId: DocumentId) => void;
  readonly onOpenTable: (tableId: TableId) => void;
  readonly onNavigateSection: (section: NavSection) => void;
  readonly onNavigateFdbUri: (sourceUri: string) => void;
  readonly onSelectApproval: (approvalId: ApprovalId) => void;
  readonly onRefreshAfterResolve: () => void;
  readonly onRefreshConversations: () => void;
}

export function AgentHubMainContent({
  agentHub,
  selectedConversation,
  resolvedSpaceId,
  botsChildEnabled,
  workflowsChildEnabled,
  onCreateConversation,
  onSelectConversation,
  onOpenDocument,
  onOpenTable,
  onNavigateSection,
  onNavigateFdbUri,
  onSelectApproval,
  onRefreshAfterResolve,
  onRefreshConversations,
}: AgentHubMainContentProps) {
  return (
    <div className="agent-hub-layout">
      <div className="agent-hub-stage">
        {agentHub.hubMode === 'needs_you' ? (
          <NeedsYouPanel
            data={agentHub.needsYouData}
            onRefresh={agentHub.refreshHub}
            onResolved={onRefreshAfterResolve}
            onOpenConversation={(convId, spaceId) => {
              agentHub.setHubMode('chat');
              onSelectConversation(convId, spaceId);
            }}
            onOpenWorkflows={
              workflowsChildEnabled ? agentHub.openWorkflowsSubView : undefined
            }
          />
        ) : agentHub.hubMode === 'workflows' && workflowsChildEnabled ? (
          <Suspense
            fallback={
              <div className="app-route-loading" role="status">
                正在加载自动化与工作流…
              </div>
            }
          >
            <WorkflowsView rosterCollapsed />
          </Suspense>
        ) : (
          <ChatCanvas
            conversation={selectedConversation}
            onCreateConversation={onCreateConversation}
            onSelectConversation={onSelectConversation}
            onJumpToApprovals={(approvalId) => {
              if (approvalId) onSelectApproval(approvalId);
              agentHub.openNeedsYou();
            }}
            onOpenDocument={onOpenDocument}
            onOpenTable={onOpenTable}
            onNavigateSection={onNavigateSection}
            onNavigateFdbUri={onNavigateFdbUri}
          />
        )}
      </div>
      {botsChildEnabled ? (
        <RolePresetsDrawer
          open={agentHub.roleDrawerOpen}
          spaceId={resolvedSpaceId}
          onClose={() => agentHub.setRoleDrawerOpen(false)}
          onStartConversation={(created) => {
            agentHub.setHubMode('chat');
            onSelectConversation(created.id, created.space_id);
            onRefreshConversations();
          }}
        />
      ) : null}
    </div>
  );
}
