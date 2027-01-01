export interface ApprovalCopyInput {
  readonly title?: string | null;
  readonly summary?: string | null;
  readonly actionKind?: string | null;
}

export interface FormattedApprovalCopy {
  readonly title: string;
  readonly toolName: string | null;
  readonly summary: string | null;
}

export const APPROVAL_PAYLOAD_MAX_BYTES = 64 * 1024;
export const REDACTION_MASK = '••••';
export const DOUBLE_ESC_WINDOW_MS = 500;

const TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  calendar_create_event: '创建日程',
  calendar_update_event: '更新日程',
  calendar_delete_event: '删除日程',
  table_create_record: '写入数据表记录',
  table_update_record: '更新数据表记录',
  table_delete_record: '删除数据表记录',
  projects_create_task: '创建项目任务',
  projects_update_task: '更新项目任务',
  projects_delete_task: '删除项目任务',
  memory_ingest: '写入空间记忆',
  memory_forget: '遗忘空间记忆',
  node_run_task: '委托本机节点执行任务',
  gitkb_sync_push: '推送知识库变更',
  kb_create_document: '创建知识库文档',
  kb_update_document: '更新知识库文档',
  kb_delete_document: '删除知识库文档',
  workflow_run: '运行工作流',
  bot_create_trigger: '创建值班触发器',
};

const IN_SPACE_UUID_RE =
  /\s*\bin\s+space\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EXECUTE_TOOL_TITLE_RE = /^execute\s+tool\s*:\s*([a-z0-9_.:-]+)(.*)$/i;
