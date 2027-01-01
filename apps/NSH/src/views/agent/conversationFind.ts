/**
 * Partitioned in-conversation search index (`⌘F`) with immutable history cache
 * and drift-safe `(messageId, matchIdx)` re-anchoring for NSH `TextView.searchMatches` (ZC-33).
 */
import type { ChatMessage } from "../../lib/types";

export interface ConversationFindRange {
  start: number;
  end: number;
}

export interface ConversationFindMatch {
  messageId: string;
  /** Zero-based match index inside `messageId` (used for drift-safe re-anchoring). */
  matchIdx: number;
  /** UTF-16 character offsets within `message.content`. */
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
 * - Settled (non-streaming) messages are cached by `(message.id, content.length, content)` so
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
        const content = msg.content ?? "";
        let ranges: ConversationFindRange[];

        if (!msg.streaming) {
          const entry = historyCache.get(msg.id);
          if (entry && entry.content === content) {
            ranges = entry.ranges;
            cacheHits += 1;
          } else {
            ranges = findRangesInContent(content, normalized);
            historyCache.set(msg.id, { content, ranges });
            cacheMisses += 1;
          }
        } else {
          ranges = findRangesInContent(content, normalized);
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
