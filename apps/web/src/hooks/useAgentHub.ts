import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchSpaceNeedsYou,
  fetchSpaceSupervisor,
  normalizeAgentDot,
  type AgentDotPriority,
  type NeedsYouResponse,
  type SpaceSupervisorResponse,
  type WorkerConversationSummary,
} from '../api/agentHub';
import { createConversation } from '../api/endpoints';
import type {
  ApprovalSummary,
  AttentionDot,
  ConversationId,
  ConversationSummary,
  SpaceId,
} from '../api/types';

export type AgentHubMode = 'chat' | 'needs_you' | 'workflows';

export interface UseAgentHubOptions {
  readonly activeSpaceId: SpaceId | null;
  readonly conversations: readonly ConversationSummary[];
  readonly approvals: readonly ApprovalSummary[];
  readonly attentionDots: Readonly<Record<string, AttentionDot>>;
  readonly botsEnabled: boolean;
  readonly workflowsEnabled: boolean;
  readonly onSelectConversation: (id: ConversationId, spaceId?: SpaceId) => void;
  readonly onRefreshConversations: () => Promise<void>;
}

function isSupervisorConversation(conv: ConversationSummary): boolean {
  return conv.conversation_kind === 'supervisor';
}

function isActiveWorkerConversation(conv: ConversationSummary): boolean {
  if (conv.conversation_kind !== 'worker') return false;
  return conv.worker_status !== 'completed';
}

function computeHigherDot(
  a: AgentDotPriority,
  b: AgentDotPriority,
): AgentDotPriority {
  const rank = (d: AgentDotPriority): number =>
    d === 'needs_you' ? 3 : d === 'failed' ? 2 : d === 'unread' ? 1 : 0;
  return rank(a) >= rank(b) ? a : b;
}

