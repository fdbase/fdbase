import type { BotPluginTarget, BotSummary, BotThreadSummary } from '../api/bots';
import type { ToolTraceStep } from '../views/chat/ThinkingRow';
import {
  parseDiffPatchBlocks, parseHarnessStatusBlocks,
  type DiffPatchBlock, type HarnessStatusBlock,
} from '../views/bots/botRichBlocksParser.ts';

export {
  countDiffPatchStats, formatHarnessRoutingLabel, parseDiffPatchBlockContent,
  parseDiffPatchBlocks, parseHarnessStatusBlocks,
  type DiffPatchBlock, type DiffPatchFileItem, type HarnessStatusBlock,
} from '../views/bots/botRichBlocksParser.ts';

export interface BotRolePreset {
  readonly id: string;
  readonly label: string;
  readonly defaultName: string;
  readonly description: string;
  readonly systemPrompt: string;
}

export const BOT_ROLE_PRESETS: readonly BotRolePreset[] = [
  {
    id: 'dev-partner',
    label: '研发搭子',
    defaultName: '研发搭子',
    description: '协助排查代码问题、评审变更并梳理技术方案',
    systemPrompt: '你是一位务实的研发搭子，擅长代码评审、问题定位与架构拆解，回答简洁直接。',
  },
  {
    id: 'kb-researcher',
    label: '知识研究员',
    defaultName: '知识研究员',
    description: '检索空间文档、提炼会议纪要并整理结构化结论',
    systemPrompt: '你是一位严谨的知识研究员，善于基于空间知识库引用依据并输出清晰结论。',
  },
  {
    id: 'data-assistant',
    label: '数据台账助理',
    defaultName: '数据台账助理',
    description: '核对业务数据表、追踪项目进度并输出统计摘要',
    systemPrompt: '你是一位细致的数据台账助理，擅长查询结构化台账、发现异常并给出可执行建议。',
  },
] as const;

export const PLUGIN_COPY: Record<
  BotPluginTarget,
  { readonly label: string; readonly summary: string }
> = {
  'core.workspace': {
    label: '知识工作区',
    summary: '阅读、检索并引用空间目录树、Markdown 文档与基础文件',
  },
  'core.tables': { label: '多维表格', summary: '查询与更新结构化业务数据' },
  'core.meetings': {
    label: '会议录音与纪要',
    summary: '检索会议转写、摘要与行动项',
  },
  'core.workflows': {
    label: '工作流引擎',
    summary: '触发与监控自动化审批工作流',
  },
  'core.calendar': { label: '日程日历', summary: '查询与排期空间日程安排' },
  mcp: { label: '外部工具连接', summary: '调用已授权的外部服务工具' },
  skill: { label: '空间技能', summary: '按空间技能指令执行专项任务' },
  sidecar: { label: '扩展服务', summary: '访问工作区已启用的扩展能力' },
  wasm: { label: '沙箱工具', summary: '在隔离沙箱中运行轻量计算工具' },
};

export interface BotTriggerPreset {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly kind: 'cron' | 'event' | 'manual';
  readonly cronExpr: string;
  readonly eventType:
    | 'file.ingested'
    | 'table.row_created'
    | 'webhook.received'
    | 'page.updated'
    | null;
  readonly promptTemplate: string;
}

export const BOT_TRIGGER_PRESETS: readonly BotTriggerPreset[] = [
  {
    id: 'daily-brief',
    label: '每日早报 0 9 * * *',
    name: '每日早报',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    eventType: null,
    promptTemplate: '汇总过去 24 小时空间内新增文档、关键进展与待跟进事项，输出简洁早报。',
  },
  {
    id: 'hourly-patrol',
    label: '每小时巡检 0 * * * *',
    name: '每小时巡检',
    kind: 'cron',
    cronExpr: '0 * * * *',
    eventType: null,
    promptTemplate: '巡检当前空间的任务进度与数据表异常，仅在发现风险或阻塞时给出提醒。',
  },
  {
    id: 'file-ingested',
    label: '新文件入库自动整理',
    name: '新文件入库自动整理',
    kind: 'event',
    cronExpr: '',
    eventType: 'file.ingested',
    promptTemplate: '提炼新入库文件的核心要点与待办行动项，并归档为结构化摘要。',
  },
  {
    id: 'webhook-intake',
    label: 'Webhook 入库处理',
    name: 'Webhook 入库处理',
    kind: 'event',
    cronExpr: '',
    eventType: 'webhook.received',
    promptTemplate: '解析收到的外部 Webhook 载荷，判断优先级并生成后续处理建议。',
  },
] as const;

