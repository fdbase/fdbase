import type {
  DocumentCitation,
  DocumentSummary,
  MessageId,
  MessageView,
  SkillSummary,
  TableSummary,
  ToolDescriptor,
  ToolRiskLevel,
} from '../api/types';
import type { LiveToolTraceStep, SlashCommandOption } from './useChatCanvas';
import type { ToolTraceStep } from '../views/chat/ThinkingRow';
import type { MentionResourceItem } from '../views/chat/types';
import { buildCanonicalWorkspaceRef } from '../views/chat/useChatAttachments';

export const MAX_MENTION_RESULTS = 10;
export const HISTORY_PAGE_SIZE = 100;

export function extractCitations(metadata: unknown): DocumentCitation[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const record = metadata as Record<string, unknown>;
  if (!Array.isArray(record.citations)) return [];
  const result: DocumentCitation[] = [];
  for (const item of record.citations) {
    if (typeof item !== 'object' || item === null) continue;
    const c = item as Record<string, unknown>;
    if (typeof c.document_id === 'string' && typeof c.title === 'string') {
      result.push({
        document_id: c.document_id,
        title: c.title,
        space_id: typeof c.space_id === 'string' ? c.space_id : '',
        excerpt: typeof c.excerpt === 'string' ? c.excerpt : '',
      });
    }
  }
  return result;
}

function normalizeTraceStatus(
  raw: Record<string, unknown>,
): ToolTraceStep['status'] {
  if (
    raw.status === 'running' ||
    raw.status === 'completed' ||
    raw.status === 'failed' ||
    raw.status === 'pending_approval'
  ) {
    return raw.status;
  }
  if (raw.status === 'ok') return 'completed';
  if (typeof raw.ok === 'boolean') {
    return raw.ok ? 'completed' : 'failed';
  }
  return 'completed';
}

export function extractPersistedToolSteps(metadata: unknown): ToolTraceStep[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const record = metadata as Record<string, unknown>;
  const rawList = Array.isArray(record.tool_trace)
    ? record.tool_trace
    : Array.isArray(record.tool_calls)
      ? record.tool_calls
      : [];
  const steps: ToolTraceStep[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (typeof item !== 'object' || item === null) continue;
    const t = item as Record<string, unknown>;
    if (typeof t.tool_name !== 'string' || !t.tool_name.trim()) continue;
    steps.push({
      id: typeof t.id === 'string' ? t.id : `${t.tool_name}-${i}`,
      tool_name: t.tool_name,
      status: normalizeTraceStatus(t),
      arguments: t.arguments,
      summary: typeof t.summary === 'string' ? t.summary : undefined,
      duration_ms:
        typeof t.duration_ms === 'number' && Number.isFinite(t.duration_ms)
          ? t.duration_ms
          : undefined,
      output: t.output !== undefined ? t.output : t.result_json,
    });
  }
  return steps;
}

export function extractPersistedThinking(
  metadata: unknown,
): { readonly content: string; readonly elapsedMs?: number } | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const record = metadata as Record<string, unknown>;
  const raw =
    typeof record.thinking === 'string'
      ? record.thinking
      : typeof record.reasoning === 'string'
        ? record.reasoning
        : typeof record.reasoning_content === 'string'
          ? record.reasoning_content
          : '';
  if (!raw.trim()) return null;
  const elapsed =
    typeof record.thinking_elapsed_ms === 'number' &&
    Number.isFinite(record.thinking_elapsed_ms)
      ? record.thinking_elapsed_ms
      : typeof record.reasoning_elapsed_ms === 'number' &&
          Number.isFinite(record.reasoning_elapsed_ms)
        ? record.reasoning_elapsed_ms
        : undefined;
  return { content: raw, elapsedMs: elapsed };
}