const AGENT_REQUESTED_TOOL_RE =
  /^agent\s+requested\s+(?:write\s+)?tool\s+['"`]?([a-z0-9_.:-]+)['"`]?\s*(.*)$/i;

const SENSITIVE_KEY_RE =
  /(?:^|[_.\-\s])(token|secret|password|passwd|pwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)(?:$|[_.\-\s])/i;

const INLINE_SENSITIVE_KV_RE =
  /((?:["']?[a-z0-9_.-]*(?:token|secret|password|passwd|pwd|api[_-]?key|authorization|cookie|access[_-]?key|private[_-]?key)[a-z0-9_.-]*["']?)\s*[:=]\s*)(?:(["'])(?:\\.|(?!\2)[^\\\r\n])*\2|(?:Bearer\s+)?[^\s,;'"}\]]+)/gi;

export function stripMarkdownPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeToolKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export function getToolActionLabel(toolName: string): string {
  const key = normalizeToolKey(toolName);
  if (TOOL_ACTION_LABELS[key]) return TOOL_ACTION_LABELS[key];
  const underscored = key.replace(/^core\./, '').replace(/\./g, '_');
  if (TOOL_ACTION_LABELS[underscored]) return TOOL_ACTION_LABELS[underscored];
  return '执行工具';
}

export function stripSpaceUuidSuffix(raw: string): string {
  return raw
    .replace(IN_SPACE_UUID_RE, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/[.,;:\s]+$/, '')
    .trim();
}

export function formatApprovalCopy(
  input: ApprovalCopyInput,
): FormattedApprovalCopy {
  const rawTitle = stripSpaceUuidSuffix(input.title ?? '');
  const rawSummary = stripSpaceUuidSuffix(input.summary ?? '');

  let toolName: string | null = null;
  let title = rawTitle;

  const execMatch = rawTitle.match(EXECUTE_TOOL_TITLE_RE);
  if (execMatch) {
    toolName = execMatch[1].trim();
    const tail = execMatch[2]?.trim();
    const actionLabel = getToolActionLabel(toolName);
    title = tail ? `${actionLabel} ${tail}` : actionLabel;
  } else if (rawTitle && TOOL_ACTION_LABELS[normalizeToolKey(rawTitle)]) {
    toolName = rawTitle.trim();
    title = getToolActionLabel(toolName);
  }

  let summary: string | null = rawSummary || null;
  if (rawSummary) {
    const reqMatch = rawSummary.match(AGENT_REQUESTED_TOOL_RE);
    if (reqMatch) {
      const matchedTool = reqMatch[1].trim();
      if (!toolName) {
        toolName = matchedTool;
        if (!title) {
          title = getToolActionLabel(matchedTool);
        }
      }
      const actionLabel = getToolActionLabel(matchedTool);
      let extraDetail = stripSpaceUuidSuffix(reqMatch[2] ?? '');
      if (extraDetail.startsWith('(') && extraDetail.endsWith(')')) {
        extraDetail = stripSpaceUuidSuffix(extraDetail.slice(1, -1));
      }
      const isGenericEnglishDesc =
        !extraDetail || /^[a-z0-9\s,.:;/_()'-]+$/i.test(extraDetail);
      summary = isGenericEnglishDesc
        ? `助手请求执行「${actionLabel}」操作，确认后将继续执行。`
        : `助手请求执行「${actionLabel}」：${extraDetail}`;
    }
  }

  if (!toolName && input.actionKind) {
    const candidate = input.actionKind.trim();
    if (
      candidate &&
      /^[a-z0-9_.:-]+$/i.test(candidate) &&
      candidate.includes('_')
    ) {
      toolName = candidate;
    }
  }

  if (!title) {
    title = toolName ? getToolActionLabel(toolName) : '操作审批';
  }

  return {
    title,
    toolName,
    summary,
  };
}

/* ==========================================================================
   Approval Redaction (••••) & 64 KiB Truncation
   ========================================================================== */

export function isSensitiveApprovalKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key.trim());
}

export function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > 10 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSensitiveApprovalKey(k)
        ? REDACTION_MASK
        : redactSensitiveValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function redactSensitiveText(text: string): string {
  if (!text) return '';
  return text.replace(
    INLINE_SENSITIVE_KV_RE,
    (_full, prefix: string, quote?: string) =>
      quote ? `${prefix}${quote}${REDACTION_MASK}${quote}` : `${prefix}${REDACTION_MASK}`,
  );
}

function utf8ByteLength(str: string): number {
  return new TextEncoder().encode(str).byteLength;
}

export interface TruncatedPayloadResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly omittedBytes: number;
  readonly omittedLines: number;
  readonly totalBytes: number;
}

export function truncateApprovalPayload(
  raw: string,
  maxBytes = APPROVAL_PAYLOAD_MAX_BYTES,
): TruncatedPayloadResult {
  const totalBytes = utf8ByteLength(raw);
  if (totalBytes <= maxBytes) {
    return {
      text: raw,
      truncated: false,
      omittedBytes: 0,
      omittedLines: 0,
      totalBytes,
    };
  }

  // Binary search UTF-16 code unit cut point so UTF-8 byte length <= maxBytes.
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8ByteLength(raw.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  // Avoid splitting surrogate pairs.
  if (lo > 0 && raw.charCodeAt(lo - 1) >= 0xd800 && raw.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }

  const kept = raw.slice(0, lo);
  const dropped = raw.slice(lo);
  const omittedBytes = Math.max(0, totalBytes - utf8ByteLength(kept));
  const omittedLines = dropped ? dropped.split(/\r?\n/).length : 0;
  const notice = `\n… 已省略 ${omittedBytes.toLocaleString('en-US')} 字节（约 ${omittedLines} 行，上限 64 KiB）`;

  return {
    text: `${kept}${notice}`,
    truncated: true,
    omittedBytes,
    omittedLines,
    totalBytes,
  };
}

export function formatApprovalPayloadPreview(
  payload: unknown,
  maxBytes = APPROVAL_PAYLOAD_MAX_BYTES,
): TruncatedPayloadResult | null {
  if (payload === null || payload === undefined) return null;
  let rendered = '';
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      rendered = JSON.stringify(redactSensitiveValue(parsed), null, 2);
    } catch {
      rendered = redactSensitiveText(trimmed);
    }
  } else {
    try {
      rendered = JSON.stringify(redactSensitiveValue(payload), null, 2);
    } catch {
      rendered = redactSensitiveText(String(payload));
    }
  }
  if (!rendered.trim()) return null;
  return truncateApprovalPayload(rendered, maxBytes);
}

/* ==========================================================================
   Settled Approval Timeline Folding & Status Copy
   ========================================================================== */

export type SettledApprovalOutcome =
  | 'allow_once'
  | 'allow_always'
  | 'denied'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface SettledApprovalItem {
  readonly id: string;
  readonly title: string;
  readonly toolName?: string | null;
  readonly outcome: SettledApprovalOutcome;
  readonly payloadText?: string | null;
}

export type CollapsedApprovalTimelineEntry<T extends SettledApprovalItem = SettledApprovalItem> =
  | { readonly kind: 'single'; readonly item: T }
  | {
      readonly kind: 'group';
      readonly id: string;
      readonly items: readonly T[];
      readonly headline: string;
      readonly summaryOutcome: SettledApprovalOutcome;
      readonly summaryStatusLabel: string | null;
    };

