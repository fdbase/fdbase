import type {
  MemoryKind,
  MemoryTier,
  SpaceId,
} from '../../api/types';
import type {
  MemoryCitationItem,
  MemoryDreamBatchDecisionRequest,
  MemoryDreamProposalView,
} from '../../hooks/useMemoryHub';
import type { ToolTraceStep } from '../../views/chat/ThinkingRow';

/* ==========================================================================
   Memory Bookkeeping Tool Classification & Partitioning
   ========================================================================== */

export interface MemoryBookkeepingStep {
  id: string;
  tool_name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed';
  timestamp?: string;
}

const BOOKKEEPING_TOOL_RE =
  /^(?:memory_(?:bookkeeping|touch|access_log|warm_patch|prune|dream_sync|stats|mark_stale)|bookkeeping(?:[._-].*)?)$/i;

/**
 * Classifies whether a tool invocation is a silent background memory bookkeeping call
 * that should be folded out of the main reading stream by default.
 */
export function isBookkeepingMemoryTool(toolName: string): boolean {
  return BOOKKEEPING_TOOL_RE.test(toolName.trim());
}

/**
 * Partitions chat tool trace steps into user-facing tool steps and silent background
 * memory bookkeeping steps for Slot ④ folding.
 */
export function partitionToolSteps(steps: readonly ToolTraceStep[]): {
  visibleSteps: ToolTraceStep[];
  bookkeepingSteps: MemoryBookkeepingStep[];
} {
  if (steps.length === 0) {
    return { visibleSteps: [], bookkeepingSteps: [] };
  }
  const visibleSteps: ToolTraceStep[] = [];
  const bookkeepingSteps: MemoryBookkeepingStep[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (isBookkeepingMemoryTool(step.tool_name)) {
      bookkeepingSteps.push({
        id: step.id ?? `${step.tool_name}-${i}`,
        tool_name: step.tool_name,
        summary: step.summary?.trim() || '后台记忆维护',
        status:
          step.status === 'running' || step.status === 'failed'
            ? step.status
            : 'completed',
      });
    } else {
      visibleSteps.push(step);
    }
  }
  return { visibleSteps, bookkeepingSteps };
}

/* ==========================================================================
   Inline Memory Citations Extraction & Ranking
   ========================================================================== */

/**
 * Deduplicates citations by `entry_id` (keeping the highest score) and sorts
 * deterministically by descending score then `entry_id`, matching E7 backend ranking.
 */
export function rankInlineMemoryCitations(
  citations: MemoryCitationItem[],
  maxItems = 8,
): MemoryCitationItem[] {
  if (maxItems <= 0 || citations.length === 0) return [];
  const sorted = [...citations].sort((a, b) => {
    const scoreA =
      typeof a.score === 'number' && Number.isFinite(a.score) ? a.score : 0;
    const scoreB =
      typeof b.score === 'number' && Number.isFinite(b.score) ? b.score : 0;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return a.entry_id.localeCompare(b.entry_id);
  });
  const seen = new Set<string>();
  const result: MemoryCitationItem[] = [];
  for (const item of sorted) {
    if (!item.entry_id || seen.has(item.entry_id)) continue;
    seen.add(item.entry_id);
    result.push(item);
    if (result.length >= maxItems) break;
  }
  return result;
}

/**
 * Extracts memory citations from assistant message `metadata_json`.
 */
export function extractMemoryCitations(metadata: unknown): MemoryCitationItem[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const record = metadata as Record<string, unknown>;
  const rawList = Array.isArray(record.memory_citations)
    ? record.memory_citations
    : Array.isArray(record.memoryCitations)
      ? record.memoryCitations
      : [];
  const items: MemoryCitationItem[] = [];
  for (const raw of rawList) {
    if (typeof raw !== 'object' || raw === null) continue;
    const c = raw as Record<string, unknown>;
    const entryId =
      typeof c.entry_id === 'string' && c.entry_id.trim()
        ? c.entry_id.trim()
        : typeof c.id === 'string' && c.id.trim()
          ? c.id.trim()
          : '';
    const summaryLine =
      typeof c.summary_line === 'string' && c.summary_line.trim()
        ? c.summary_line.trim()
        : typeof c.content === 'string' && c.content.trim()
          ? c.content.trim()
          : '';
    if (!entryId || !summaryLine) continue;
    const tier: MemoryTier =
      c.tier === 'hot_index' || c.tier === 'cold_note' ? c.tier : 'cold_note';
    items.push({
      entry_id: entryId,
      summary_line: summaryLine,
      topic_path: typeof c.topic_path === 'string' ? c.topic_path : null,
      tier,
      source_uri: typeof c.source_uri === 'string' ? c.source_uri : null,
      score:
        typeof c.score === 'number' && Number.isFinite(c.score)
          ? c.score
          : undefined,
      stale: typeof c.stale === 'boolean' ? c.stale : undefined,
      stale_reason: typeof c.stale_reason === 'string' ? c.stale_reason : null,
    });
  }
  return items;
}

/* ==========================================================================
   Inline Save Popover Draft & Chinese IME Guards
   ========================================================================== */

export interface SuggestedMemoryDraft {
  content: string;
  kind: MemoryKind;
  tier: MemoryTier;
  topicPath: string;
  sourceUri: string;
}

