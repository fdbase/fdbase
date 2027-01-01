/**
 * Partitioned in-conversation search index (`⌘F`) aligned with NSH `TextView.plainText`
 * UTF-16 offsets (never raw Markdown offsets), with immutable history cache and
 * drift-safe `(messageId, matchIdx)` re-anchoring (ZC-33).
 */
import { TextView } from "nsh/base";
import type { ChatMessage } from "../../lib/types";
import { getToneMarkdownOptions } from "../../ui";
import { CHAT_TEXT_VIEW_EXTENSIONS } from "../bots/MessageRichBlocks";
import {
  dedupeEchoedHarnessStatusMarkdown,
  linkifyFileLineRefs,
} from "../bots/messageRichParser";

export interface ConversationFindRange {
  start: number;
  end: number;
}

export interface ConversationFindMatch {
  messageId: string;
  /** Zero-based match index inside `messageId` (used for drift-safe re-anchoring). */
  matchIdx: number;
  /** UTF-16 character offsets within the rendered `TextView.plainText` (or plain `<Text>`). */
  start: number;
  end: number;
}

export interface ConversationFindSnapshot {
  query: string;
  matches: ConversationFindMatch[];
  matchesByMessage: Map<string, ConversationFindRange[]>;
  cacheHits: number;
  cacheMisses: number;
}

export interface ConversationFindIndex {
  query(messages: readonly ChatMessage[], rawQuery: string): ConversationFindSnapshot;
  clear(): void;
}

/**
 * Fallback Markdown-to-plain-text normalizer used only when native `TextView.parse` /
 * `TextView.plainText` is unavailable in headless pure-TS unit tests.
 */
export function stripMarkdownToPlainText(markdown: string): string {
  if (!markdown) return "";
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceLang = "";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fenceMatch = /^```([a-zA-Z0-9_+-]*)\s*$/.exec(trimmed);
    if (!inFence && fenceMatch) {
      inFence = true;
      fenceLang = (fenceMatch[1] ?? "").toLowerCase();
      continue;
    }
    if (inFence && trimmed === "```") {
      inFence = false;
      fenceLang = "";
      continue;
    }
    if (inFence) {
      // Custom extension blocks render as custom widgets, not plain markdown prose
      if (
        fenceLang === "tool_trace" ||
        fenceLang === "harness_status" ||
        fenceLang === "diff_patch" ||
        fenceLang === "node_run_task" ||
        fenceLang === "chart" ||
        fenceLang === "plot"
      ) {
        continue;
      }
      out.push(rawLine);
      continue;
    }

    let line = rawLine;
    // Strip blockquotes, ATX headings, and list markers
    line = line.replace(/^\s*(?:>\s*)+/, "");
    line = line.replace(/^\s*#{1,6}\s+/, "");
    line = line.replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, "");
    // Unwrap images and links: `![alt](url)` -> `alt`, `[label](url)` -> `label`
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
    // Unwrap inline code and emphasis markers
    line = line.replace(/`([^`]+)`/g, "$1");
    line = line.replace(/\*\*([^*]+)\*\*/g, "$1");
    line = line.replace(/__([^_]+)__/g, "$1");
    line = line.replace(/~~([^~]+)~~/g, "$1");
    line = line.replace(/(^|[^\w*])\*([^*]+)\*(?!\w)/g, "$1$2");
    line = line.replace(/(^|[^\w_])_([^_]+)_(?!\w)/g, "$1$2");
    out.push(line);
  }

  return out.join("\n");
}

/**
 * Resolves the exact searchable plain text for a `ChatMessage` matching `MessageRichBody`:
 * - Plain user messages (without fenced code blocks) render directly as raw `<Text>`.
 * - Markdown messages (assistant messages or fenced user messages) use `TextView.plainText(TextView.parse(...))`
 *   with the exact same `linkifyFileLineRefs` + `dedupeEchoedHarnessStatusMarkdown` preprocessing
 *   and `CHAT_TEXT_VIEW_EXTENSIONS`, falling back to `stripMarkdownToPlainText` if `TextView.parse` is unavailable.
 */
export function resolveSearchableMessageText(msg: Pick<ChatMessage, "role" | "content" | "streaming">): string {
  const content = msg.content ?? "";
  if (!content) return "";
  const isUser = msg.role === "user";
  const userHasMarkdown = isUser && /```/.test(content);
  if (isUser && !userHasMarkdown) {
    return content;
  }

  const renderedMarkdown = isUser
    ? content
    : linkifyFileLineRefs(dedupeEchoedHarnessStatusMarkdown(content));

  try {
    if (
      TextView &&
      typeof TextView.parse === "function" &&
      typeof TextView.plainText === "function"
    ) {
      const doc = TextView.parse(
        renderedMarkdown,
        getToneMarkdownOptions(Boolean(msg.streaming && !isUser)),
        isUser ? undefined : CHAT_TEXT_VIEW_EXTENSIONS,
      );
      return TextView.plainText(doc);
    }
  } catch {
    // Fall back to deterministic Markdown stripping in non-host environments.
  }

  return stripMarkdownToPlainText(renderedMarkdown);
}

