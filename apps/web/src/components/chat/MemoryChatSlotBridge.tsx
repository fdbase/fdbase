import { useCallback, useEffect, useMemo, useState } from 'react';
import { ingestSpaceMemory } from '../../api/client';
import type {
  ConversationId,
  DocumentId,
  MemoryIngestRequest,
  MessageId,
  SpaceId,
} from '../../api/types';
import {
  decideMemoryDreamProposals,
  listMemoryDreamRuns,
  type MemoryDreamBatchDecisionRequest,
  type MemoryDreamRunView,
} from '../../hooks/useMemoryHub';
import type { NavSection } from '../../shell/NavRail';
import { MemoryBookkeepingFold } from './MemoryBookkeepingFold';
import { MemoryInlineCitations } from './MemoryInlineCitations';
import { MemoryInlineDreamApprovalCard } from './MemoryInlineDreamApprovalCard';
import { MemoryInlineSavePopover } from './MemoryInlineSavePopover';
import {
  extractMemoryCitations,
  type MemoryBookkeepingStep,
} from './memoryInlineHelpers';

/* ==========================================================================
   1. AI Reply Meta Bar — Memory Citations Pill + Expand + fdb:// Navigation
   ========================================================================== */

export interface MemoryCitationsSlotProps {
  metadata: unknown;
  onNavigateFdbUri?: (sourceUri: string) => void;
  onOpenDocument?: (documentId: DocumentId) => void;
  onNavigateSection?: (section: NavSection) => void;
}

export function MemoryCitationsSlot({
  metadata,
  onNavigateFdbUri,
  onOpenDocument,
  onNavigateSection,
}: MemoryCitationsSlotProps) {
  const citations = useMemo(
    () => extractMemoryCitations(metadata),
    [metadata],
  );

  const handleNavigateUri = useCallback(
    (sourceUri: string) => {
      if (onNavigateFdbUri) {
        onNavigateFdbUri(sourceUri);
        return;
      }
      const trimmed = sourceUri.trim();
      if (!trimmed.startsWith('fdb://')) return;
      const [pathPart] = trimmed.slice('fdb://'.length).split('#', 2);
      const segments = pathPart.split('/').filter(Boolean);
      const kbIdx = segments.indexOf('kb');
      if (kbIdx >= 0 && segments[kbIdx + 1] === 'doc' && segments[kbIdx + 2]) {
        onOpenDocument?.(segments[kbIdx + 2] as DocumentId);
        return;
      }
      if (segments.includes('table') || segments.includes('tables')) {
        onNavigateSection?.('tables');
        return;
      }
      if (segments.includes('meetings')) {
        onNavigateSection?.('meetings');
        return;
      }
      void navigator.clipboard?.writeText(trimmed).catch(() => {});
    },
    [onNavigateFdbUri, onNavigateSection, onOpenDocument],
  );

  if (citations.length === 0) {
    return null;
  }

  return (
    <MemoryInlineCitations
      citations={citations}
      onNavigateFdbUri={handleNavigateUri}
    />
  );
}

/* ==========================================================================
   2. Message Hover Action Bar — One-Click "沉淀为记忆" Save Popover
   ========================================================================== */

export interface MemoryMessageSaveSlotProps {
  spaceId: SpaceId;
  conversationId: ConversationId;
  messageId: MessageId;
  content: string;
}

export function MemoryMessageSaveSlot({
  spaceId,
  conversationId,
  messageId,
  content,
}: MemoryMessageSaveSlotProps) {
  const trimmed = content.trim();

  const handleSave = useCallback(
    async (req: MemoryIngestRequest): Promise<boolean> => {
      try {
        await ingestSpaceMemory(spaceId, req);
        return true;
      } catch {
        return false;
      }
    },
    [spaceId],
  );

  if (!trimmed) {
    return null;
  }

  return (
    <MemoryInlineSavePopover
      spaceId={spaceId}
      conversationId={conversationId}
      messageId={messageId}
      initialContent={trimmed}
      onSave={handleSave}
    />
  );
}

/* ==========================================================================
   3. Chat Stream Slot ④ — Silent Bookkeeping Fold
   ========================================================================== */

export interface MemoryBookkeepingSlotProps {
  steps: MemoryBookkeepingStep[];
}

export function MemoryBookkeepingSlot({ steps }: MemoryBookkeepingSlotProps) {
  if (steps.length === 0) {
    return null;
  }
  return <MemoryBookkeepingFold steps={steps} />;
}

/* ==========================================================================
   4. Chat Stream Slot ④ — Dreaming Batch HITL Approval Cards
   ========================================================================== */

export interface MemoryDreamStreamSlotProps {
  spaceId: SpaceId;
  /** Optional pre-supplied runs (used by unit tests or parent overrides). */
  runs?: MemoryDreamRunView[];
  onDecideRun?: (
    runId: string,
    req: MemoryDreamBatchDecisionRequest,
  ) => Promise<boolean>;
}

export function MemoryDreamStreamSlot({
  spaceId,
  runs: runsOverride,
  onDecideRun,
}: MemoryDreamStreamSlotProps) {
  const [fetchedRuns, setFetchedRuns] = useState<MemoryDreamRunView[]>([]);

  useEffect(() => {
    if (runsOverride !== undefined || !spaceId) return;
    const controller = new AbortController();
    void listMemoryDreamRuns(spaceId, 10, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setFetchedRuns(list);
        }
      })
      .catch(() => {
        // Non-blocking: dream runs are optional background proposals.
      });
    return () => {
      controller.abort();
    };
  }, [runsOverride, spaceId]);

  const activeRuns = runsOverride ?? fetchedRuns;

  const pendingRuns = useMemo(
    () =>
      activeRuns.filter(
        (run) =>
          run.status === 'pending_approval' &&
          Array.isArray(run.proposals) &&
          run.proposals.length > 0,
      ),
    [activeRuns],
  );

  const handleDecide = useCallback(
    async (
      runId: string,
      req: MemoryDreamBatchDecisionRequest,
    ): Promise<boolean> => {
      if (onDecideRun) {
        return onDecideRun(runId, req);
      }
      try {
        await decideMemoryDreamProposals(spaceId, runId, req);
        return true;
      } catch {
        return false;
      }
    },
    [onDecideRun, spaceId],
  );

  if (pendingRuns.length === 0) {
    return null;
  }

  return (
    <>
      {pendingRuns.map((run) => (
        <div key={run.id} className="chat-unattached-approval">
          <MemoryInlineDreamApprovalCard
            run={run}
            onDecide={(req) => handleDecide(run.id, req)}
          />
        </div>
      ))}
    </>
  );
}