export interface ImeKeyEventLike {
  key?: string;
  keyCode?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
}

/**
 * Chinese / CJK IME guard: returns true while an IME composition session is active
 * so Enter/Escape never prematurely submits or dismisses the popover.
 */
export function isImeComposingKeyEvent(event: ImeKeyEventLike): boolean {
  return Boolean(
    event.nativeEvent?.isComposing ||
      event.isComposing ||
      event.keyCode === 229,
  );
}

/**
 * Determines whether a keyboard event on the save popover textarea should submit.
 */
export function shouldSubmitMemorySaveKeyEvent(
  event: ImeKeyEventLike,
): boolean {
  if (isImeComposingKeyEvent(event)) return false;
  return event.key === 'Enter' && Boolean(event.metaKey || event.ctrlKey);
}

/**
 * Strips raw Markdown syntax from message excerpts so prefilled memory drafts
 * read cleanly as plain prose.
 */
export function stripMarkdownForMemoryDraft(raw: string): string {
  return raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(
      /(^|[\s(（【「『“])\*([^*\n]+)\*(?=[\s).,。，；：！？】」』”]|$)/g,
      '$1$2',
    )
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Humanizes internal Dream run trigger_reason codes into concise Chinese labels.
 */
export function humanizeDreamTriggerReason(reason?: string | null): string {
  const trimmed = reason?.trim() ?? '';
  if (!trimmed) return '定时整理';
  const lower = trimmed.toLowerCase();
  if (
    lower === 'showcase_team_hitl_dream' ||
    lower === 'team_batch' ||
    lower.includes('team_hitl') ||
    lower.includes('team_batch')
  ) {
    return '团队批量整理';
  }
  if (
    lower === 'showcase_personal_dream' ||
    lower === 'personal' ||
    lower.includes('personal_dream') ||
    lower.includes('personal_silent')
  ) {
    return '个人静默整理';
  }
  if (
    lower === 'idle_window' ||
    lower === 'scheduled_idle' ||
    lower === 'idle'
  ) {
    return '空闲窗口整理';
  }
  if (lower === 'scheduled' || lower === 'cron' || lower === 'daily') {
    return '定时整理';
  }
  if (lower === 'manual' || lower === 'user_trigger' || lower === 'user') {
    return '手动触发整理';
  }
  if (lower === 'session_end' || lower === 'conversation_end') {
    return '会话结束整理';
  }
  if (lower === 'threshold' || lower === 'hot_cap' || lower === 'token_cap') {
    return '热层水位整理';
  }
  if (/^[a-z0-9_.-]+$/.test(trimmed)) {
    return '后台自动整理';
  }
  return trimmed;
}

/**
 * Builds deterministic default draft fields for one-click "沉淀为记忆".
 */
export function buildSuggestedMemoryDraft(input: {
  spaceId: SpaceId;
  messageId: string;
  conversationId?: string;
  content: string;
  suggestedKind?: MemoryKind;
  suggestedTier?: MemoryTier;
  suggestedTopicPath?: string;
}): SuggestedMemoryDraft {
  const trimmed = stripMarkdownForMemoryDraft(input.content);
  const kind: MemoryKind =
    input.suggestedKind ??
    (/偏好|习惯|称呼|风格/.test(trimmed)
      ? 'preference'
      : /决定|方案|拍板|选型/.test(trimmed)
        ? 'decision'
        : /步骤|流程|规范/.test(trimmed)
          ? 'procedure'
          : 'fact');

  const tier: MemoryTier =
    input.suggestedTier ??
    (trimmed.length > 0 &&
    trimmed.length <= 160 &&
    (kind === 'preference' || kind === 'decision')
      ? 'hot_index'
      : 'cold_note');

  const defaultTopicByKind: Record<MemoryKind, string> = {
    fact: 'facts/chat',
    preference: 'preferences/workflow',
    decision: 'decisions/chat',
    procedure: 'procedures/chat',
    episode: 'episodes/chat',
  };

  const topicPath =
    input.suggestedTopicPath?.trim() || defaultTopicByKind[kind];

  const sourceUri = input.conversationId
    ? `fdb://${input.spaceId}/conversations/${input.conversationId}/messages/${input.messageId}`
    : `fdb://${input.spaceId}/messages/${input.messageId}`;

  return {
    content: trimmed,
    kind,
    tier,
    topicPath,
    sourceUri,
  };
}

/* ==========================================================================
   Dreaming Batch HITL Decision Payload Helper
   ========================================================================== */

/**
 * Pure helper constructing the batch HITL decision payload for partial or reject-all approval.
 */
export function buildDreamBatchDecisionPayload(
  proposals: ReadonlyArray<Pick<MemoryDreamProposalView, 'id'>>,
  selectedIds: ReadonlySet<string>,
  mode: 'apply_selected' | 'reject_all',
): MemoryDreamBatchDecisionRequest {
  if (mode === 'reject_all') {
    return {
      approved_proposal_ids: [],
      rejected_proposal_ids: proposals.map((item) => item.id),
    };
  }
  const approved: string[] = [];
  const rejected: string[] = [];
  for (const item of proposals) {
    if (selectedIds.has(item.id)) {
      approved.push(item.id);
    } else {
      rejected.push(item.id);
    }
  }
  return {
    approved_proposal_ids: approved,
    rejected_proposal_ids: rejected,
  };
}
