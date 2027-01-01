/**
 * Pure file/snippet helpers, `fdb://` asset preview loader, and multi-source thread/message search
 * extracted from `agentState.ts` to keep every module focused and under its line cap.
 */
import { Clipboard } from "nsh";
import { apiClient } from "../../lib/api";
import { activeSpaceId } from "../../lib/store";
import type { ChatMessage, ConversationItem } from "../../lib/types";
import type {
  PreviewAssetItem,
  PreviewTableColumn,
  PreviewTableRow,
} from "./AssetPreviewPane";
import type { FdbResourceRef } from "./chatWorkspaceRefs";
import { isCompactionMessage } from "./edgeEventReducer";
import type { ThreadSearchHit } from "./ThreadSearchHitList";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp"]);
export const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "swift", "c", "cc",
  "cpp", "h", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "sql", "json", "yaml", "yml",
  "toml", "xml", "html", "css", "scss", "md", "txt", "csv",
]);

export function extractFileExt(name: string): string {
  const clean = name.trim().toLowerCase();
  const idx = clean.lastIndexOf(".");
  return idx > 0 && idx < clean.length - 1 ? clean.slice(idx + 1) : "";
}

export function inferAttachmentKind(name: string): "image" | "pdf" | "code" | "file" {
  const ext = extractFileExt(name);
  return ext === "pdf" ? "pdf" : IMAGE_EXTS.has(ext) ? "image" : CODE_EXTS.has(ext) ? "code" : "file";
}

export function normalizeLocalAttachmentPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return trimmed;
  const stripped = trimmed.replace(/^file:\/\//i, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

export function makeSlug(raw: string, fallback: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || fallback
  );
}

export function buildExcerptSnippet(content: string, queryLower: string): string {
  const compact = content.replace(/\s+/g, " ").trim();
  const idx = compact.toLowerCase().indexOf(queryLower);
  if (idx < 0) return compact.slice(0, 96);
  const start = Math.max(0, idx - 24);
  const end = Math.min(compact.length, idx + queryLower.length + 56);
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

export async function copyTextSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") await Clipboard.writeText(text);
    else if (typeof Clipboard.write === "function") await Clipboard.write({ text });
  } catch {
    // ignore headless clipboard unavailability
  }
}

export function buildCompactionSummary(regular: readonly ChatMessage[], isEn: boolean): string {
  const samples = regular
    .slice(-4)
    .map((m) => {
      const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 56);
      return snippet ? `${m.role === "user" ? (isEn ? "Q" : "问") : (isEn ? "A" : "答")}: ${snippet}` : "";
    })
    .filter(Boolean);
  return samples.length > 0
    ? samples.join(" · ")
    : isEn
      ? `Compacted ${regular.length} earlier messages.`
      : `已整理 ${regular.length} 条历史消息。`;
}

