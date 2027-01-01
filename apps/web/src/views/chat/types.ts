import type {
  ApprovalSummary,
  DocumentId,
  DocumentSummary,
  MessageId,
  SpaceId,
  TableId,
  TableSummary,
} from '../../api/types';

/* ==========================================================================
   Starter Prompts
   ========================================================================== */

export interface StarterPrompt {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly prompt: string;
}

export const STARTER_PROMPTS: readonly StarterPrompt[] = [
  {
    id: 'meeting-notes',
    title: '整理会议纪要与待办',
    subtitle: '提炼决策结论、负责人与后续行动项',
    prompt: '请帮我整理本次会议纪要，提炼核心结论、待确认事项和带负责人的行动清单：',
  },
  {
    id: 'code-review',
    title: '审查本地代码变更并摘要',
    subtitle: '定位边界条件、类型安全与回归风险',
    prompt: '请审查最近的本地代码变更，按风险等级给出关键问题摘要与修复建议。',
  },
  {
    id: 'table-schema',
    title: '规划多维数据表结构',
    subtitle: '设计字段类型、状态流转与关联视图',
    prompt: '请为我设计一套清晰的多维数据表结构，包含核心字段、状态枚举和推荐筛选视图：',
  },
  {
    id: 'retro-doc',
    title: '起草项目复盘文档',
    subtitle: '结合空间知识库输出结构化复盘与改进项',
    prompt: '请起草一份结构化的项目复盘文档，涵盖目标达成、关键亮点、问题根因与下一步改进项：',
  },
];

/* ==========================================================================
   Rich Context Attachments
   ========================================================================== */

export type ChatAttachmentKind = 'image' | 'pdf' | 'code' | 'office' | 'file';

export interface ChatAttachment {
  readonly id: string;
  readonly file: File;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mimeType: string;
  readonly kind: ChatAttachmentKind;
  readonly previewUrl?: string;
  readonly textSnippet?: string;
}

/* ==========================================================================
   Unified @ Resource Mention (Page / Table / File)
   ========================================================================== */

export type MentionResourceKind = 'page' | 'table' | 'file';

export interface MentionResourceItem {
  readonly id: string;
  readonly kind: MentionResourceKind;
  readonly title: string;
  readonly subtitle: string;
  readonly spaceId: SpaceId;
  readonly uri: string;
  readonly doc?: DocumentSummary;
  readonly table?: TableSummary;
}

/* ==========================================================================
   Context Compaction Divider
   ========================================================================== */

export interface CompactionDividerEntry {
  readonly id: string;
  readonly afterMessageId: MessageId | null;
  readonly createdAt: string;
  readonly compactedCount: number;
  readonly summary: string;
  readonly source: 'server' | 'local';
}

/* ==========================================================================
   Right Split-Pane Artifact & Diff Preview
   ========================================================================== */

export type DiffDecisionStatus = 'pending' | 'accepted' | 'rejected';

export type SplitPaneArtifact =
  | {
      readonly kind: 'document';
      readonly title: string;
      readonly uri?: string;
      readonly spaceId?: SpaceId;
      readonly documentId?: DocumentId;
      readonly fallbackContent?: string;
      readonly highlightExcerpt?: string;
    }
  | {
      readonly kind: 'table';
      readonly title: string;
      readonly uri?: string;
      readonly spaceId?: SpaceId;
      readonly tableId: TableId;
      readonly fallbackContent?: string;
    }
  | {
      readonly kind: 'code';
      readonly title: string;
      readonly language: string;
      readonly code: string;
      readonly uri?: string;
    }
  | {
      readonly kind: 'diff';
      readonly id: string;
      readonly path: string;
      readonly diff: string;
      readonly worktreeId?: string;
      readonly language?: string;
    };

/* ==========================================================================
   Parsed fdb:// Resource URI
   ========================================================================== */

export interface ParsedFdbUri {
  readonly raw: string;
  readonly spaceSegment: string;
  readonly kind: 'document' | 'table' | 'other';
  readonly resourceId: string;
}

export function parseFdbResourceUri(rawUri: string): ParsedFdbUri | null {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith('fdb://')) return null;
  const [pathPart] = trimmed.slice('fdb://'.length).split('#', 2);
  const segs = pathPart.split('/').filter(Boolean);
  if (segs.length < 3) return null;

  const spaceSegment = segs[0];
  const provider = segs[1].toLowerCase();
  const subKind = (segs.length >= 4 ? segs[2] : segs[1]).toLowerCase();
  const rawId = (segs.length >= 4 ? segs.slice(3) : segs.slice(2)).join('/');
  const resourceId = rawId.replace(/^\/+|\/+$/g, '');
  if (!resourceId) return null;

  if (
    provider === 'kb' ||
    provider === 'doc' ||
    provider === 'docs' ||
    provider === 'page' ||
    provider === 'pages' ||
    provider === 'file' ||
    provider === 'files' ||
    subKind === 'doc' ||
    subKind === 'page' ||
    subKind === 'document' ||
    subKind === 'file'
  ) {
    return { raw: trimmed, spaceSegment, kind: 'document', resourceId };
  }

  if (
    provider === 'table' ||
    provider === 'tables' ||
    subKind === 'table' ||
    subKind === 'record'
  ) {
    return {
      raw: trimmed,
      spaceSegment,
      kind: 'table',
      resourceId: resourceId.split('/')[0],
    };
  }

  return { raw: trimmed, spaceSegment, kind: 'other', resourceId };
}

/* ==========================================================================
   Display Formatting Helpers
   ========================================================================== */

const TIME_DIVIDER_GAP_MS = 15 * 60 * 1000;

export function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

export function formatTimeDivider(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `今天 ${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}月${dd}日 ${hh}:${mm}`;
}

export function shouldShowTimeDivider(
  prevIso: string | undefined,
  currIso: string,
): boolean {
  if (!prevIso) return true;
  const prevMs = Date.parse(prevIso);
  const currMs = Date.parse(currIso);
  if (Number.isNaN(prevMs) || Number.isNaN(currMs)) return false;
  return currMs - prevMs >= TIME_DIVIDER_GAP_MS;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function riskLabel(level: ApprovalSummary['risk_level']): string {
  switch (level) {
    case 'critical':
      return '极高风险';
    case 'high':
      return '高风险';
    case 'medium':
      return '中风险';
    case 'low':
      return '低风险';
  }
}

export function approvalStatusLabel(status: ApprovalSummary['status']): string {
  switch (status) {
    case 'pending':
      return '待审批';
    case 'approved':
      return '已批准';
    case 'rejected':
      return '已拒绝';
    case 'expired':
      return '已过期';
  }
}

export function extractCompactionFromMetadata(
  metadata: unknown,
  fallbackId: string,
  createdAt: string,
): CompactionDividerEntry | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const rec = metadata as Record<string, unknown>;
  const raw =
    typeof rec.compaction === 'object' && rec.compaction !== null
      ? (rec.compaction as Record<string, unknown>)
      : rec.kind === 'compaction'
        ? rec
        : null;
  if (!raw) return null;
  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : typeof rec.summary === 'string' && rec.summary.trim()
        ? rec.summary.trim()
        : '';
  if (!summary) return null;
  const count =
    typeof raw.compacted_count === 'number' && Number.isFinite(raw.compacted_count)
      ? raw.compacted_count
      : typeof raw.message_count === 'number' && Number.isFinite(raw.message_count)
        ? raw.message_count
        : 0;
  return {
    id: `srv-compact-${fallbackId}`,
    afterMessageId: fallbackId,
    createdAt,
    compactedCount: count,
    summary,
    source: 'server',
  };
}
