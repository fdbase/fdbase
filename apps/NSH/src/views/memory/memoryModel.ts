/**
 * Pure TypeScript MemoryHub domain engine (zero UI / NSH runtime dependencies).
 * Implements ADR-0006 token budgeting, topic hierarchy, filtering/sorting,
 * MEMORY.md Markdown projection, line-level LCS diffing, tag helpers,
 * and hardened `fdb://` URI navigation resolution.
 */
import type { MemoryEntry, MemoryTier, RouteParams, WorkbenchRoute } from "../../lib/types";

export const DEFAULT_HOT_TOKEN_CAP = 1200;
export const DEFAULT_INDEX_TOKEN_CAP = 800;
export const UNCATEGORIZED_TOPIC = "__uncategorized__";

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/g;

/**
 * Estimates token count using the ADR-0006 CJK-friendly heuristic:
 * - CJK characters (`U+3400..U+9FFF`, `U+F900..U+FAFF`): `1 / 1.5` tokens per char
 * - Non-CJK characters: `1 / 4` tokens per char
 * - Empty / whitespace-only strings return `0`; non-empty strings return at least `1`.
 */
export function estimateTextTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjkCount = trimmed.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount / 1.5 + nonCjkCount / 4));
}

/**
 * Returns `entry.token_estimate` when it is a valid non-negative finite number,
 * otherwise falls back to `estimateTextTokens(entry.content)`.
 */
export function estimateEntryTokens(
  entry: Pick<MemoryEntry, "content" | "token_estimate">,
): number {
  if (
    typeof entry.token_estimate === "number" &&
    Number.isFinite(entry.token_estimate) &&
    entry.token_estimate >= 0
  ) {
    return entry.token_estimate;
  }
  return estimateTextTokens(entry.content);
}

/* ── Hot-Layer Token Budget ───────────────────────────────────────────── */

export type HotBudgetStatus = "healthy" | "warning" | "over_soft" | "over_hard";

export interface HotBudgetEntry {
  entry: MemoryEntry;
  tokens: number;
}

export interface HotBudgetSummary {
  hotUsed: number;
  hotCap: number;
  hotHardCap: number;
  indexCap: number;
  hotRatio: number;
  status: HotBudgetStatus;
  hotCount: number;
  coldCount: number;
  pinnedCount: number;
  totalCount: number;
  topHotEntries: HotBudgetEntry[];
}

export function computeHotBudget(
  entries: readonly MemoryEntry[],
  hotCap = DEFAULT_HOT_TOKEN_CAP,
  indexCap = DEFAULT_INDEX_TOKEN_CAP,
): HotBudgetSummary {
  const hotHardCap = hotCap * 2;
  let hotUsed = 0;
  let hotCount = 0;
  let coldCount = 0;
  let pinnedCount = 0;
  const hotItems: HotBudgetEntry[] = [];

  for (const entry of entries) {
    if (entry.pinned) {
      pinnedCount += 1;
    }
    const tier: MemoryTier = entry.tier ?? "cold_note";
    if (tier === "hot_index") {
      const tokens = estimateEntryTokens(entry);
      hotUsed += tokens;
      hotCount += 1;
      hotItems.push({ entry, tokens });
    } else {
      coldCount += 1;
    }
  }

  const hotRatio = hotCap > 0 ? hotUsed / hotCap : hotUsed > 0 ? 1 : 0;

  let status: HotBudgetStatus = "healthy";
  if (hotUsed > hotHardCap) {
    status = "over_hard";
  } else if (hotUsed > hotCap) {
    status = "over_soft";
  } else if (hotCap > 0 && hotUsed >= Math.floor(hotCap * 0.9)) {
    status = "warning";
  }

  hotItems.sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    const dateDiff = b.entry.updated_at.localeCompare(a.entry.updated_at);
    if (dateDiff !== 0) return dateDiff;
    return a.entry.id.localeCompare(b.entry.id);
  });

  return {
    hotUsed,
    hotCap,
    hotHardCap,
    indexCap,
    hotRatio,
    status,
    hotCount,
    coldCount,
    pinnedCount,
    totalCount: entries.length,
    topHotEntries: hotItems.slice(0, 5),
  };
}

/* ── Topic Hierarchy Tree ─────────────────────────────────────────────── */

export interface TopicTreeNode {
  path: string;
  label: string;
  total: number;
  hotCount: number;
  coldCount: number;
}

export interface TopicTreeGroup {
  root: string;
  label: string;
  total: number;
  hotCount: number;
  coldCount: number;
  children: TopicTreeNode[];
}