export function extractUserMessageIdFromMetadata(
  metadata: unknown,
): MessageId | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const rec = metadata as Record<string, unknown>;
  if (typeof rec.user_message_id === 'string' && rec.user_message_id.trim()) {
    return rec.user_message_id.trim();
  }
  return null;
}

export function buildToolArgsTemplate(schema: unknown): string {
  if (typeof schema !== 'object' || schema === null) return '{}';
  const obj = schema as Record<string, unknown>;
  const props = obj.properties;
  if (typeof props !== 'object' || props === null) return '{}';
  const propEntries = Object.entries(props as Record<string, unknown>);
  if (propEntries.length === 0) return '{}';
  const required = Array.isArray(obj.required)
    ? obj.required.filter((k): k is string => typeof k === 'string')
    : [];
  const keysToInclude = required.length > 0 ? required : [propEntries[0][0]];
  const sample: Record<string, unknown> = {};
  for (const key of keysToInclude) {
    const propDef = (props as Record<string, unknown>)[key];
    const propType =
      typeof propDef === 'object' && propDef !== null
        ? (propDef as Record<string, unknown>).type
        : undefined;
    if (propType === 'number' || propType === 'integer') {
      sample[key] = 0;
    } else if (propType === 'boolean') {
      sample[key] = false;
    } else if (propType === 'array') {
      sample[key] = [];
    } else if (propType === 'object') {
      sample[key] = {};
    } else {
      sample[key] = '';
    }
  }
  return JSON.stringify(sample);
}