export function useAgentHub({
  activeSpaceId,
  conversations,
  approvals,
  attentionDots,
  botsEnabled,
  workflowsEnabled,
  onSelectConversation,
  onRefreshConversations,
}: UseAgentHubOptions) {
  const [hubMode, setHubMode] = useState<AgentHubMode>('chat');
  const [roleDrawerOpen, setRoleDrawerOpen] = useState(false);
  const [supervisorData, setSupervisorData] =
    useState<SpaceSupervisorResponse | null>(null);
  const [needsYouData, setNeedsYouData] = useState<NeedsYouResponse | null>(
    null,
  );
  const [openingSupervisor, setOpeningSupervisor] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  const refreshHub = useCallback(() => {
    setRefreshTick((prev) => prev + 1);
  }, []);

  // Close role drawer or workflows mode if child plugins are toggled off.
  useEffect(() => {
    if (!botsEnabled && roleDrawerOpen) {
      setRoleDrawerOpen(false);
    }
  }, [botsEnabled, roleDrawerOpen]);

  useEffect(() => {
    if (!workflowsEnabled && hubMode === 'workflows') {
      setHubMode('chat');
    }
  }, [hubMode, workflowsEnabled]);

  // Fetch supervisor & needs-you state for active space (graceful fallback on older backends).
  useEffect(() => {
    if (!activeSpaceId) {
      setSupervisorData(null);
      setNeedsYouData(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;

    const localWorkers: WorkerConversationSummary[] = conversations
      .filter((c) => c.space_id === activeSpaceId && isActiveWorkerConversation(c))
      .map((conv) => ({
        conversation: conv,
        parent_conversation_id: conv.parent_conversation_id ?? ('' as ConversationId),
        status: conv.worker_status === 'blocked' ? 'blocked' : 'running',
        batch_id: conv.batch_id ?? null,
        bot_id: conv.bot_id ?? null,
        executor: conv.active_executor ?? null,
        dot_priority: normalizeAgentDot(conv.attention_dot ?? attentionDots[conv.id]),
      }));

    fetchSpaceSupervisor(activeSpaceId, controller.signal)
      .then((res) => {
        if (!cancelled) setSupervisorData(res);
      })
      .catch(() => {
        if (!cancelled) setSupervisorData(null);
      });

    fetchSpaceNeedsYou(activeSpaceId, approvals, localWorkers, controller.signal)
      .then((res) => {
        if (!cancelled) setNeedsYouData(res);
      })
      .catch(() => {
        if (!cancelled) setNeedsYouData(null);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeSpaceId, approvals, attentionDots, conversations, refreshTick]);

  const supervisorConversation = useMemo<ConversationSummary | null>(() => {
    if (supervisorData?.conversation && supervisorData.space_id === activeSpaceId) {
      return supervisorData.conversation;
    }
    if (!activeSpaceId) return null;
    return (
      conversations.find(
        (c) => c.space_id === activeSpaceId && isSupervisorConversation(c),
      ) ?? null
    );
  }, [activeSpaceId, conversations, supervisorData]);

  const activeWorkers = useMemo<readonly WorkerConversationSummary[]>(() => {
    if (!activeSpaceId) return [];
    const byId = new Map<ConversationId, WorkerConversationSummary>();

    if (supervisorData?.space_id === activeSpaceId) {
      for (const worker of supervisorData.workers) {
        if (worker.status !== 'completed') {
          byId.set(worker.conversation.id, worker);
        }
      }
    }

    for (const conv of conversations) {
      if (conv.space_id !== activeSpaceId || !isActiveWorkerConversation(conv)) {
        continue;
      }
      if (!byId.has(conv.id)) {
        byId.set(conv.id, {
          conversation: conv,
          parent_conversation_id: conv.parent_conversation_id ?? ('' as ConversationId),
          status: conv.worker_status === 'blocked' ? 'blocked' : 'running',
          batch_id: conv.batch_id ?? null,
          bot_id: conv.bot_id ?? null,
          executor: conv.active_executor ?? null,
          dot_priority: normalizeAgentDot(
            conv.attention_dot ??
              (conv.pending_approval_count > 0 ? 'needs_you' : attentionDots[conv.id]),
          ),
        });
      }
    }

    return Array.from(byId.values());
  }, [activeSpaceId, attentionDots, conversations, supervisorData]);

  const needsYouCount = useMemo(() => {
    if (needsYouData && needsYouData.space_id === activeSpaceId) {
      return needsYouData.total_count;
    }
    if (!activeSpaceId) return 0;
    const pendingApprovals = approvals.filter(
      (a) => a.status === 'pending' && a.space_id === activeSpaceId,
    ).length;
    const blockedWorkers = activeWorkers.filter((w) => w.status === 'blocked').length;
    return pendingApprovals + blockedWorkers;
  }, [activeSpaceId, activeWorkers, approvals, needsYouData]);

  const supervisorDot = useMemo<AgentDotPriority>(() => {
    let dot: AgentDotPriority = supervisorData?.dot_priority ?? null;
    if (supervisorConversation) {
      if (supervisorConversation.pending_approval_count > 0) {
        dot = computeHigherDot(dot, 'needs_you');
      }
      const mapped = normalizeAgentDot(
        supervisorConversation.attention_dot ??
          attentionDots[supervisorConversation.id],
      );
      dot = computeHigherDot(dot, mapped);
    }
    return dot;
  }, [attentionDots, supervisorConversation, supervisorData?.dot_priority]);

  const hiddenFromRegularListIds = useMemo<ReadonlySet<ConversationId>>(() => {
    const ids = new Set<ConversationId>();
    if (supervisorConversation) ids.add(supervisorConversation.id);
    for (const worker of activeWorkers) {
      ids.add(worker.conversation.id);
    }
    return ids;
  }, [activeWorkers, supervisorConversation]);

  const openSupervisor = useCallback(async () => {
    if (!activeSpaceId) return;
    setHubMode('chat');
    if (supervisorConversation) {
      onSelectConversation(supervisorConversation.id, activeSpaceId);
      return;
    }
    if (openingSupervisor) return;
    setOpeningSupervisor(true);
    try {
      const res = await fetchSpaceSupervisor(activeSpaceId);
      setSupervisorData(res);
      await onRefreshConversations();
      onSelectConversation(res.conversation.id, activeSpaceId);
    } catch {
      try {
        const created = await createConversation({
          space_id: activeSpaceId,
          title: '总管（Super Agent）',
          agent_name: '总管',
        });
        await onRefreshConversations();
        onSelectConversation(created.id, activeSpaceId);
      } catch {
        // Leave current view intact on failure.
      }
    } finally {
      setOpeningSupervisor(false);
    }
  }, [
    activeSpaceId,
    onRefreshConversations,
    onSelectConversation,
    openingSupervisor,
    supervisorConversation,
  ]);

  const openNeedsYou = useCallback(() => {
    setHubMode('needs_you');
    refreshHub();
  }, [refreshHub]);

  const openWorkflowsSubView = useCallback(() => {
    if (!workflowsEnabled) return;
    setHubMode('workflows');
  }, [workflowsEnabled]);

  const openWorkerConversation = useCallback(
    (convId: ConversationId, spaceId?: SpaceId) => {
      setHubMode('chat');
      onSelectConversation(convId, spaceId ?? activeSpaceId ?? undefined);
    },
    [activeSpaceId, onSelectConversation],
  );

  return {
    hubMode,
    setHubMode,
    roleDrawerOpen,
    setRoleDrawerOpen,
    supervisorConversation,
    supervisorDot,
    supervisorCapsule: supervisorData?.work_capsule ?? null,
    activeWorkers,
    needsYouData,
    needsYouCount,
    hiddenFromRegularListIds,
    openingSupervisor,
    openSupervisor,
    openNeedsYou,
    openWorkflowsSubView,
    openWorkerConversation,
    refreshHub,
  };
}