export interface TopicTreeResult {
  groups: TopicTreeGroup[];
  uncategorizedCount: number;
  totalTopics: number;
  allPaths: string[];
}

function normalizeTopicPath(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/");
}

export function buildTopicTree(entries: readonly MemoryEntry[]): TopicTreeResult {
  let uncategorizedCount = 0;
  const groupMap = new Map<
    string,
    {
      root: string;
      total: number;
      hotCount: number;
      coldCount: number;
      nodes: Map<string, TopicTreeNode>;
    }
  >();
  const pathSet = new Set<string>();

  for (const entry of entries) {
    const normalized = normalizeTopicPath(entry.topic_path);
    if (!normalized) {
      uncategorizedCount += 1;
      continue;
    }

    pathSet.add(normalized);
    const isHot = (entry.tier ?? "cold_note") === "hot_index";
    const slashIdx = normalized.indexOf("/");
    const root = slashIdx >= 0 ? normalized.slice(0, slashIdx) : normalized;
    const leafLabel = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;

    let group = groupMap.get(root);
    if (!group) {
      group = { root, total: 0, hotCount: 0, coldCount: 0, nodes: new Map() };
      groupMap.set(root, group);
    }
    group.total += 1;
    if (isHot) {
      group.hotCount += 1;
    } else {
      group.coldCount += 1;
    }

    let node = group.nodes.get(normalized);
    if (!node) {
      node = {
        path: normalized,
        label: leafLabel,
        total: 0,
        hotCount: 0,
        coldCount: 0,
      };
      group.nodes.set(normalized, node);
    }
    node.total += 1;
    if (isHot) {
      node.hotCount += 1;
    } else {
      node.coldCount += 1;
    }
  }

  const groups: TopicTreeGroup[] = Array.from(groupMap.values())
    .map((g) => {
      const children = Array.from(g.nodes.values()).sort((a, b) => {
        if (b.total !== a.total) return b.total - a.total;
        return a.path.localeCompare(b.path);
      });
      return {
        root: g.root,
        label: g.root,
        total: g.total,
        hotCount: g.hotCount,
        coldCount: g.coldCount,
        children,
      };
    })
    .sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      return a.root.localeCompare(b.root);
    });

  const allPaths = Array.from(pathSet).sort((a, b) => a.localeCompare(b));

  return {
    groups,
    uncategorizedCount,
    totalTopics: allPaths.length,
    allPaths,
  };
}

/* ── Filtering & Sorting ──────────────────────────────────────────────── */

export type MemorySortMode = "pinned_updated" | "updated_desc" | "tokens_desc" | "recall_score";

export interface MemoryFilterOptions {
  tier?: "all" | MemoryTier;
  category?: "all" | MemoryEntry["category"];
  topicFilter?: string | null;
  pinnedOnly?: boolean;
  query?: string;
  isRecallMode?: boolean;
  scoreById?: ReadonlyMap<string, number>;
  sortBy?: MemorySortMode;
}

export function filterAndSortMemories(
  entries: readonly MemoryEntry[],
  opts: MemoryFilterOptions = {},
): MemoryEntry[] {
  const tier = opts.tier ?? "all";
  const category = opts.category ?? "all";
  const rawTopic = opts.topicFilter ? opts.topicFilter.trim() : "";
  const topicFilter =
    rawTopic === UNCATEGORIZED_TOPIC ? UNCATEGORIZED_TOPIC : normalizeTopicPath(rawTopic);
  const pinnedOnly = Boolean(opts.pinnedOnly);
  const isRecallMode = Boolean(opts.isRecallMode);
  const query = !isRecallMode && opts.query ? opts.query.trim().toLowerCase() : "";
  const sortBy: MemorySortMode = opts.sortBy ?? "pinned_updated";
  const scoreById = opts.scoreById;

  const filtered = entries.filter((entry) => {
    const entryTier: MemoryTier = entry.tier ?? "cold_note";
    if (tier !== "all" && entryTier !== tier) return false;
    if (category !== "all" && entry.category !== category) return false;
    if (pinnedOnly && !entry.pinned) return false;

    if (topicFilter) {
      const entryTopic = normalizeTopicPath(entry.topic_path);
      if (topicFilter === UNCATEGORIZED_TOPIC) {
        if (entryTopic !== "") return false;
      } else if (entryTopic !== topicFilter && !entryTopic.startsWith(`${topicFilter}/`)) {
        return false;
      }
    }

    if (query) {
      const haystackParts = [
        entry.content,
        entry.summary_line ?? "",
        entry.topic_path ?? "",
        entry.source ?? "",
        entry.source_label ?? "",
        ...(entry.tags ?? []),
      ];
      const haystack = haystackParts.join(" ").toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });

  return filtered.sort((a, b) => {
    if (sortBy === "recall_score") {
      const hasA = scoreById?.has(a.id) ?? false;
      const hasB = scoreById?.has(b.id) ?? false;
      if (hasA !== hasB) return hasB ? 1 : -1;
      if (hasA && hasB) {
        const diff = (scoreById!.get(b.id) ?? 0) - (scoreById!.get(a.id) ?? 0);
        if (diff !== 0) return diff;
      }
      const dateDiff = b.updated_at.localeCompare(a.updated_at);
      return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
    }

    if (sortBy === "tokens_desc") {
      const tokDiff = estimateEntryTokens(b) - estimateEntryTokens(a);
      if (tokDiff !== 0) return tokDiff;
      const dateDiff = b.updated_at.localeCompare(a.updated_at);
      return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
    }

    if (sortBy === "updated_desc") {
      const dateDiff = b.updated_at.localeCompare(a.updated_at);
      return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
    }

    // Default: "pinned_updated"
    const aPinned = Boolean(a.pinned);
    const bPinned = Boolean(b.pinned);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;
    const dateDiff = b.updated_at.localeCompare(a.updated_at);
    return dateDiff !== 0 ? dateDiff : a.id.localeCompare(b.id);
  });
}

/* ── Tag Helpers ──────────────────────────────────────────────────────── */

const RESERVED_TAG_PINNED = "pinned";

export function visibleTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase() === RESERVED_TAG_PINNED) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function parseTagsInput(raw: string): string[] {
  if (!raw) return [];
  return visibleTags(raw.split(/[,，]/));
}