export const BOT_TRIGGER_EVENT_LABELS: Record<
  'file.ingested' | 'table.row_created' | 'webhook.received' | 'page.updated',
  string
> = {
  'file.ingested': '新文件入库',
  'table.row_created': '数据表新增行',
  'webhook.received': 'Webhook 到达',
  'page.updated': '文档页面更新',
};

const CRON_FIELD_RE = /^(\*|(\d+(-\d+)?)(,\d+(-\d+)?)*)(\/\d+)?$/;

export function validateCronExpr(expr: string): { readonly valid: boolean; readonly reason?: string } {
  const trimmed = expr.trim();
  if (!trimmed) return { valid: false, reason: '请输入 5 段 Cron 表达式（分 时 日 月 周）' };
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return { valid: false, reason: 'Cron 表达式需为 5 段，例如 0 9 * * *' };
  for (const part of parts) {
    if (!CRON_FIELD_RE.test(part)) return { valid: false, reason: `无效的 Cron 字段「${part}」` };
  }
  return { valid: true };
}

export interface SopGraphPreview {
  readonly stepCount: number;
  readonly stepTitles: readonly string[];
}

export function extractSopGraphPreview(
  sopGraph: Record<string, unknown> | null | undefined,
): SopGraphPreview | null {
  if (!sopGraph || typeof sopGraph !== 'object' || Array.isArray(sopGraph)) {
    return null;
  }
  const rawNodes = sopGraph.nodes;
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) return null;
  const steps: Array<{ step: number; title: string }> = [];
  for (let i = 0; i < rawNodes.length; i += 1) {
    const node = rawNodes[i];
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const rec = node as Record<string, unknown>;
    if (rec.kind === 'trigger') continue;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const step = typeof rec.step === 'number' && Number.isFinite(rec.step) ? rec.step : i + 1;
    steps.push({ step, title: title || `步骤 ${step}` });
  }
  if (steps.length === 0) return null;
  steps.sort((a, b) => a.step - b.step);
  return {
    stepCount: steps.length,
    stepTitles: steps.map((s) => s.title),
  };
}

export function parseSopGraphJsonInput(
  raw: string,
): { readonly ok: true; readonly value: Record<string, unknown> | null } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'SOP 编排 JSON 必须为 JSON 对象（包含 nodes 数组）' };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: 'SOP 编排 JSON 格式无效，请检查括号与引号' };
  }
}

export function formatTriggerDateTime(iso?: string | null): string {
  if (!iso) return '未记录';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未记录';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

export interface KeyboardEventLike {
  readonly nativeEvent?: { readonly isComposing?: boolean };
  readonly keyCode?: number;
}

export function isImeComposing(event: KeyboardEventLike): boolean {
  return Boolean(event.nativeEvent?.isComposing) || event.keyCode === 229;
}

export function deriveBotHandle(name: string, customHandle?: string): string {
  const raw = (customHandle?.trim() || name.trim())
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return raw || `bot-${Date.now().toString(36).slice(-4)}`;
}

export function extractMentions(content: string): string[] {
  const matches = content.match(/@([a-zA-Z0-9_-]+)/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.slice(1))));
}

