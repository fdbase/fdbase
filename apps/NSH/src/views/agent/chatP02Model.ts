/**
 * Pure models, parsers, and helpers for ROADMAP §7 P0-2 ("对话基座第二层体验打磨"):
 * 1. Rich context attachments (type classification, size formatting, URI/File normalization)
 * 2. Space resource `@` mention options (`Page` / `Table` / `File` + Bots)
 * 3. `/` Slash command registry, query extraction, filtering, and invocation parsing
 * 4. `fdb://` link & write-tool asset reference extraction for right-side split preview
 * 5. Long-conversation helpers: auto-title, full-text search, edit-resend, regenerate, compaction
 */
import type { ChatMessage, ChatToolCall, ConversationItem, KbNode, TableSchema } from "../../lib/types";
import type { ToneIconName } from "../../ui";

/* -------------------------------------------------------------------------- */
/* 1. Rich Attachments                                                        */
/* -------------------------------------------------------------------------- */

export type RichAttachmentKind = "image" | "pdf" | "code" | "office" | "table" | "page" | "file";

export interface RichAttachmentItem {
  id: string;
  name: string;
  kind: RichAttachmentKind;
  sizeBytes?: number;
  mimeType?: string;
  path?: string;
  docId?: string;
  uri?: string;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp", "avif"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "kt", "swift",
  "c", "cc", "cpp", "h", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "sql",
  "json", "yaml", "yml", "toml", "xml", "html", "css", "scss", "md", "mdx",
]);
const OFFICE_EXTS = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "rtf", "pages", "numbers", "key"]);

export function classifyAttachmentKind(name: string, mimeType?: string): RichAttachmentKind {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (
    mime.includes("wordprocessingml") ||
    mime.includes("spreadsheetml") ||
    mime.includes("presentationml") ||
    mime.includes("msword") ||
    mime.includes("ms-excel") ||
    mime.includes("ms-powerpoint")
  ) {
    return "office";
  }

  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() ?? "" : "";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (OFFICE_EXTS.has(ext)) return "office";
  if (CODE_EXTS.has(ext)) return "code";
  return "file";
}

export function attachmentKindIcon(kind: RichAttachmentKind): ToneIconName {
  switch (kind) {
    case "image":
      return "image";
    case "pdf":
      return "file-text";
    case "code":
      return "code";
    case "office":
      return "file-text";
    case "table":
      return "table-2";
    case "page":
      return "book-open";
    default:
      return "file";
  }
}

export function formatFileSize(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function normalizeDroppedUriToPath(uri: string): { path: string; name: string } {
  let clean = uri.trim();
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // keep raw path if malformed percent-encoding
    }
  }
  const segments = clean.split(/[\\/]/).filter(Boolean);
  const name = segments[segments.length - 1] || clean || "未命名文件";
  return { path: clean, name };
}

let attachmentSeq = 0;

export function buildAttachmentFromPath(
  filePath: string,
  sizeBytes?: number,
  mimeType?: string,
): RichAttachmentItem {
  attachmentSeq += 1;
  const { path, name } = normalizeDroppedUriToPath(filePath);
  return {
    id: `att-${Date.now()}-${attachmentSeq}`,
    name,
    kind: classifyAttachmentKind(name, mimeType),
    sizeBytes,
    mimeType,
    path,
  };
}

export function buildAttachmentFromFile(file: {
  name?: string;
  size?: number;
  type?: string;
}): RichAttachmentItem {
  attachmentSeq += 1;
  const mime = file.type || undefined;
  const fallbackExt =
    mime?.startsWith("image/") ? `.${mime.slice("image/".length).split("+")[0] || "png"}` : "";
  const name = file.name?.trim() || `clipboard-${attachmentSeq}${fallbackExt}`;
  return {
    id: `att-${Date.now()}-${attachmentSeq}`,
    name,
    kind: classifyAttachmentKind(name, mime),
    sizeBytes: typeof file.size === "number" ? file.size : undefined,
    mimeType: mime,
  };
}

