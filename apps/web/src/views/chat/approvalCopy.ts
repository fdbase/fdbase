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
        !extraDetail ||
        /^[a-z0-9\s,.:;/_()'-]+$/i.test(extraDetail);
      summary = isGenericEnglishDesc
        ? `助手请求执行「${actionLabel}」操作，确认后将继续执行。`
        : `助手请求执行「${actionLabel}」：${extraDetail}`;
    }
  }

  if (!toolName && input.actionKind) {
    const candidate = input.actionKind.trim();
    if (candidate && /^[a-z0-9_.:-]+$/i.test(candidate) && candidate.includes('_')) {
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