export interface MentionRange {
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

export interface MentionCandidate {
  readonly handle: string;
  readonly label: string;
  readonly subtitle: string;
  readonly isAll: boolean;
  readonly seed: string;
}

export function getActiveMentionQuery(text: string, cursorPos: number): MentionRange | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const match = before.match(/(?:^|\s)@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;
  const atIndex = before.lastIndexOf('@');
  return atIndex < 0 ? null : { start: atIndex, end: safeCursor, query: match[1] ?? '' };
}

export function buildMentionCandidates(
  bots: readonly BotSummary[],
  query: string,
  options?: { readonly includeAll?: boolean },
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  const candidates: MentionCandidate[] = [];
  if ((options?.includeAll ?? true) && (!q || 'all'.includes(q) || '全体'.includes(q))) {
    candidates.push({ handle: 'all', label: '全体同事', subtitle: '通知房间内所有已启用同事', isAll: true, seed: 'all-room' });
  }
  for (const bot of bots) {
    if (!bot.enabled) continue;
    if (!q || bot.handle.toLowerCase().includes(q) || bot.display_name.toLowerCase().includes(q)) {
      candidates.push({
        handle: bot.handle,
        label: bot.display_name,
        subtitle: bot.description?.trim() || `@${bot.handle}`,
        isAll: false,
        seed: bot.handle || bot.id,
      });
    }
  }
  return candidates;
}

export function applyMentionCandidate(
  text: string,
  range: MentionRange,
  handle: string,
): { readonly nextText: string; readonly nextCursor: number } {
  const inserted = `@${handle} `;
  return {
    nextText: text.slice(0, range.start) + inserted + text.slice(range.end),
    nextCursor: range.start + inserted.length,
  };
}

export function findDirectThreadForBot(threads: readonly BotThreadSummary[], botId: string): BotThreadSummary | null {
  return threads.find((t) => t.participant_bot_ids.length === 1 && t.participant_bot_ids[0] === botId) ?? null;
}

export function formatMessageTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface QuotedBotMessage {
  readonly id: string;
  readonly senderName: string;
  readonly excerpt: string;
}

export function buildQuoteExcerpt(raw: string, maxLength = 120): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength).trimEnd()}…`;
}

export function formatQuotedReply(
  quoted: QuotedBotMessage | null | undefined,
  body: string,
): string {
  const trimmed = body.trim();
  if (!quoted || !trimmed) return trimmed;
  const excerpt = buildQuoteExcerpt(quoted.excerpt, 140);
  if (!excerpt) return trimmed;
  const sender = quoted.senderName.trim() || '消息';
  return `> ${sender}：${excerpt}\n\n${trimmed}`;
}

export interface ParsedBotMessage {
  readonly cleanContent: string;
  readonly steps: ToolTraceStep[];
  readonly thinking?: string;
  readonly harnessStatuses: HarnessStatusBlock[];
  readonly diffPatches: DiffPatchBlock[];
}

const TRACE_FENCE_RE = /```(?:tool_trace|trace)\s*\n([\s\S]*?)```/i;
const THINK_BLOCK_RE = /<think>([\s\S]*?)<\/think>/i;

export function parseBotMessageTrace(raw: string): ParsedBotMessage {
  let working = raw;
  let thinking: string | undefined;

  const thinkMatch = working.match(THINK_BLOCK_RE);
  if (thinkMatch) {
    const extracted = thinkMatch[1]?.trim();
    if (extracted) thinking = extracted;
    working = working.replace(THINK_BLOCK_RE, '').trim();
  }

  let steps: ToolTraceStep[] = [];
  const match = working.match(TRACE_FENCE_RE);
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[1]?.trim() ?? '');
      const list = Array.isArray(parsed) ? parsed : [parsed];
      steps = list
        .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        .map((item, idx) => {
          const rawStatus = String(item.status ?? 'completed');
          const status: ToolTraceStep['status'] =
            rawStatus === 'running' || rawStatus === 'failed' || rawStatus === 'pending_approval' ? rawStatus : 'completed';
          return {
            id: typeof item.id === 'string' ? item.id : `trace-${idx}`,
            tool_name: String(item.tool_name ?? item.tool ?? '协作步骤'),
            status,
            summary: typeof item.summary === 'string' ? item.summary : undefined,
            duration_ms: typeof item.duration_ms === 'number' ? item.duration_ms : undefined,
            arguments: item.arguments,
            output: item.output,
            approval_id: typeof item.approval_id === 'string' && item.approval_id.trim() ? item.approval_id.trim() : undefined,
          };
        });
      working = working.replace(TRACE_FENCE_RE, '').trim();
    } catch {
      // Keep original block when trace JSON cannot be parsed.
    }
  }

  const afterStatus = parseHarnessStatusBlocks(working);
  const afterDiff = parseDiffPatchBlocks(afterStatus.cleanContent);

  return {
    cleanContent: afterDiff.cleanContent,
    steps,
    harnessStatuses: afterStatus.harnessStatuses,
    diffPatches: afterDiff.diffPatches,
    ...(thinking ? { thinking } : {}),
  };
}