export function formatAttachmentsContextPrefix(attachments: readonly RichAttachmentItem[]): string {
  if (attachments.length === 0) return "";
  const lines = attachments.map((att) => {
    const size = formatFileSize(att.sizeBytes);
    const ref = att.uri ? ` (${att.uri})` : att.path ? ` (${att.path})` : "";
    const meta = size ? ` · ${size}` : "";
    return `- [${att.kind}] ${att.name}${meta}${ref}`;
  });
  return `[附件上下文]\n${lines.join("\n")}\n\n`;
}

/* -------------------------------------------------------------------------- */
/* 2. Space Resource `@` Mentions (Page / Table / File + Bot)                 */
/* -------------------------------------------------------------------------- */

export type SpaceMentionKind = "bot" | "page" | "table" | "file";

export interface SpaceMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  kind: SpaceMentionKind;
  uri?: string;
  resourceId?: string;
  testID: string;
}

export function buildSpaceMentionOptions(
  nodes: readonly KbNode[],
  tables: readonly TableSchema[],
): SpaceMentionOption[] {
  const result: SpaceMentionOption[] = [];
  const seenTableIds = new Set<string>();

  for (const tbl of tables) {
    seenTableIds.add(tbl.id);
    const uri = `fdb://table/${tbl.id}`;
    result.push({
      slug: `table:${tbl.id}`,
      label: tbl.name || tbl.id,
      subtitle: `数据表 · ${uri}`,
      kind: "table",
      uri,
      resourceId: tbl.id,
      testID: `mention-table-${tbl.id}`,
    });
  }

  for (const node of nodes) {
    if (node.kind === "folder") continue;
    if (node.kind === "table") {
      if (seenTableIds.has(node.id)) continue;
      const uri = `fdb://table/${node.id}`;
      result.push({
        slug: `table:${node.id}`,
        label: node.title || node.id,
        subtitle: `数据表 · ${uri}`,
        kind: "table",
        uri,
        resourceId: node.id,
        testID: `mention-table-${node.id}`,
      });
    } else if (node.kind === "page") {
      const uri = `fdb://page/${node.id}`;
      result.push({
        slug: `page:${node.id}`,
        label: node.title || node.id,
        subtitle: `页面 · ${uri}`,
        kind: "page",
        uri,
        resourceId: node.id,
        testID: `mention-page-${node.id}`,
      });
    } else if (node.kind === "file") {
      const uri = `fdb://file/${node.id}`;
      const sizeStr = formatFileSize(node.size_bytes);
      result.push({
        slug: `file:${node.id}`,
        label: node.title || node.id,
        subtitle: sizeStr ? `文件 · ${sizeStr}` : `文件 · ${uri}`,
        kind: "file",
        uri,
        resourceId: node.id,
        testID: `mention-file-${node.id}`,
      });
    }
  }

  return result;
}

/**
 * Extracts active `@query` at the end of composer text.
 * Supports Unicode (Chinese/Latin) resource titles as well as ASCII bot slugs.
 */
export function extractAtMentionQueryUniversal(text: string): string | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text);
  if (!match) return null;
  return match[1] ?? "";
}

/**
 * Inserts a selected `@mention` token, replacing any trailing `@query` cleanly.
 */
export function insertMentionTokenUniversal(text: string, option: Pick<SpaceMentionOption, "slug" | "label" | "kind" | "uri">): string {
  const insertion =
    option.kind === "bot"
      ? `@${option.slug} `
      : `@[${option.label}](${option.uri ?? option.slug}) `;
  if (/(?:^|\s)@[^\s@]*$/.test(text)) {
    return text.replace(/(^|\s)@[^\s@]*$/, `$1${insertion}`);
  }
  if (!text.trim()) return insertion;
  return text.endsWith(" ") ? `${text}${insertion}` : `${text} ${insertion}`;
}

/* -------------------------------------------------------------------------- */
/* 3. `/` Slash Commands                                                      */
/* -------------------------------------------------------------------------- */