export function formatTagsInput(tags?: readonly string[]): string {
  return visibleTags(tags).join(", ");
}

/* ── ADR-0006 MEMORY.md Markdown Projection ───────────────────────────── */

type CompatMemoryEntry = MemoryEntry & {
  redaction_count?: number;
};

const CATEGORY_ORDER: readonly MemoryEntry["category"][] = [
  "decision",
  "fact",
  "preference",
  "procedure",
  "episode",
];

function formatSourceMarkdown(entry: MemoryEntry): string {
  const uri = entry.source_uri?.trim() || (entry.source?.trim().startsWith("fdb://") ? entry.source.trim() : "");
  const label = entry.source_label?.trim() || entry.source?.trim() || uri;
  if (uri && label) {
    return `[${label}](${uri})`;
  }
  if (label) {
    return `\`${label}\``;
  }
  return "";
}

export function renderEntryMarkdown(entry: MemoryEntry): string {
  const compat = entry as CompatMemoryEntry;
  const tier: MemoryTier = entry.tier ?? "cold_note";
  const rev = entry.version_rev ?? 1;
  const tokens = estimateEntryTokens(entry);
  const topic = normalizeTopicPath(entry.topic_path);
  const tags = visibleTags(entry.tags);
  const sourceMd = formatSourceMarkdown(entry);

  const metaParts: string[] = [`\`${tier}\``, `\`${entry.category}\``, `v${rev}`, `~${tokens} tok`];
  if (entry.pinned) {
    metaParts.unshift("pinned");
  }
  if (topic) {
    metaParts.push(`topic:\`${topic}\``);
  }
  if (typeof compat.redaction_count === "number" && compat.redaction_count > 0) {
    metaParts.push(`redacted:${compat.redaction_count}`);
  }
  if (tags.length > 0) {
    metaParts.push(tags.map((tag) => `#${tag}`).join(" "));
  }
  if (sourceMd) {
    metaParts.push(`source:${sourceMd}`);
  }

  const bodyLines = entry.content.trim().split(/\r?\n/);
  const firstLine = bodyLines[0] ?? "";
  const summaryPrefix =
    entry.summary_line && entry.summary_line.trim() && entry.summary_line.trim() !== firstLine
      ? `**${entry.summary_line.trim()}** — `
      : "";

  const lines: string[] = [`- ${summaryPrefix}${firstLine} (${metaParts.join(" · ")})`];
  for (let i = 1; i < bodyLines.length; i += 1) {
    lines.push(`  ${bodyLines[i]}`);
  }
  return lines.join("\n");
}

