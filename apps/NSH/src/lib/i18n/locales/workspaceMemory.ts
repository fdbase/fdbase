/** Read-only virtual memory projection i18n strings (zh-CN + en) without touching legacy locale files. */
import { resolvedLocale } from "../index";

export const WORKSPACE_MEMORY_ZH_CN = {
  "workspace.ctx.openInMemory": "在记忆库中打开",
  "workspace.ctx.readOnlyProjection": "只读投影",
  "workspace.kind.memoryFolder": "记忆投影目录",
  "workspace.kind.memoryFile": "记忆投影",
  "workspace.memoryPreview.badge": "只读记忆投影",
  "workspace.memoryPreview.openInMemory": "在记忆库中打开",
  "workspace.memoryPreview.copyMarkdown": "复制 Markdown",
  "workspace.memoryPreview.copiedMarkdown": "已复制",
  "workspace.memoryPreview.loading": "正在加载记忆投影…",
  "workspace.memoryPreview.empty": "未找到可投影的记忆条目",
  "workspace.memoryPreview.hotSubtitle": "由空间热层记忆只读投影生成（{count} 条 · {used} / {cap} tok）",
  "workspace.memoryPreview.topicSubtitle": "由空间主题冷层记忆只读投影生成 · {path}（{count} 条）",
  "workspace.memoryPreview.readOnlyHint": "由记忆中心自动投影生成，只读展示；如需编辑或升降层，请前往记忆库。",
} as const;

export type WorkspaceMemoryMessageKey = keyof typeof WORKSPACE_MEMORY_ZH_CN;

export const WORKSPACE_MEMORY_EN: Record<WorkspaceMemoryMessageKey, string> = {
  "workspace.ctx.openInMemory": "Open in Memory",
  "workspace.ctx.readOnlyProjection": "Read-only projection",
  "workspace.kind.memoryFolder": "Memory Projection",
  "workspace.kind.memoryFile": "Memory Projection",
  "workspace.memoryPreview.badge": "Read-only Memory Projection",
  "workspace.memoryPreview.openInMemory": "Open in Memory",
  "workspace.memoryPreview.copyMarkdown": "Copy Markdown",
  "workspace.memoryPreview.copiedMarkdown": "Copied",
  "workspace.memoryPreview.loading": "Loading memory projection…",
  "workspace.memoryPreview.empty": "No projected memory entries found",
  "workspace.memoryPreview.hotSubtitle": "Projected from Space hot-index memories ({count} entries · {used} / {cap} tok)",
  "workspace.memoryPreview.topicSubtitle": "Projected cold topic note · {path} ({count} entries)",
  "workspace.memoryPreview.readOnlyHint": "Managed by MemoryHub. Edit or promote entries in the Memory workbench.",
};

export function tWorkspaceMemory(
  key: WorkspaceMemoryMessageKey,
  params?: Record<string, string | number>,
): string {
  const dict = resolvedLocale() === "en" ? WORKSPACE_MEMORY_EN : WORKSPACE_MEMORY_ZH_CN;
  let msg: string = dict[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      msg = msg.replaceAll(`{${k}}`, String(v));
    }
  }
  return msg;
}