function findRangesInContent(content: string, lowerQuery: string): ConversationFindRange[] {
  if (!content || !lowerQuery) return [];
  const lower = content.toLowerCase();
  const qLen = lowerQuery.length;
  const ranges: ConversationFindRange[] = [];
  let pos = 0;
  while (pos <= lower.length - qLen) {
    const hit = lower.indexOf(lowerQuery, pos);
    if (hit < 0) break;
    ranges.push({ start: hit, end: hit + qLen });
    pos = hit + Math.max(1, qLen);
  }
  return ranges;
}

/**
 * Partitioned conversation find index:
 * - Settled (non-streaming) messages are cached by `(message.id, rawContent)` so
 *   repeated streaming deltas on the tail turn hit 100% cache on all historical messages.
 * - Streaming tail messages are always re-scanned cleanly without mutating historical entries.
 */
export function createConversationFindIndex(): ConversationFindIndex {
  let cachedQuery = "";
  const historyCache = new Map<string, { content: string; ranges: ConversationFindRange[] }>();

  return {
    query(messages: readonly ChatMessage[], rawQuery: string): ConversationFindSnapshot {
      const normalized = rawQuery.trim().toLowerCase();
      if (normalized !== cachedQuery) {
        cachedQuery = normalized;
        historyCache.clear();
      }

      const matches: ConversationFindMatch[] = [];
      const matchesByMessage = new Map<string, ConversationFindRange[]>();
      let cacheHits = 0;
      let cacheMisses = 0;

      if (!normalized) {
        return {
          query: rawQuery,
          matches,
          matchesByMessage,
          cacheHits,
          cacheMisses,
        };
      }

      for (const msg of messages) {
        const rawContent = msg.content ?? "";
        let ranges: ConversationFindRange[];

        if (!msg.streaming) {
          const entry = historyCache.get(msg.id);
          if (entry && entry.content === rawContent) {
            ranges = entry.ranges;
            cacheHits += 1;
          } else {
            const plain = resolveSearchableMessageText(msg);
            ranges = findRangesInContent(plain, normalized);
            historyCache.set(msg.id, { content: rawContent, ranges });
            cacheMisses += 1;
          }
        } else {
          const plain = resolveSearchableMessageText(msg);
          ranges = findRangesInContent(plain, normalized);
          cacheMisses += 1;
        }

        if (ranges.length > 0) {
          matchesByMessage.set(msg.id, ranges);
          for (let idx = 0; idx < ranges.length; idx += 1) {
            const r = ranges[idx];
            matches.push({
              messageId: msg.id,
              matchIdx: idx,
              start: r.start,
              end: r.end,
            });
          }
        }
      }

      return {
        query: rawQuery,
        matches,
        matchesByMessage,
        cacheHits,
        cacheMisses,
      };
    },
    clear() {
      cachedQuery = "";
      historyCache.clear();
    },
  };
}

/**
 * Re-anchors the active match index across streaming updates using `(messageId, matchIdx)`
 * so appending tokens to the tail never hijacks the user's current find highlight.
 */
export function reanchorFindCursor(
  matches: readonly ConversationFindMatch[],
  anchor: { messageId: string; matchIdx: number } | null,
  fallbackIndex: number,
): number {
  if (matches.length === 0) return -1;
  if (anchor) {
    const exact = matches.findIndex(
      (m) => m.messageId === anchor.messageId && m.matchIdx === anchor.matchIdx,
    );
    if (exact >= 0) return exact;
  }
  if (fallbackIndex >= 0 && fallbackIndex < matches.length) {
    return fallbackIndex;
  }
  return 0;
}