export async function fetchFdbPreviewAsset(ref: FdbResourceRef): Promise<PreviewAssetItem> {
  if (ref.kind === "page") {
    const node = await apiClient.getKbNode(ref.id);
    return {
      uri: ref.uri,
      kind: "page",
      id: node.id,
      title: node.title || ref.id,
      content: node.content_markdown ?? node.excerpt ?? "",
      updatedAt: node.updated_at,
    };
  }
  if (ref.kind === "table") {
    const [table, recs] = await Promise.all([
      apiClient.getTable(ref.id),
      apiClient.listTableRecords(ref.id, { limit: 50 }),
    ]);
    const columns: PreviewTableColumn[] = table.fields.map((f) => ({
      key: f.key,
      label: f.name || f.key,
      align: f.type === "number" ? "right" : "left",
    }));
    const rows: PreviewTableRow[] = recs.records.map((r) => {
      const row: PreviewTableRow = {};
      for (const [k, v] of Object.entries(r.cells ?? {})) {
        row[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      return row;
    });
    return {
      uri: ref.uri,
      kind: "table",
      id: table.id,
      title: table.name || ref.id,
      subtitle: table.description,
      columns,
      rows,
      totalRows: recs.total,
      updatedAt: table.updated_at,
    };
  }
  const node = await apiClient.getKbNode(ref.id);
  const ext = extractFileExt(node.title || "");
  const isCode = CODE_EXTS.has(ext) || Boolean(node.mime_type?.startsWith("text/"));
  const content = isCode
    ? await apiClient.fetchKbFileText(ref.id).catch(() => node.content_markdown ?? node.excerpt ?? "")
    : node.content_markdown ?? node.excerpt ?? "";
  return {
    uri: ref.uri,
    kind: isCode ? "code" : "file",
    id: node.id,
    title: node.title || ref.id,
    subtitle: node.mime_type ?? null,
    content,
    language: ext || null,
    sizeBytes: node.size_bytes ?? null,
    updatedAt: node.updated_at,
  };
}

export async function runAgentThreadAndMessageSearch(params: {
  query: string;
  conversations: readonly ConversationItem[];
  activeConversationId: string;
  activeMessages: readonly ChatMessage[];
  localTranscripts: ReadonlyMap<string, ChatMessage[]>;
}): Promise<ThreadSearchHit[]> {
  const q = params.query.trim();
  if (!q) return [];
  const lower = q.toLowerCase();
  const convById = new Map(params.conversations.map((c) => [c.id, c]));
  const hits: ThreadSearchHit[] = [];
  const seen = new Set<string>();
  const seenSnippets = new Set<string>();
  const markSnippet = (convId: string, snippet?: string) => {
    const norm = snippet?.replace(/\s+/g, " ").trim().toLowerCase();
    if (norm) seenSnippets.add(`${convId}:${norm}`);
  };
  for (const c of params.conversations) {
    if (c.title.toLowerCase().includes(lower)) {
      const key = `title:${c.id}`;
      seen.add(key);
      hits.push({
        id: key,
        conversationId: c.id,
        conversationTitle: c.title,
        matchedIn: "title",
        updatedAt: c.updated_at,
      });
    }
  }
  const scan = (convId: string, list: readonly ChatMessage[]) => {
    const conv = convById.get(convId);
    for (const m of list) {
      if (isCompactionMessage(m) || !m.content.toLowerCase().includes(lower)) continue;
      const key = `msg:${convId}:${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const snippet = buildExcerptSnippet(m.content, lower);
      markSnippet(convId, snippet);
      hits.push({
        id: key,
        conversationId: convId,
        conversationTitle: conv?.title ?? convId,
        messageId: m.id,
        snippet,
        matchedIn: "message",
        updatedAt: m.created_at || conv?.updated_at,
      });
    }
  };
  if (params.activeConversationId) scan(params.activeConversationId, params.activeMessages);
  for (const [convId, list] of params.localTranscripts.entries()) {
    if (convId !== params.activeConversationId) scan(convId, list);
  }
  const [chatMsgRes, remote] = await Promise.all([
    apiClient
      .searchChatMessages({ space_id: activeSpaceId(), q, limit: 20 })
      .catch(() => ({ hits: [], total: 0 })),
    apiClient.search(q, activeSpaceId()).catch(() => ({ items: [] })),
  ]);
  for (const item of chatMsgRes.hits ?? []) {
    const key = `msg:${item.conversation_id}:${item.message_id}`;
    const normSnippet = item.snippet?.replace(/\s+/g, " ").trim().toLowerCase();
    if (
      !item.conversation_id ||
      seen.has(key) ||
      (normSnippet && seenSnippets.has(`${item.conversation_id}:${normSnippet}`))
    ) {
      continue;
    }
    seen.add(key);
    markSnippet(item.conversation_id, item.snippet);
    hits.push({
      id: key,
      conversationId: item.conversation_id,
      conversationTitle:
        item.conversation_title || convById.get(item.conversation_id)?.title || item.conversation_id,
      messageId: item.message_id,
      snippet: item.snippet,
      matchedIn: "message",
      updatedAt: item.created_at || convById.get(item.conversation_id)?.updated_at,
    });
  }
  for (const item of remote.items) {
    if (item.kind !== "conversation") continue;
    const convId = item.params?.conversationId ?? item.id;
    const key = `remote:${convId}`;
    const normSnippet = item.subtitle?.replace(/\s+/g, " ").trim().toLowerCase();
    if (
      !convId ||
      seen.has(`title:${convId}`) ||
      seen.has(key) ||
      (normSnippet && seenSnippets.has(`${convId}:${normSnippet}`))
    ) {
      continue;
    }
    seen.add(key);
    markSnippet(convId, item.subtitle);
    hits.push({
      id: key,
      conversationId: convId,
      conversationTitle: item.title || convById.get(convId)?.title || convId,
      snippet: item.subtitle,
      matchedIn: item.subtitle ? "message" : "title",
      updatedAt: convById.get(convId)?.updated_at,
    });
  }
  return hits;
}
