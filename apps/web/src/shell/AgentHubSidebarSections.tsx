import type {
  AgentDotPriority,
  SupervisorWorkCapsule,
  WorkerConversationSummary,
} from '../api/agentHub';
import type { ConversationId, SpaceId } from '../api/types';
import type { AgentHubMode } from '../hooks/useAgentHub';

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

export interface AgentHubSidebarFooterProps {
  readonly botsEnabled: boolean;
  readonly workflowsEnabled: boolean;
  readonly roleDrawerOpen: boolean;
  readonly workflowsActive: boolean;
  readonly onToggleRoleDrawer: () => void;
  readonly onToggleWorkflows: () => void;
}

/**
 * Declarative descriptor carrier consumed by SplitCard's 48px WeChat Icon Rail
 * and unified Contacts/Messages model. Renders nothing inline so legacy stacked
 * sidebar rows never pollute the 272px list column.
 */
export function AgentHubSidebarTop(props: AgentHubSidebarTopProps): null {
  void props;
  return null;
}

/**
 * Declarative descriptor carrier for child-plugin capabilities (bots/workflows).
 * Bots merge directly into Contacts; Workflows mounts on the 48px Icon Rail.
 */
export function AgentHubSidebarFooter(props: AgentHubSidebarFooterProps): null {
  void props;
  return null;
}