export function detectSlashFilter(text: string): string | null {
  if (!text.startsWith('/') || text.includes('\n')) return null;
  if (text.startsWith('/approve ')) return null;
  if (/^\/tool\s+\S+\s+[{[]/.test(text)) return null;
  return text.slice(1).trim().toLowerCase();
}

export interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

export function detectMentionTrigger(
  text: string,
  caret: number,
): MentionTrigger | null {
  const before = text.slice(0, caret);
  const match = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = caret - query.length - 1;
  if (atIndex < 0) return null;
  return { start: atIndex, end: caret, query };
}

export function settleRunningToolSteps(
  steps: readonly LiveToolTraceStep[] | undefined,
  finalStatus: 'completed' | 'failed',
  fallbackSummary?: string,
  nowMs = Date.now(),
): LiveToolTraceStep[] | undefined {
  if (!steps || steps.length === 0) return steps as LiveToolTraceStep[] | undefined;
  let changed = false;
  const next = steps.map((step) => {
    if (step.status !== 'running') return step;
    changed = true;
    return {
      ...step,
      status: finalStatus,
      summary: fallbackSummary ?? step.summary,
      duration_ms:
        typeof step.startedAt === 'number'
          ? Math.max(0, nowMs - step.startedAt)
          : step.duration_ms,
    };
  });
  return changed ? next : (steps as LiveToolTraceStep[]);
}

export type BuiltinSlashRisk = ToolRiskLevel;

export function buildSlashCommandOptions(
  spaceSkills: readonly SkillSummary[],
  availableTools: readonly ToolDescriptor[],
): SlashCommandOption[] {
  const items: SlashCommandOption[] = [
    {
      id: 'builtin-summarize',
      display: '/summarize',
      insertText: '请帮我总结当前对话的核心结论、关键决策与后续待办事项。',
      description: '提炼当前对话摘要、决策与行动清单',
      badge: '命令',
      riskLevel: 'read_only',
      isBuiltin: true,
    },
    {
      id: 'builtin-compact',
      display: '/compact',
      insertText: '',
      description: '压缩长对话上下文，生成可展开回看的摘要分割线',
      badge: '上下文',
      riskLevel: 'read_only',
      isBuiltin: true,
      localAction: 'compact',
    },
    {
      id: 'builtin-new',
      display: '/new',
      insertText: '',
      description: '在当前空间新建一段空白对话',
      badge: '会话',
      riskLevel: 'read_only',
      isBuiltin: true,
      localAction: 'new',
    },
    {
      id: 'builtin-clear',
      display: '/clear',
      insertText: '',
      description: '清空当前视图消息与草稿上下文',
      badge: '会话',
      riskLevel: 'read_only',
      isBuiltin: true,
      localAction: 'clear',
    },
    {
      id: 'builtin-search',
      display: '/search',
      insertText: '',
      description: '打开会话侧边栏并按关键词全文检索历史对话',
      badge: '检索',
      riskLevel: 'read_only',
      isBuiltin: true,
      localAction: 'search',
    },
  ];
  for (const skill of spaceSkills) {
    items.push({
      id: `skill-${skill.id}`,
      display: `/${skill.slug} · ${skill.name}`,
      insertText: '',
      description: skill.description || '空间技能胶囊',
      badge: '技能',
      riskLevel: 'read_only',
      skill,
    });
  }
  items.push({
    id: 'builtin-approve',
    display: '/approve <说明>',
    insertText: '/approve ',
    description: '触发人工审批流，在对话中生成待确认审批卡片',
    badge: '需审批',
    riskLevel: 'write_requires_approval',
    isBuiltin: true,
  });
  for (const tool of availableTools) {
    const argsTemplate = buildToolArgsTemplate(tool.parameters_schema);
    items.push({
      id: `tool-${tool.name}`,
      display: `/tool ${tool.name}`,
      insertText: `/tool ${tool.name} ${argsTemplate}`,
      description: tool.description,
      badge: tool.risk_level === 'read_only' ? '只读' : '需审批',
      riskLevel: tool.risk_level,
    });
  }
  return items;
}

const FILE_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|csv|png|jpe?g|webp|zip|tsx?|jsx?|go|py|json|ya?ml)$/i;

export function buildSpaceMentionResources(
  spaceDocs: readonly DocumentSummary[],
  spaceTables: readonly TableSummary[],
): MentionResourceItem[] {
  const items: MentionResourceItem[] = [];
  for (const doc of spaceDocs) {
    const isFile = doc.kind === 'file' || FILE_EXT_RE.test(doc.title.trim());
    const refKind = isFile ? 'file' : 'page';
    items.push({
      id: doc.id,
      kind: refKind,
      title: doc.title,
      subtitle: doc.excerpt || (isFile ? '空间文件' : '知识库页面'),
      spaceId: doc.space_id,
      uri: buildCanonicalWorkspaceRef(doc.space_id, doc.id, refKind),
      doc,
    });
  }
  for (const table of spaceTables) {
    items.push({
      id: table.id,
      kind: 'table',
      title: table.name,
      subtitle: table.description || '多维数据表',
      spaceId: table.space_id,
      uri: buildCanonicalWorkspaceRef(table.space_id, table.id, 'table'),
      table,
    });
  }
  return items;
}

export function computeMentionInsertion(
  draft: string,
  caret: number,
): { readonly nextDraft: string; readonly trigger: MentionTrigger } {
  const existing = detectMentionTrigger(draft, caret);
  if (existing) {
    return { nextDraft: draft, trigger: existing };
  }
  const before = draft.slice(0, caret);
  const after = draft.slice(caret);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before);
  const inserted = needsLeadingSpace ? ' @' : '@';
  const atIndex = before.length + (needsLeadingSpace ? 1 : 0);
  const nextCaret = atIndex + 1;
  return {
    nextDraft: `${before}${inserted}${after}`,
    trigger: { start: atIndex, end: nextCaret, query: '' },
  };
}

export function findMatchingServerUserMessageId(
  recent: readonly MessageView[],
  assistantServerId: MessageId,
): MessageId | null {
  const assistantIdx = recent.findIndex((m) => m.id === assistantServerId);
  if (assistantIdx > 0 && recent[assistantIdx - 1]?.role === 'user') {
    return recent[assistantIdx - 1].id;
  }
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    if (recent[i].role === 'user') return recent[i].id;
  }
  return null;
}
