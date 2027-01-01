import type { CompactionRecord, ConversationId, MessageView } from '../../api/types';
import type { NavSection } from '../../shell/NavRail';
import {
  applyLocalRunEventToTurn,
  type LocalRunTurn,
  type RawLocalRunEvent,
} from '../chat-local-harness';
import type { CompactionDividerEntry } from './types';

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
