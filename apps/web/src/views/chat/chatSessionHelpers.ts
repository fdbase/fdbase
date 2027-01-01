import type {
  CompactionRecord,
  ConversationId,
  MessageView,
  SkillSummary,
} from '../../api/types';
import type { QuoteTarget } from '../../hooks/useChatCanvas';
import type { NavSection } from '../../shell/NavRail';
import {
  applyLocalRunEventToTurn,
  type LocalRunTurn,
  type RawLocalRunEvent,
} from '../chat-local-harness';
import {
  formatFileSize,
  type ChatAttachment,
  type CompactionDividerEntry,
  type MentionResourceItem,
} from './types';

export type ChatTimelineEntry =
  | {
      readonly kind: 'message';
      readonly message: MessageView;
      readonly createdAt: string;
      readonly timestampMs: number;
      readonly order: number;
    }
  | {
      readonly kind: 'local_turn';
      readonly turn: LocalRunTurn;
      readonly createdAt: string;
      readonly timestampMs: number;
      readonly order: number;
    };

function parseTimelineMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Merges cloud messages and local harness turns into a single chronologically
 * ordered timeline by `created_at` / `createdAt` with stable tie-breaking.
 */
export function buildMergedChatTimeline(
  messages: readonly MessageView[],
  localTurns: readonly LocalRunTurn[],
): ChatTimelineEntry[] {
  const entries: ChatTimelineEntry[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    entries.push({
      kind: 'message',
      message,
      createdAt: message.created_at,
      timestampMs: parseTimelineMs(message.created_at),
      order: i,
    });
  }
  const offset = messages.length;
  for (let i = 0; i < localTurns.length; i += 1) {
    const turn = localTurns[i];
    entries.push({
      kind: 'local_turn',
      turn,
      createdAt: turn.createdAt,
      timestampMs: parseTimelineMs(turn.createdAt),
      order: offset + i,
    });
  }
  if (localTurns.length === 0 || messages.length === 0) {
    return entries;
  }
  entries.sort((a, b) =>
    a.timestampMs !== b.timestampMs
      ? a.timestampMs - b.timestampMs
      : a.order - b.order,
  );
  return entries;
}

export interface LocalRunContextExtras {
  readonly attachments?: readonly ChatAttachment[];
  readonly citedResources?: readonly MentionResourceItem[];
  readonly activeSkill?: SkillSummary | null;
  readonly replyTo?: QuoteTarget | null;
  readonly onClearContext?: () => void;
}

export interface LocalRunPromptPayload {
  readonly displayPrompt: string;
  readonly runPrompt: string;
}

function resourceKindLabel(kind: MentionResourceItem['kind']): string {
  switch (kind) {
    case 'page':
      return '页面';
    case 'table':
      return '数据表';
    case 'file':
      return '文件';
  }
}

/**
 * Builds the display prompt and enriched local-harness prompt that preserves
 * composer attachments, `@` resource citations, active skill, and quote context.
 */
export function buildLocalRunPromptPayload(
  rawDraft: string,
  extras?: LocalRunContextExtras,
): LocalRunPromptPayload | null {
  const trimmed = rawDraft.trim();
  const attachments = extras?.attachments ?? [];
  const citedResources = extras?.citedResources ?? [];
  const activeSkill = extras?.activeSkill ?? null;
  const replyTo = extras?.replyTo ?? null;

  if (!trimmed && attachments.length === 0 && citedResources.length === 0) {
    return null;
  }

  const displayPrompt = trimmed || '请分析已附加的文件与引用上下文。';
  const sections: string[] = [];

  if (activeSkill) {
    sections.push(
      `[Active Skill: /${activeSkill.slug} - ${activeSkill.name}]\n${activeSkill.content_md}`,
    );
  }

  if (replyTo) {
    sections.push(`[引用回复 ${replyTo.author}]\n> ${replyTo.excerpt}`);
  }

  if (citedResources.length > 0) {
    const refLines = citedResources.map((res) => {
      const subtitle = res.subtitle?.trim() ? ` — ${res.subtitle.trim()}` : '';
      return `- [${resourceKindLabel(res.kind)}] ${res.title} (${res.uri})${subtitle}`;
    });
    sections.push(`[引用工作区资源]\n${refLines.join('\n')}`);
  }

  if (attachments.length > 0) {
    const attBlocks = attachments.map((att) => {
      const localPath = (att.file as File & { path?: string }).path;
      const pathPart =
        typeof localPath === 'string' && localPath.trim()
          ? ` · path: ${localPath.trim()}`
          : '';
      const meta = `[附件: ${att.name} · ${formatFileSize(att.sizeBytes)}${pathPart}]`;
      if (att.textSnippet) {
        return `${meta}\n\`\`\`\n${att.textSnippet}\n\`\`\``;
      }
      return meta;
    });
    sections.push(attBlocks.join('\n\n'));
  }

  sections.push(displayPrompt);
  return {
    displayPrompt,
    runPrompt: sections.join('\n\n'),
  };
}

