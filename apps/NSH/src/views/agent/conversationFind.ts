/**
 * conversationFind — Partitioned history/tail search cache & drift-proof match re-anchoring
 * for in-page `⌘F` conversation search (`ZC-33`).
 *
 * - Produces UTF-16 `TextMatchRange` (`{ start, end }`) directly compatible with NSH
 *   `<TextView searchMatches={...} currentSearchMatch={...} />` and `TextViewRef.revealRange`.
 * - Partitions messages into settled **history** (cached by `messageId + content identity + query`)
 *   and live **tail** (streaming messages always scanned fresh), yielding 100% history cache hit
 *   rate across rapid streaming delta appends.
 * - Anchors the active match by `(messageId, matchIndexInMessage)` so appending streaming text
 *   or earlier history never causes the user's selected match to jump/drift.
 */

export interface FindableMessage {
  id: string;
  content: string;
  thinking?: string | null;
  streaming?: boolean;
}

/** UTF-16 range directly assignable to NSH `TextViewRange`. */
export interface TextMatchRange {
  start: number;
  end: number;
}

export interface ConversationFindMatch {
  messageId: string;
  messageIndex: number;
  matchIndexInMessage: number;
  globalIndex: number;
  start: number;
  end: number;
}

export interface ConversationFindAnchor {
  messageId: string;
  matchIndexInMessage: number;
}

export interface ConversationFindSnapshot {
  query: string;
  matches: ConversationFindMatch[];
  matchesByMessageId: Map<string, TextMatchRange[]>;
  totalMatches: number;
  /** 0-based active match index across all messages, or `-1` when no matches exist. */
  activeGlobalIndex: number;
  activeMatch: ConversationFindMatch | null;
  historyCacheHits: number;
  historyCacheMisses: number;
}

export interface ConversationFindEngineStats {
  historyCacheHits: number;
  historyCacheMisses: number;
  cachedHistoryEntries: number;
}

export interface ConversationFindEngine {
  search(
    messages: readonly FindableMessage[],
    query: string,
    anchor?: ConversationFindAnchor | null,
  ): ConversationFindSnapshot;
  next(snapshot: ConversationFindSnapshot): ConversationFindSnapshot;
  prev(snapshot: ConversationFindSnapshot): ConversationFindSnapshot;
  clearCache(): void;
  getStats(): ConversationFindEngineStats;
}

/**
 * Case-insensitive non-overlapping UTF-16 range finder matching `<TextView searchMatches />`.
 */
export function findTextRangesInContent(content: string, query: string): TextMatchRange[] {
  const q = query.trim();
  if (!content || !q) return [];
  const haystack = content.toLowerCase();
  const needle = q.toLowerCase();
  const needleLen = needle.length;
  if (needleLen === 0) return [];

  const ranges: TextMatchRange[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needleLen) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx < 0) break;
    ranges.push({ start: idx, end: idx + needleLen });
    cursor = idx + needleLen;
  }
  return ranges;
}

/**
 * Resolves the new global match index while preserving the user's `(messageId, matchIndexInMessage)`
 * anchor across live streaming updates.
 */
export function resolveAnchoredMatchIndex(
  matches: readonly ConversationFindMatch[],
  anchor?: ConversationFindAnchor | null,
  fallbackIndex = 0,
): number {
  if (matches.length === 0) return -1;
  if (anchor) {
    const exact = matches.findIndex(
      (m) =>
        m.messageId === anchor.messageId &&
        m.matchIndexInMessage === anchor.matchIndexInMessage,
    );
    if (exact >= 0) return exact;

    const sameMessage = matches.findIndex((m) => m.messageId === anchor.messageId);
    if (sameMessage >= 0) return sameMessage;
  }
  if (fallbackIndex >= 0 && fallbackIndex < matches.length) {
    return fallbackIndex;
  }
  return 0;
}