const OUTCOME_SEVERITY: Readonly<Record<SettledApprovalOutcome, number>> = {
  failed: 5,
  denied: 4,
  allow_always: 3,
  cancelled: 2,
  expired: 1,
  allow_once: 0,
};

/**
 * `allow_once` success omits normal status wording in settled timeline rows;
 * only abnormal or special scopes emit a status label.
 */
export function formatSettledOutcomeLabel(outcome: SettledApprovalOutcome): string | null {
  switch (outcome) {
    case 'allow_once':
      return null;
    case 'allow_always':
      return '始终允许';
    case 'denied':
      return '已拒绝';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '已取消';
    case 'expired':
      return '已过期';
  }
}

export function mapApprovalStatusToOutcome(
  status: string,
  scope?: string | null,
): SettledApprovalOutcome {
  const s = status.toLowerCase();
  if (s === 'failed' || s === 'error') return 'failed';
  if (s === 'rejected' || s === 'denied' || s === 'deny') return 'denied';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'expired') return 'expired';
  if (
    scope === 'allow_always' ||
    scope === 'allow_workspace' ||
    s === 'allow_always' ||
    s === 'allow_workspace'
  ) {
    return 'allow_always';
  }
  return 'allow_once';
}

export function collapseAdjacentSettledApprovals<T extends SettledApprovalItem>(
  items: readonly T[],
): CollapsedApprovalTimelineEntry<T>[] {
  if (items.length === 0) return [];
  if (items.length === 1) {
    return [{ kind: 'single', item: items[0] }];
  }

  let worstOutcome: SettledApprovalOutcome = 'allow_once';
  for (const item of items) {
    if (OUTCOME_SEVERITY[item.outcome] > OUTCOME_SEVERITY[worstOutcome]) {
      worstOutcome = item.outcome;
    }
  }

  return [
    {
      kind: 'group',
      id: `settled-group-${items[0].id}-${items.length}`,
      items,
      headline: `已执行 ${items.length} 项审批操作`,
      summaryOutcome: worstOutcome,
      summaryStatusLabel: formatSettledOutcomeLabel(worstOutcome),
    },
  ];
}

/* ==========================================================================
   Composer Input Guards: Double-Esc (500ms) + Overlay Scope + Smart Paste + Drafts
   ========================================================================== */

export type DoubleEscAction = 'ignored' | 'armed' | 'stop';

export interface DoubleEscPressInput {
  readonly nowMs: number;
  readonly isStreaming: boolean;
  readonly hasBlockingOverlay: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
}

export interface DoubleEscController {
  handleEscape(input: DoubleEscPressInput): DoubleEscAction;
  reset(): void;
  isArmed(nowMs?: number): boolean;
}

export function createDoubleEscController(
  windowMs = DOUBLE_ESC_WINDOW_MS,
): DoubleEscController {
  let armedAtMs: number | null = null;

  return {
    handleEscape(input: DoubleEscPressInput): DoubleEscAction {
      if (input.repeat || input.isComposing || input.defaultPrevented) {
        return 'ignored';
      }
      if (input.hasBlockingOverlay || !input.isStreaming) {
        armedAtMs = null;
        return 'ignored';
      }
      if (armedAtMs !== null && input.nowMs - armedAtMs <= windowMs) {
        armedAtMs = null;
        return 'stop';
      }
      armedAtMs = input.nowMs;
      return 'armed';
    },
    reset() {
      armedAtMs = null;
    },
    isArmed(nowMs = Date.now()) {
      return armedAtMs !== null && nowMs - armedAtMs <= windowMs;
    },
  };
}

export type PasteRoute = 'image' | 'text';

/**
 * Only route clipboard paste to image attachment when an image is present
 * and there is NO plain text (prevents Excel/web table copies pasting as PNG).
 */
export function classifyClipboardPaste(input: {
  readonly hasImage: boolean;
  readonly hasPlainText: boolean;
}): PasteRoute {
  return input.hasImage && !input.hasPlainText ? 'image' : 'text';
}

export class ComposerDraftStore {
  private readonly drafts = new Map<string, string>();

  get(key: string): string {
    return this.drafts.get(key) ?? '';
  }

  set(key: string, value: string): void {
    if (!key) return;
    if (!value) {
      this.drafts.delete(key);
    } else {
      this.drafts.set(key, value);
    }
  }

  clear(key: string): void {
    this.drafts.delete(key);
  }
}

export const sharedComposerDraftStore = new ComposerDraftStore();