export const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'chat',
  'approvals',
  'bots',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'workflows',
  'extensions',
  'settings',
]);

export const DEFAULT_TITLES = new Set([
  '',
  '新对话',
  '未命名对话',
  'New Conversation',
]);

export function deriveAutoTitle(rawText: string): string {
  const cleaned = rawText
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 26 ? `${cleaned.slice(0, 26)}…` : cleaned;
}

/**
 * Pure state transition for applying a local harness run event to `localTurns`
 * without triggering side effects or nested `setState` calls inside updaters.
 */
export function applyLocalRunEventToTurns(
  prev: readonly LocalRunTurn[],
  runId: string,
  ev: RawLocalRunEvent,
): LocalRunTurn[] {
  let matched = false;
  const next = prev.map((turn) => {
    if (turn.runId !== runId) return turn;
    matched = true;
    return applyLocalRunEventToTurn(turn, ev);
  });
  return matched ? next : (prev as LocalRunTurn[]);
}

export function appendDedupServerCompaction(
  existing: readonly CompactionDividerEntry[],
  convId: ConversationId,
  rec: CompactionRecord,
): readonly CompactionDividerEntry[] {
  const entry: CompactionDividerEntry = {
    id: `server-compact-${convId}-${rec.anchor_message_id ?? rec.created_at}-${Date.now()}`,
    afterMessageId: rec.anchor_message_id ?? null,
    createdAt: rec.created_at,
    compactedCount: rec.compacted_count,
    summary: rec.summary,
    source: 'server',
  };
  const duplicate = existing.some(
    (item) =>
      item.source === 'server' &&
      ((entry.afterMessageId && item.afterMessageId === entry.afterMessageId) ||
        (item.createdAt === entry.createdAt && item.summary === entry.summary)),
  );
  return duplicate ? existing : [...existing, entry];
}

export function buildServerCompactionEntries(
  convId: ConversationId,
  records: readonly CompactionRecord[],
): CompactionDividerEntry[] {
  return records.map((rec, idx) => ({
    id: `server-compact-${convId}-${rec.created_at}-${idx}`,
    afterMessageId: rec.anchor_message_id ?? null,
    createdAt: rec.created_at,
    compactedCount: rec.compacted_count,
    summary: rec.summary,
    source: 'server',
  }));
}

export function buildLocalCompactionEntry(
  messages: readonly MessageView[],
): CompactionDividerEntry {
  const lastMsg = messages[messages.length - 1] ?? null;
  const userCount = messages.filter((m) => m.role === 'user').length;
  const assistantCount = messages.filter((m) => m.role === 'assistant').length;
  const recentTopics = messages
    .filter((m) => m.role === 'user' && m.content.trim().length > 0)
    .slice(-3)
    .map((m) => `• ${m.content.replace(/\s+/g, ' ').slice(0, 72)}`)
    .join('\n');
  const summary =
    messages.length === 0
      ? '当前会话暂无历史消息，已创建空白压缩锚点。'
      : `已压缩此前 ${messages.length} 条对话记录（用户 ${userCount} 条 / 助手 ${assistantCount} 条）。\n近期关键议题：\n${recentTopics || '• 对话上下文已归档'}`;

  return {
    id: `local-compact-${Date.now()}`,
    afterMessageId: lastMsg?.id ?? null,
    createdAt: new Date().toISOString(),
    compactedCount: messages.length,
    summary,
    source: 'local',
  };
}
