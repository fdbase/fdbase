import type { MessageView } from "@/types";

export interface ExportableConversation {
  id: string;
  title: string;
  spaceSlug: string;
  messages: ReadonlyArray<MessageView>;
}

export function formatConversationToMarkdown(
  chat: ExportableConversation,
  locale: "zh" | "en" = "zh",
): string {
  const isZh = locale === "zh";
  const lines: string[] = [];
  const exportedAt = new Date().toISOString();

  lines.push(`# ${chat.title || (isZh ? "未命名对话" : "Untitled Conversation")}`);
  lines.push("");
  lines.push(
    isZh
      ? `> 空间：\`${chat.spaceSlug}\` · 导出时间：${exportedAt}`
      : `> Space: \`${chat.spaceSlug}\` · Exported: ${exportedAt}`,
  );
  lines.push("");
  lines.push("---");
  lines.push("");

  for (const msg of chat.messages) {
    const speaker =
      msg.role === "user"
        ? msg.sender_name || (isZh ? "用户" : "User")
        : msg.sender_name || (isZh ? "AI 员工" : "AI Assistant");
    const ts = msg.created_at ? ` · ${msg.created_at}` : "";
    lines.push(`## ${speaker}${ts}`);
    lines.push("");

    if (msg.thinking && msg.thinking.trim()) {
      lines.push(
        isZh ? "<details><summary>思考过程</summary>" : "<details><summary>Reasoning</summary>",
      );
      lines.push("");
      lines.push(msg.thinking.trim());
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      const toolSummary = msg.tool_calls
        .map((tc) => `\`${tc.tool_name}\` (${tc.status})`)
        .join(", ");
      lines.push(isZh ? `> 工具调用：${toolSummary}` : `> Tool calls: ${toolSummary}`);
      lines.push("");
    }

    if (msg.content && msg.content.trim()) {
      lines.push(msg.content.trim());
      lines.push("");
    }

    if (msg.error) {
      lines.push(isZh ? `> 错误：${msg.error}` : `> Error: ${msg.error}`);
      lines.push("");
    }

    lines.push("---");
    lines.push("");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function buildExportFilename(chat: Pick<ExportableConversation, "id" | "title">): string {
  const safeBase =
    (chat.title || chat.id)
      .trim()
      .replace(/[\\/:*?"<>|]+/g, "-")
      .slice(0, 60) || "conversation";
  return `${safeBase}.md`;
}

export function downloadTextFile(
  content: string,
  filename: string,
  mimeType = "text/plain;charset=utf-8",
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadConversationMarkdown(
  chat: ExportableConversation,
  locale: "zh" | "en" = "zh",
): void {
  const md = formatConversationToMarkdown(chat, locale);
  downloadTextFile(md, buildExportFilename(chat), "text/markdown;charset=utf-8");
}