export interface SlashCommandItem {
  id: string;
  command: string;
  label: string;
  description: string;
  icon: ToneIconName;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  {
    id: "summarize",
    command: "/summarize",
    label: "总结当前对话",
    description: "提炼当前对话的关键结论与待办事项",
    icon: "sparkles",
  },
  {
    id: "compact",
    command: "/compact",
    label: "压缩上下文",
    description: "将历史轮次折叠为摘要卡片，释放上下文窗口",
    icon: "layers",
  },
  {
    id: "new",
    command: "/new",
    label: "新建对话",
    description: "开启一条全新的空白对话线程",
    icon: "plus",
  },
  {
    id: "search",
    command: "/search",
    label: "搜索历史对话",
    description: "在左侧边栏按标题或正文关键词检索会话",
    icon: "search",
  },
  {
    id: "clear",
    command: "/clear",
    label: "清空当前消息视图",
    description: "清空当前会话在本地的消息展示（不影响其他会话）",
    icon: "trash-2",
  },
];

export function extractSlashCommandQuery(text: string): string | null {
  const trimmedStart = text.trimStart();
  if (!trimmedStart.startsWith("/")) return null;
  // Once user adds a space after command name, close the command autocomplete palette
  if (/\s/.test(trimmedStart)) return null;
  return trimmedStart.slice(1).toLowerCase();
}

export function filterSlashCommands(
  query: string,
  commands: readonly SlashCommandItem[] = BUILTIN_SLASH_COMMANDS,
): SlashCommandItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commands];
  return commands.filter(
    (c) =>
      c.command.slice(1).toLowerCase().includes(q) ||
      c.label.toLowerCase().includes(q) ||
      c.description.toLowerCase().includes(q),
  );
}

export function parseSlashCommandInvocation(
  text: string,
): { command: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^(\/[a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    command: match[1].toLowerCase(),
    args: (match[2] ?? "").trim(),
  };
}

/* -------------------------------------------------------------------------- */
/* 4. `fdb://` Asset URI & Written Asset Extraction                           */
/* -------------------------------------------------------------------------- */

export type FdbAssetKind = "page" | "table" | "file" | "record" | "code";

export interface FdbAssetRef {
  uri: string;
  kind: FdbAssetKind;
  id: string;
  label: string;
  subId?: string;
}

export function parseFdbUri(rawUri: string, explicitLabel?: string): FdbAssetRef | null {
  const uri = rawUri.trim();
  if (!uri.toLowerCase().startsWith("fdb://")) return null;
  const rest = uri.slice("fdb://".length).replace(/^\/+/, "");
  const parts = rest.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const rawType = parts[0].toLowerCase();
  const id = decodeURIComponent(parts[1]);
  const subId = parts[2] ? decodeURIComponent(parts[2]) : undefined;

  let kind: FdbAssetKind;
  if (rawType === "page" || rawType === "doc" || rawType === "pages") {
    kind = "page";
  } else if (rawType === "table" || rawType === "tables") {
    kind = subId ? "record" : "table";
  } else if (rawType === "file" || rawType === "files") {
    kind = "file";
  } else if (rawType === "code" || rawType === "workspace") {
    kind = "code";
  } else {
    return null;
  }

  const normalizedId = kind === "code" ? parts.slice(1).map((p) => decodeURIComponent(p)).join("/") : id;
  const defaultLabel =
    kind === "page"
      ? `页面 ${normalizedId}`
      : kind === "table"
        ? `数据表 ${normalizedId}`
        : kind === "record"
          ? `记录 ${normalizedId}/${subId}`
          : kind === "file"
            ? `文件 ${normalizedId}`
            : normalizedId;

  return {
    uri,
    kind,
    id: normalizedId,
    subId,
    label: explicitLabel?.trim() || defaultLabel,
  };
}

export function extractFdbAssetRefsFromText(content: string): FdbAssetRef[] {
  if (!content || !content.includes("fdb://")) return [];
  const refs: FdbAssetRef[] = [];
  const seen = new Set<string>();

  // 1. Markdown links: [Label](fdb://...)
  const mdRegex = /\[([^\]]+)\]\((fdb:\/\/[^\s)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = mdRegex.exec(content)) !== null) {
    const label = match[1]?.trim();
    const uri = match[2]?.trim();
    if (uri && !seen.has(uri)) {
      const parsed = parseFdbUri(uri, label);
      if (parsed) {
        seen.add(uri);
        refs.push(parsed);
      }
    }
  }

  // 2. Bare fdb:// URIs
  const bareRegex = /\b(fdb:\/\/[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.,:%@+-]+)+)/gi;
  while ((match = bareRegex.exec(content)) !== null) {
    const uri = match[1]?.trim();
    if (uri && !seen.has(uri)) {
      const parsed = parseFdbUri(uri);
      if (parsed) {
        seen.add(uri);
        refs.push(parsed);
      }
    }
  }

  return refs;
}

