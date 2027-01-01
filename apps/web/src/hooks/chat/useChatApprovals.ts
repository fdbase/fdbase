import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { humanizeApiError } from '../../api/client';
import { decideApproval } from '../../api/endpoints';
import type { ApprovalId, ApprovalSummary, ConversationSummary, MessageView } from '../../api/types';

export interface UseChatApprovalsParams {
  readonly conversation: ConversationSummary | null;
  readonly conversationIdRef: MutableRefObject<string | null>;
  readonly messages: readonly MessageView[];
  readonly approvals: readonly ApprovalSummary[];
  readonly loadHistoryRef: MutableRefObject<
    (convId: string, signal?: AbortSignal, silent?: boolean) => Promise<void>
  >;
  readonly refreshApprovals: () => Promise<void>;
  readonly refreshConversations: () => Promise<void>;
  readonly clearConversationPendingApproval: (conversationId: string) => void;
}

export function useChatApprovals({
  conversation, conversationIdRef, messages, approvals,
  loadHistoryRef, refreshApprovals, refreshConversations, clearConversationPendingApproval,
}: UseChatApprovalsParams) {
  const [streamedApprovals, setStreamedApprovals] = useState<Record<ApprovalId, ApprovalSummary>>({});
  const [decidingId, setDecidingId] = useState<ApprovalId | null>(null);
  const [decideErrors, setDecideErrors] = useState<Record<ApprovalId, string>>({});
  const approvalResyncTimerRef = useRef<number | null>(null);

  const clearResyncTimer = useCallback(() => {
    if (approvalResyncTimerRef.current !== null) {
      window.clearTimeout(approvalResyncTimerRef.current);
      approvalResyncTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearResyncTimer, [clearResyncTimer, conversation?.id]);
  useEffect(() => clearResyncTimer, [clearResyncTimer]);

  const approvalById = useMemo(() => {
    const map = new Map<ApprovalId, ApprovalSummary>();
    for (const item of Object.values(streamedApprovals)) map.set(item.id, item);
    for (const item of approvals) map.set(item.id, item);
    return map;
  }, [approvals, streamedApprovals]);

  // Extra pending approvals for this conversation not directly attached to a rendered message.
  const unattachedApprovals = useMemo(() => {
    if (!conversation) return [];
    const attachedIds = new Set(
      messages.map((m) => m.approval_id).filter((id): id is string => Boolean(id)),
    );
    return Array.from(approvalById.values()).filter(
      (item) =>
        item.conversation_id === conversation.id &&
        item.status === 'pending' &&
        !attachedIds.has(item.id),
    );
  }, [approvalById, conversation, messages]);

  const handleDecideInline = useCallback(
    async (id: ApprovalId, decision: 'approve' | 'reject') => {
      const targetConvId = conversation?.id ?? null;
      setDecidingId(id);
      setDecideErrors((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      try {
        const updated = await decideApproval(id, { decision });
        setStreamedApprovals((prev) => ({ ...prev, [updated.id]: updated }));
        const resolvedConvId = updated.conversation_id ?? targetConvId;
        if (resolvedConvId) clearConversationPendingApproval(resolvedConvId);
        const refreshTasks: Promise<unknown>[] = [refreshApprovals(), refreshConversations()];
        if (targetConvId) refreshTasks.push(loadHistoryRef.current(targetConvId, undefined, true));
        await Promise.all(refreshTasks);
        if (targetConvId && decision === 'approve') {
          clearResyncTimer();
          approvalResyncTimerRef.current = window.setTimeout(() => {
            approvalResyncTimerRef.current = null;
            if (conversationIdRef.current !== targetConvId) return;
            void Promise.all([
              loadHistoryRef.current(targetConvId, undefined, true),
              refreshConversations(),
            ]);
          }, 1500);
        }
      } catch (err) {
        setDecideErrors((prev) => ({ ...prev, [id]: humanizeApiError(err) }));
      } finally {
        setDecidingId(null);
      }
    },
    [
      clearConversationPendingApproval, clearResyncTimer, conversation?.id,
      conversationIdRef, loadHistoryRef, refreshApprovals, refreshConversations,
    ],
  );

  return {
    streamedApprovals, setStreamedApprovals, approvalById,
    unattachedApprovals, decidingId, decideErrors, handleDecideInline,
  };
}
