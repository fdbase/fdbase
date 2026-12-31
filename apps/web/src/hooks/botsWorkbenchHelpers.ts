import type { BotPluginTarget, BotSummary, BotThreadSummary } from '../api/bots';
import type { ToolTraceStep } from '../views/chat/ThinkingRow';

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
  'core.kb': { label: '知识库', summary: '阅读、检索并引用空间文档' },
  'core.tables': { label: '数据表', summary: '查询与更新结构化业务数据' },
  'core.projects': { label: '项目管理', summary: '跟进任务状态与里程碑' },
  'core.gitkb': { label: 'Git 知识库', summary: '同步并检视代码仓文档' },
  mcp: { label: '外部工具连接', summary: '调用已授权的外部服务工具' },
  skill: { label: '空间技能', summary: '按空间技能指令执行专项任务' },
  sidecar: { label: '扩展服务', summary: '访问工作区已启用的扩展能力' },
  wasm: { label: '沙箱工具', summary: '在隔离沙箱中运行轻量计算工具' },
};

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

export function getActiveMentionQuery(
  text: string,
  cursorPos: number,
): MentionRange | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safeCursor);
  const match = before.match(/(?:^|\s)@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = before.lastIndexOf('@');
  if (atIndex < 0) return null;
  return {
    start: atIndex,
    end: safeCursor,
    query,
  };
}

export function buildMentionCandidates(
  bots: readonly BotSummary[],
  query: string,
): MentionCandidate[] {
  const q = query.trim().toLowerCase();
  const candidates: MentionCandidate[] = [];

  const allEntry: MentionCandidate = {
    handle: 'all',
    label: '全体同事',
    subtitle: '通知房间内所有已启用同事',
    isAll: true,
    seed: 'all-room',
  };

  if (!q || 'all'.includes(q) || '全体'.includes(q)) {
    candidates.push(allEntry);
  }

  for (const bot of bots) {
    if (!bot.enabled) continue;
    const matchHandle = bot.handle.toLowerCase().includes(q);
    const matchName = bot.display_name.toLowerCase().includes(q);
    if (!q || matchHandle || matchName) {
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
  const nextText = text.slice(0, range.start) + inserted + text.slice(range.end);
  return {
    nextText,
    nextCursor: range.start + inserted.length,
  };
}

export function findDirectThreadForBot(
  threads: readonly BotThreadSummary[],
  botId: string,
): BotThreadSummary | null {
  return (
    threads.find(
      (t) =>
        t.participant_bot_ids.length === 1 &&
        t.participant_bot_ids[0] === botId,
    ) ?? null
  );
}

export function formatMessageTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface ParsedBotMessage {
  readonly cleanContent: string;
  readonly steps: ToolTraceStep[];
}

const TRACE_FENCE_RE = /```(?:tool_trace|trace)\s*\n([\s\S]*?)```/i;

export function parseBotMessageTrace(raw: string): ParsedBotMessage {
  const match = raw.match(TRACE_FENCE_RE);
  if (!match) {
    return { cleanContent: raw, steps: [] };
  }

  const blockBody = match[1]?.trim() ?? '';
  let steps: ToolTraceStep[] = [];
  try {
    const parsed: unknown = JSON.parse(blockBody);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    steps = list
      .filter(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' && item !== null,
      )
      .map((item, idx) => {
        const rawStatus = String(item.status ?? 'completed');
        const status: ToolTraceStep['status'] =
          rawStatus === 'running' ||
          rawStatus === 'failed' ||
          rawStatus === 'pending_approval'
            ? rawStatus
            : 'completed';
        return {
          id: typeof item.id === 'string' ? item.id : `trace-${idx}`,
          tool_name: String(item.tool_name ?? item.tool ?? '协作步骤'),
          status,
          summary:
            typeof item.summary === 'string' ? item.summary : undefined,
          duration_ms:
            typeof item.duration_ms === 'number' ? item.duration_ms : undefined,
          arguments: item.arguments,
          output: item.output,
        };
      });
  } catch {
    return { cleanContent: raw, steps: [] };
  }

  const cleanContent = raw.replace(TRACE_FENCE_RE, '').trim();
  return { cleanContent, steps };
}