export function extractWrittenAssetsFromToolCalls(
  toolCalls?: readonly ChatToolCall[],
): FdbAssetRef[] {
  if (!toolCalls || toolCalls.length === 0) return [];
  const refs: FdbAssetRef[] = [];
  const seen = new Set<string>();

  const pushRef = (ref: FdbAssetRef | null) => {
    if (!ref || seen.has(ref.uri)) return;
    seen.add(ref.uri);
    refs.push(ref);
  };

  for (const tc of toolCalls) {
    const argsStr =
      typeof tc.args === "string" ? tc.args : tc.args ? JSON.stringify(tc.args) : "";
    const sources = [tc.output ?? "", tc.summary ?? "", argsStr];
    for (const src of sources) {
      for (const ref of extractFdbAssetRefsFromText(src)) {
        pushRef(ref);
      }
    }

    // Also inspect structured JSON outputs from page/table write tools
    const nameLower = tc.name.toLowerCase();
    const isWriteTool =
      nameLower.includes("write") ||
      nameLower.includes("create") ||
      nameLower.includes("update") ||
      nameLower.includes("upsert") ||
      nameLower.includes("insert");
    if (!isWriteTool || !tc.output) continue;

    try {
      const parsed = JSON.parse(tc.output) as Record<string, unknown>;
      const pageId = parsed.doc_id ?? parsed.page_id ?? (nameLower.includes("page") ? parsed.id : undefined);
      if (typeof pageId === "string" && pageId.trim()) {
        const title = typeof parsed.title === "string" ? parsed.title : undefined;
        pushRef(parseFdbUri(`fdb://page/${pageId.trim()}`, title));
      }
      const tableId = parsed.table_id ?? (nameLower.includes("table") ? parsed.id : undefined);
      if (typeof tableId === "string" && tableId.trim()) {
        const title = typeof parsed.name === "string" ? parsed.name : undefined;
        pushRef(parseFdbUri(`fdb://table/${tableId.trim()}`, title));
      }
    } catch {
      // non-JSON output already scanned for fdb:// above
    }
  }

  return refs;
}

/* -------------------------------------------------------------------------- */
/* 5. Long Conversation Helpers (Auto-Title, Search, Edit/Regen, Compaction)  */
/* -------------------------------------------------------------------------- */

const DEFAULT_TITLES = new Set([
  "",
  "新建对话",
  "新对话",
  "new conversation",
  "new chat",
  "untitled",
]);

export function isDefaultConversationTitle(title?: string | null): boolean {
  const norm = (title ?? "").trim().toLowerCase();
  return DEFAULT_TITLES.has(norm);
}

export function deriveAutoConversationTitle(prompt: string, maxLen = 24): string {
  // Strip quote prefix lines (`> ...`) and attachment context blocks
  const cleaned = prompt
    .replace(/\[附件上下文\][\s\S]*?\n\n/g, "")
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(">"))
    .join(" ")
    .replace(/@\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

  const source = cleaned || prompt.replace(/\s+/g, " ").trim();
  if (!source) return "新建对话";
  if (source.length <= maxLen) return source;
  return `${source.slice(0, maxLen).trimEnd()}…`;
}

export interface ConversationSearchMatch {
  conversation: ConversationItem;
  matchSource: "title" | "content";
  snippet?: string;
}