export function renderEntriesMarkdown(entries: readonly MemoryEntry[]): string {
  if (entries.length === 0) {
    return "_No memory entries._";
  }

  const grouped = new Map<string, MemoryEntry[]>();
  for (const entry of entries) {
    const topic = normalizeTopicPath(entry.topic_path) || "uncategorized";
    const list = grouped.get(topic);
    if (list) {
      list.push(entry);
    } else {
      grouped.set(topic, [entry]);
    }
  }

  const topics = Array.from(grouped.keys()).sort((a, b) => {
    if (a === "uncategorized") return 1;
    if (b === "uncategorized") return -1;
    return a.localeCompare(b);
  });

  const sections: string[] = [];
  for (const topic of topics) {
    const items = filterAndSortMemories(grouped.get(topic) ?? [], { sortBy: "pinned_updated" });
    const renderedItems = items.map((item) => renderEntryMarkdown(item)).join("\n");
    sections.push(`## ${topic}\n\n${renderedItems}`);
  }
  return sections.join("\n\n");
}

export function renderHotMemoryMarkdown(
  entries: readonly MemoryEntry[],
  opts?: { hotCap?: number; strategySlug?: string },
): string {
  const hotCap = opts?.hotCap ?? DEFAULT_HOT_TOKEN_CAP;
  const budget = computeHotBudget(entries, hotCap);
  const hotEntries = filterAndSortMemories(entries, {
    tier: "hot_index",
    sortBy: "pinned_updated",
  });

  const headerLines: string[] = [
    "# MEMORY.md",
    "",
    `> Hot Index: ${budget.hotUsed} / ${budget.hotCap} tok (${budget.status}) · Entries: ${budget.hotCount} hot / ${budget.coldCount} cold · Pinned: ${budget.pinnedCount}`,
  ];
  if (opts?.strategySlug) {
    headerLines.push(`> Strategy: \`${opts.strategySlug}\``);
  }

  if (hotEntries.length === 0) {
    headerLines.push("", "_No hot-index memory entries._");
    return headerLines.join("\n");
  }

  const byCategory = new Map<MemoryEntry["category"], MemoryEntry[]>();
  for (const entry of hotEntries) {
    const list = byCategory.get(entry.category);
    if (list) {
      list.push(entry);
    } else {
      byCategory.set(entry.category, [entry]);
    }
  }

  const orderedCategories: MemoryEntry["category"][] = [
    ...CATEGORY_ORDER.filter((cat) => byCategory.has(cat)),
    ...Array.from(byCategory.keys()).filter((cat) => !CATEGORY_ORDER.includes(cat)),
  ];

  const bodySections: string[] = [];
  for (const cat of orderedCategories) {
    const items = byCategory.get(cat) ?? [];
    bodySections.push(`## ${cat}\n\n${items.map((item) => renderEntryMarkdown(item)).join("\n")}`);
  }

  return `${headerLines.join("\n")}\n\n${bodySections.join("\n\n")}`;
}

/* ── Deterministic Line-Level LCS Diff ────────────────────────────────── */

export interface DiffLine {
  type: "same" | "added" | "removed";
  text: string;
}