interface HistoryCacheRecord {
  content: string;
  ranges: TextMatchRange[];
}

export function createConversationFindEngine(): ConversationFindEngine {
  let cachedQueryLower = "";
  const historyCache = new Map<string, HistoryCacheRecord>();
  let totalHits = 0;
  let totalMisses = 0;

  const shiftSnapshot = (
    snapshot: ConversationFindSnapshot,
    delta: 1 | -1,
  ): ConversationFindSnapshot => {
    const total = snapshot.totalMatches;
    if (total <= 0) return snapshot;
    const current = snapshot.activeGlobalIndex >= 0 ? snapshot.activeGlobalIndex : 0;
    const nextIdx = (current + delta + total) % total;
    return {
      ...snapshot,
      activeGlobalIndex: nextIdx,
      activeMatch: snapshot.matches[nextIdx] ?? null,
    };
  };

  return {
    search(
      messages: readonly FindableMessage[],
      query: string,
      anchor?: ConversationFindAnchor | null,
    ): ConversationFindSnapshot {
      const normalizedQuery = query.trim();
      const queryLower = normalizedQuery.toLowerCase();

      if (queryLower !== cachedQueryLower) {
        historyCache.clear();
        cachedQueryLower = queryLower;
      }

      const matches: ConversationFindMatch[] = [];
      const matchesByMessageId = new Map<string, TextMatchRange[]>();

      if (!queryLower) {
        return {
          query: normalizedQuery,
          matches,
          matchesByMessageId,
          totalMatches: 0,
          activeGlobalIndex: -1,
          activeMatch: null,
          historyCacheHits: totalHits,
          historyCacheMisses: totalMisses,
        };
      }

      for (let msgIdx = 0; msgIdx < messages.length; msgIdx += 1) {
        const msg = messages[msgIdx];
        const content = msg.content ?? "";
        let ranges: TextMatchRange[];

        if (msg.streaming) {
          // Tail partition: always scan live streaming message without polluting history cache.
          ranges = findTextRangesInContent(content, normalizedQuery);
        } else {
          // History partition: cache hit if settled message content is unchanged.
          const cached = historyCache.get(msg.id);
          if (cached && cached.content === content) {
            totalHits += 1;
            ranges = cached.ranges;
          } else {
            totalMisses += 1;
            ranges = findTextRangesInContent(content, normalizedQuery);
            historyCache.set(msg.id, { content, ranges });
          }
        }

        if (ranges.length > 0) {
          matchesByMessageId.set(msg.id, ranges);
          for (let i = 0; i < ranges.length; i += 1) {
            const range = ranges[i];
            matches.push({
              messageId: msg.id,
              messageIndex: msgIdx,
              matchIndexInMessage: i,
              globalIndex: matches.length,
              start: range.start,
              end: range.end,
            });
          }
        }
      }

      const activeGlobalIndex = resolveAnchoredMatchIndex(matches, anchor, 0);
      return {
        query: normalizedQuery,
        matches,
        matchesByMessageId,
        totalMatches: matches.length,
        activeGlobalIndex,
        activeMatch: activeGlobalIndex >= 0 ? matches[activeGlobalIndex] ?? null : null,
        historyCacheHits: totalHits,
        historyCacheMisses: totalMisses,
      };
    },
    next(snapshot: ConversationFindSnapshot): ConversationFindSnapshot {
      return shiftSnapshot(snapshot, 1);
    },
    prev(snapshot: ConversationFindSnapshot): ConversationFindSnapshot {
      return shiftSnapshot(snapshot, -1);
    },
    clearCache() {
      historyCache.clear();
      cachedQueryLower = "";
      totalHits = 0;
      totalMisses = 0;
    },
    getStats(): ConversationFindEngineStats {
      return {
        historyCacheHits: totalHits,
        historyCacheMisses: totalMisses,
        cachedHistoryEntries: historyCache.size,
      };
    },
  };
}