function buildMatchSnippet(content: string, lowerQuery: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  const idx = flat.toLowerCase().indexOf(lowerQuery);
  if (idx < 0) return flat.slice(0, 60);
  const start = Math.max(0, idx - 18);
  const end = Math.min(flat.length, idx + lowerQuery.length + 34);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

export function searchConversationsFullText(
  conversations: readonly ConversationItem[],
  query: string,
  transcriptsByConvId: ReadonlyMap<string, readonly ChatMessage[]>,
): ConversationSearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return conversations.map((conversation) => ({
      conversation,
      matchSource: "title",
    }));
  }

  const results: ConversationSearchMatch[] = [];
  for (const conv of conversations) {
    if (conv.title.toLowerCase().includes(q)) {
      results.push({ conversation: conv, matchSource: "title" });
      continue;
    }
    const msgs = transcriptsByConvId.get(conv.id);
    if (!msgs || msgs.length === 0) continue;
    const hit = msgs.find((m) => m.content.toLowerCase().includes(q));
    if (hit) {
      results.push({
        conversation: conv,
        matchSource: "content",
        snippet: buildMatchSnippet(hit.content, q),
      });
    }
  }
  return results;
}

export function sliceMessagesForEditResend(
  messages: readonly ChatMessage[],
  userMsgId: string,
): { kept: ChatMessage[]; found: boolean } {
  const idx = messages.findIndex((m) => m.id === userMsgId && m.role === "user");
  if (idx < 0) return { kept: [...messages], found: false };
  return { kept: messages.slice(0, idx), found: true };
}

export function findRegenerateTarget(
  messages: readonly ChatMessage[],
  assistantMsgId: string,
): { kept: ChatMessage[]; prompt: string } | null {
  const idx = messages.findIndex((m) => m.id === assistantMsgId && m.role === "assistant");
  if (idx < 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && messages[i].content.trim()) {
      return {
        kept: messages.slice(0, i),
        prompt: messages[i].content,
      };
    }
  }
  return null;
}

export const COMPACTION_MARKER_PREFIX = "[[fdb:compaction]]";

export interface CompactionPayload {
  compactedCount: number;
  summary: string;
  createdAt: string;
  tokensSaved?: number;
}

export function encodeCompactionMessage(
  conversationId: string,
  payload: CompactionPayload,
): ChatMessage {
  return {
    id: `compact-${Date.now()}`,
    conversation_id: conversationId,
    role: "system",
    content: `${COMPACTION_MARKER_PREFIX}${JSON.stringify(payload)}`,
    created_at: payload.createdAt || new Date().toISOString(),
  };
}

export function decodeCompactionMessage(msg: ChatMessage): CompactionPayload | null {
  if (!msg.content.startsWith(COMPACTION_MARKER_PREFIX)) return null;
  try {
    const parsed = JSON.parse(
      msg.content.slice(COMPACTION_MARKER_PREFIX.length),
    ) as Partial<CompactionPayload>;
    if (typeof parsed.summary !== "string") return null;
    return {
      compactedCount: typeof parsed.compactedCount === "number" ? parsed.compactedCount : 0,
      summary: parsed.summary,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : msg.created_at,
      tokensSaved: typeof parsed.tokensSaved === "number" ? parsed.tokensSaved : undefined,
    };
  } catch {
    return null;
  }
}

export function buildLocalCompactionSummary(messages: readonly ChatMessage[]): CompactionPayload {
  const realTurns = messages.filter(
    (m) => (m.role === "user" || m.role === "assistant") && !decodeCompactionMessage(m),
  );
  const userPrompts = realTurns
    .filter((m) => m.role === "user")
    .map((m) => m.content.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const lastAssistant = [...realTurns]
    .reverse()
    .find((m) => m.role === "assistant" && m.content.trim());

  const topicLines = userPrompts.slice(-3).map((p, i) => `${i + 1}. ${p.slice(0, 68)}${p.length > 68 ? "…" : ""}`);
  const conclusion = lastAssistant
    ? `\n最近结论：${lastAssistant.content.replace(/\s+/g, " ").trim().slice(0, 140)}${lastAssistant.content.length > 140 ? "…" : ""}`
    : "";

  const summary =
    topicLines.length > 0
      ? `已将前 ${realTurns.length} 条历史消息压缩为上下文摘要：\n${topicLines.join("\n")}${conclusion}`
      : "已压缩历史上下文，保留最新对话状态。";

  const approxChars = realTurns.reduce((sum, m) => sum + m.content.length, 0);
  return {
    compactedCount: realTurns.length,
    summary,
    createdAt: new Date().toISOString(),
    tokensSaved: Math.max(0, Math.round(approxChars / 3)),
  };
}