const MAX_LCS_CELLS = 250_000;

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  if (oldLines.length === 0 && newLines.length === 0) return [];
  if (oldLines.length === 0) {
    return newLines.map((text) => ({ type: "added", text }));
  }
  if (newLines.length === 0) {
    return oldLines.map((text) => ({ type: "removed", text }));
  }

  // Trim identical prefix and suffix to keep DP small even on large files
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const prefix: DiffLine[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    prefix.push({ type: "same", text: oldLines[i] });
  }

  const suffix: DiffLine[] = [];
  for (let i = oldLines.length - suffixLen; i < oldLines.length; i += 1) {
    suffix.push({ type: "same", text: oldLines[i] });
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (midOld.length === 0 && midNew.length === 0) {
    return [...prefix, ...suffix];
  }
  if (midOld.length === 0) {
    return [...prefix, ...midNew.map((text): DiffLine => ({ type: "added", text })), ...suffix];
  }
  if (midNew.length === 0) {
    return [...prefix, ...midOld.map((text): DiffLine => ({ type: "removed", text })), ...suffix];
  }

  // Safe fallback for extremely large diffs to prevent quadratic blowup
  if (midOld.length * midNew.length > MAX_LCS_CELLS) {
    return [
      ...prefix,
      ...midOld.map((text): DiffLine => ({ type: "removed", text })),
      ...midNew.map((text): DiffLine => ({ type: "added", text })),
      ...suffix,
    ];
  }

  const m = midOld.length;
  const n = midNew.length;
  const cols = n + 1;
  const dp = new Uint32Array((m + 1) * cols);

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midOld[i] === midNew[j]) {
        dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
      } else {
        const down = dp[(i + 1) * cols + j];
        const right = dp[i * cols + (j + 1)];
        dp[i * cols + j] = down >= right ? down : right;
      }
    }
  }

  const middle: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midOld[i] === midNew[j]) {
      middle.push({ type: "same", text: midOld[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      middle.push({ type: "removed", text: midOld[i] });
      i += 1;
    } else {
      middle.push({ type: "added", text: midNew[j] });
      j += 1;
    }
  }
  while (i < m) {
    middle.push({ type: "removed", text: midOld[i] });
    i += 1;
  }
  while (j < n) {
    middle.push({ type: "added", text: midNew[j] });
    j += 1;
  }

  return [...prefix, ...middle, ...suffix];
}

/* ── Hardened `fdb://` URI Navigation Resolver ────────────────────────── */

const UNSAFE_URI_CHARS_RE = /[\x00-\x20\x7f-\x9f\\<>"';`]/;

function mapFdbResource(
  provider: string,
  kind: string,
  id: string,
  anchor?: string,
): { route: WorkbenchRoute; params: RouteParams } | "manual" | null {
  const p = provider.toLowerCase();
  const k = kind.toLowerCase();
  const cleanId = id.replace(/^\/+|\/+$/g, "");
  if (!cleanId) return null;

  const cleanAnchor = anchor?.trim() ? anchor.trim() : undefined;

  if (p === "manual" || k === "manual") return "manual";

  if (p === "tables" || p === "table" || k === "table" || k === "record") {
    const tableId = cleanId.split("/")[0];
    if (!tableId) return null;
    return {
      route: "tables",
      params: { tableId, ...(cleanAnchor ? { anchor: cleanAnchor } : {}) },
    };
  }

  if (p === "files" || p === "file" || k === "file") {
    return {
      route: "files",
      params: { fileId: cleanId, ...(cleanAnchor ? { anchor: cleanAnchor } : {}) },
    };
  }

  if (
    p === "conversations" ||
    p === "conversation" ||
    p === "agent" ||
    p === "chat" ||
    k === "conversation" ||
    k === "chat"
  ) {
    return {
      route: "agent",
      params: { conversationId: cleanId, ...(cleanAnchor ? { anchor: cleanAnchor } : {}) },
    };
  }

  if (p === "memory" || k === "memory") {
    return {
      route: "memory",
      params: cleanAnchor ? { anchor: cleanAnchor } : {},
    };
  }

  if (
    p === "pages" ||
    p === "kb" ||
    p === "docs" ||
    p === "doc" ||
    k === "doc" ||
    k === "page" ||
    k === "document"
  ) {
    return {
      route: "pages",
      params: { pageId: cleanId, ...(cleanAnchor ? { anchor: cleanAnchor } : {}) },
    };
  }

  return null;
}

export function resolveFdbUriNavigation(
  rawUri: string,
  validateDeepLink?: (uri: string) => unknown,
): { route: WorkbenchRoute; params: RouteParams } | "manual" | null {
  const trimmed = rawUri.trim();
  if (!trimmed.startsWith("fdb://")) return null;
  if (UNSAFE_URI_CHARS_RE.test(trimmed)) return null;

  const lower = trimmed.toLowerCase();
  if (
    lower.includes("%2e") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    lower.includes("..")
  ) {
    return null;
  }

  if (validateDeepLink) {
    try {
      const verdict = validateDeepLink(trimmed) as
        | {
            valid?: boolean;
            kind?: string;
            parsed?: {
              resource?: {
                provider?: string;
                kind?: string;
                id?: string;
                anchor?: string | null;
              };
            };
          }
        | null
        | undefined;
      if (verdict?.valid) {
        if (verdict.kind === "pair") {
          return { route: "settings", params: { settingsSection: "servers" } };
        }
        const res = verdict.parsed?.resource;
        if (res?.provider && res?.kind && res?.id) {
          const mapped = mapFdbResource(res.provider, res.kind, res.id, res.anchor ?? undefined);
          if (mapped) return mapped;
        }
      }
    } catch {
      // Fallback to structural fdb:// parsing if validator throws or rejects 3-segment legacy URIs
    }
  }

  const withoutScheme = trimmed.slice("fdb://".length);
  const [beforeHash, anchorPart] = withoutScheme.split("#", 2);
  const [pathPart] = beforeHash.split("?", 2);
  const segs = pathPart.split("/").filter(Boolean);
  if (segs.length === 0) return null;
  if (segs.some((seg) => seg === "." || seg === "..")) return null;

  if (segs[0].toLowerCase() === "pair") {
    return { route: "settings", params: { settingsSection: "servers" } };
  }
  if (segs.length >= 4) {
    return mapFdbResource(segs[1], segs[2], segs.slice(3).join("/"), anchorPart);
  }
  if (segs.length === 3) {
    return mapFdbResource(segs[1], segs[1], segs[2], anchorPart);
  }
  return null;
}
