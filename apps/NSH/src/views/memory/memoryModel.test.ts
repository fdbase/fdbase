/**
 * Unit tests for MemoryHub pure TypeScript domain engine (`memoryModel.ts`).
 */
import { describe, expect, test } from "nsh/test";
import type { MemoryEntry } from "../../lib/types";
import {
  buildTopicTree,
  computeHotBudget,
  computeLineDiff,
  DEFAULT_HOT_TOKEN_CAP,
  DEFAULT_INDEX_TOKEN_CAP,
  estimateEntryTokens,
  estimateTextTokens,
  filterAndSortMemories,
  formatTagsInput,
  parseTagsInput,
  renderEntriesMarkdown,
  renderEntryMarkdown,
  renderHotMemoryMarkdown,
  resolveFdbUriNavigation,
  UNCATEGORIZED_TOPIC,
  visibleTags,
} from "./memoryModel";

function makeEntry(overrides: Partial<MemoryEntry> & { id: string }): MemoryEntry {
  return {
    space_id: "sp-1",
    category: "fact",
    tier: "cold_note",
    content: "Default memory content",
    updated_at: "2027-01-01T10:00:00Z",
    ...overrides,
  };
}

describe("1 & 2. Constants and ADR-0006 CJK-friendly token estimation", () => {
  test("exports expected default budget constants and uncategorized sentinel", () => {
    expect(DEFAULT_HOT_TOKEN_CAP).toBe(1200);
    expect(DEFAULT_INDEX_TOKEN_CAP).toBe(800);
    expect(UNCATEGORIZED_TOPIC).toBe("__uncategorized__");
  });

  test("estimates empty, pure ASCII, pure CJK, and mixed text tokens accurately", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("   \n\t  ")).toBe(0);
    expect(estimateTextTokens("a")).toBe(1);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);
    // 3 CJK chars -> 3 / 1.5 = 2
    expect(estimateTextTokens("数据库")).toBe(2);
    // 4 CJK chars -> ceil(4 / 1.5) = ceil(2.666) = 3
    expect(estimateTextTokens("数据库表")).toBe(3);
    // Mixed: 3 CJK (2.0) + 4 ASCII (1.0) = 3
    expect(estimateTextTokens("数据库test")).toBe(3);
    // Mixed: 3 CJK (2.0) + 5 ASCII (1.25) = ceil(3.25) = 4
    expect(estimateTextTokens("数据库tests")).toBe(4);
  });

  test("prefers explicit non-negative token_estimate and falls back otherwise", () => {
    expect(estimateEntryTokens({ content: "ignored", token_estimate: 0 })).toBe(0);
    expect(estimateEntryTokens({ content: "ignored", token_estimate: 42 })).toBe(42);
    expect(estimateEntryTokens({ content: "数据库", token_estimate: -5 })).toBe(2);
    expect(estimateEntryTokens({ content: "数据库", token_estimate: undefined })).toBe(2);
  });
});

describe("3. computeHotBudget", () => {
  test("computes healthy, warning, over_soft, and over_hard statuses", () => {
    const healthy = computeHotBudget(
      [
        makeEntry({ id: "h1", tier: "hot_index", token_estimate: 500, pinned: true }),
        makeEntry({ id: "c1", tier: "cold_note", token_estimate: 900 }),
      ],
      1000,
    );
    expect(healthy.hotUsed).toBe(500);
    expect(healthy.hotCap).toBe(1000);
    expect(healthy.hotHardCap).toBe(2000);
    expect(healthy.indexCap).toBe(DEFAULT_INDEX_TOKEN_CAP);
    expect(healthy.hotRatio).toBe(0.5);
    expect(healthy.status).toBe("healthy");
    expect(healthy.hotCount).toBe(1);
    expect(healthy.coldCount).toBe(1);
    expect(healthy.pinnedCount).toBe(1);
    expect(healthy.totalCount).toBe(2);

    const warning = computeHotBudget(
      [makeEntry({ id: "h1", tier: "hot_index", token_estimate: 900 })],
      1000,
    );
    expect(warning.status).toBe("warning");

    const overSoft = computeHotBudget(
      [makeEntry({ id: "h1", tier: "hot_index", token_estimate: 1001 })],
      1000,
    );
    expect(overSoft.status).toBe("over_soft");

    const exactHardBoundary = computeHotBudget(
      [makeEntry({ id: "h1", tier: "hot_index", token_estimate: 2000 })],
      1000,
    );
    expect(exactHardBoundary.status).toBe("over_soft");

    const overHard = computeHotBudget(
      [makeEntry({ id: "h1", tier: "hot_index", token_estimate: 2001 })],
      1000,
    );
    expect(overHard.status).toBe("over_hard");
  });

  test("returns top 5 hot_index entries sorted by tokens descending", () => {
    const entries = [
      makeEntry({ id: "h1", tier: "hot_index", token_estimate: 50 }),
      makeEntry({ id: "h2", tier: "hot_index", token_estimate: 300 }),
      makeEntry({ id: "h3", tier: "hot_index", token_estimate: 150 }),
      makeEntry({ id: "h4", tier: "hot_index", token_estimate: 400 }),
      makeEntry({ id: "h5", tier: "hot_index", token_estimate: 250 }),
      makeEntry({ id: "h6", tier: "hot_index", token_estimate: 100 }),
      makeEntry({ id: "c1", tier: "cold_note", token_estimate: 9999 }),
    ];
    const summary = computeHotBudget(entries);
    expect(summary.topHotEntries.map((item) => item.entry.id)).toEqual([
      "h4",
      "h2",
      "h5",
      "h3",
      "h6",
    ]);
    expect(summary.topHotEntries.map((item) => item.tokens)).toEqual([400, 300, 250, 150, 100]);
  });
});

describe("4. buildTopicTree", () => {
  test("groups nested and single-segment topic_paths with deterministic counts and sorting", () => {
    const entries = [
      makeEntry({ id: "1", tier: "hot_index", topic_path: "decisions/desktop" }),
      makeEntry({ id: "2", tier: "cold_note", topic_path: "decisions/desktop" }),
      makeEntry({ id: "3", tier: "cold_note", topic_path: "decisions/api" }),
      makeEntry({ id: "4", tier: "hot_index", topic_path: "infra" }),
      makeEntry({ id: "5", tier: "cold_note", topic_path: "/alpha/sub/" }),
      makeEntry({ id: "6", tier: "cold_note", topic_path: "" }),
      makeEntry({ id: "7", tier: "hot_index", topic_path: undefined }),
    ];

    const tree = buildTopicTree(entries);
    expect(tree.uncategorizedCount).toBe(2);
    expect(tree.totalTopics).toBe(4);
    expect(tree.allPaths).toEqual([
      "alpha/sub",
      "decisions/api",
      "decisions/desktop",
      "infra",
    ]);

    // decisions has 3 entries; alpha and infra have 1 each -> alpha before infra alphabetically
    expect(tree.groups.map((g) => g.root)).toEqual(["decisions", "alpha", "infra"]);
    expect(tree.groups[0]).toMatchObject({
      root: "decisions",
      total: 3,
      hotCount: 1,
      coldCount: 2,
    });
    expect(tree.groups[0].children).toEqual([
      { path: "decisions/desktop", label: "desktop", total: 2, hotCount: 1, coldCount: 1 },
      { path: "decisions/api", label: "api", total: 1, hotCount: 0, coldCount: 1 },
    ]);

    // Single-segment topic "infra" is both group and leaf
    expect(tree.groups[2]).toEqual({
      root: "infra",
      label: "infra",
      total: 1,
      hotCount: 1,
      coldCount: 0,
      children: [{ path: "infra", label: "infra", total: 1, hotCount: 1, coldCount: 0 }],
    });
  });
});

describe("5. filterAndSortMemories", () => {
  const sample: MemoryEntry[] = [
    makeEntry({
      id: "e1",
      tier: "hot_index",
      category: "decision",
      topic_path: "decisions/desktop",
      content: "Use NSH native bridge",
      summary_line: "Desktop IPC decision",
      tags: ["arch", "pinned"],
      pinned: true,
      token_estimate: 120,
      updated_at: "2027-01-01T08:00:00Z",
    }),
    makeEntry({
      id: "e2",
      tier: "cold_note",
      category: "fact",
      topic_path: "decisions/api",
      content: "PG17 runs locally",
      source_label: "Local Runtime Doc",
      tags: ["db"],
      pinned: false,
      token_estimate: 300,
      updated_at: "2027-01-02T09:00:00Z",
    }),
    makeEntry({
      id: "e3",
      tier: "hot_index",
      category: "preference",
      topic_path: "",
      content: "Prefer concise replies",
      pinned: false,
      token_estimate: 40,
      updated_at: "2027-01-03T10:00:00Z",
    }),
  ];

  test("filters by tier, category, pinnedOnly, topic subtree, uncategorized, and query", () => {
    expect(
      filterAndSortMemories(sample, { topicFilter: "decisions" }).map((e) => e.id),
    ).toEqual(["e1", "e2"]);

    expect(
      filterAndSortMemories(sample, { topicFilter: "decisions/api" }).map((e) => e.id),
    ).toEqual(["e2"]);

    expect(
      filterAndSortMemories(sample, { topicFilter: UNCATEGORIZED_TOPIC }).map((e) => e.id),
    ).toEqual(["e3"]);

    expect(
      filterAndSortMemories(sample, { tier: "hot_index", pinnedOnly: true }).map((e) => e.id),
    ).toEqual(["e1"]);

    expect(
      filterAndSortMemories(sample, { query: "runtime doc" }).map((e) => e.id),
    ).toEqual(["e2"]);

    expect(
      filterAndSortMemories(sample, { query: "ARCH" }).map((e) => e.id),
    ).toEqual(["e1"]);

    // In recall mode, local substring query filter is bypassed
    expect(
      filterAndSortMemories(sample, { query: "nonexistent", isRecallMode: true }).length,
    ).toBe(3);
  });

  test("supports pinned_updated, updated_desc, tokens_desc, and recall_score sorting", () => {
    expect(
      filterAndSortMemories(sample, { sortBy: "pinned_updated" }).map((e) => e.id),
    ).toEqual(["e1", "e3", "e2"]);

    expect(
      filterAndSortMemories(sample, { sortBy: "updated_desc" }).map((e) => e.id),
    ).toEqual(["e3", "e2", "e1"]);

    expect(
      filterAndSortMemories(sample, { sortBy: "tokens_desc" }).map((e) => e.id),
    ).toEqual(["e2", "e1", "e3"]);

    const scores = new Map<string, number>([
      ["e2", 0.95],
      ["e3", 0.42],
    ]);
    expect(
      filterAndSortMemories(sample, { sortBy: "recall_score", scoreById: scores }).map(
        (e) => e.id,
      ),
    ).toEqual(["e2", "e3", "e1"]);
  });
});

describe("6. ADR-0006 Markdown projection", () => {
  test("renders single entry, grouped entries, and hot MEMORY.md with metadata", () => {
    const e1 = makeEntry({
      id: "m1",
      tier: "hot_index",
      category: "decision",
      topic_path: "decisions/desktop",
      summary_line: "Zero-UI domain model",
      content: "Keep memoryModel.ts pure TypeScript.",
      version_rev: 3,
      token_estimate: 25,
      pinned: true,
      tags: ["pinned", "adr-0006"],
      source_uri: "fdb://sp-1/pages/doc/adr-6",
      source_label: "ADR-0006",
    });
    const e2 = makeEntry({
      id: "m2",
      tier: "cold_note",
      category: "fact",
      topic_path: "",
      content: "Cold note entry",
      version_rev: 1,
      token_estimate: 10,
    });

    const single = renderEntryMarkdown(e1);
    expect(single).toContain("**Zero-UI domain model**");
    expect(single).toContain("v3");
    expect(single).toContain("~25 tok");
    expect(single).toContain("#adr-0006");
    expect(single).not.toContain("#pinned");
    expect(single).toContain("[ADR-0006](fdb://sp-1/pages/doc/adr-6)");

    const grouped = renderEntriesMarkdown([e2, e1]);
    expect(grouped).toContain("## decisions/desktop");
    expect(grouped).toContain("## uncategorized");
    expect(grouped.indexOf("## decisions/desktop")).toBeLessThan(
      grouped.indexOf("## uncategorized"),
    );

    const hotDoc = renderHotMemoryMarkdown([e1, e2], {
      hotCap: 1000,
      strategySlug: "adr-0006-default",
    });
    expect(hotDoc).toContain("# MEMORY.md");
    expect(hotDoc).toContain("25 / 1000 tok (healthy)");
    expect(hotDoc).toContain("`adr-0006-default`");
    expect(hotDoc).toContain("## decision");
    expect(hotDoc).toContain("Keep memoryModel.ts pure TypeScript.");
    expect(hotDoc).not.toContain("Cold note entry");
  });

  test("handles empty lists and optional redaction_count gracefully", () => {
    expect(renderEntriesMarkdown([])).toBe("_No memory entries._");
    expect(renderHotMemoryMarkdown([])).toContain("_No hot-index memory entries._");

    const withRedaction = {
      ...makeEntry({ id: "r1", content: "Sanitized secret" }),
      redaction_count: 2,
    } as MemoryEntry;
    expect(renderEntryMarkdown(withRedaction)).toContain("redacted:2");
  });
});

describe("7. computeLineDiff", () => {
  test("handles empty inputs, identical text, insertions, deletions, and multi-line LCS", () => {
    expect(computeLineDiff("", "")).toEqual([]);
    expect(computeLineDiff("", "a\nb")).toEqual([
      { type: "added", text: "a" },
      { type: "added", text: "b" },
    ]);
    expect(computeLineDiff("a\nb", "")).toEqual([
      { type: "removed", text: "a" },
      { type: "removed", text: "b" },
    ]);
    expect(computeLineDiff("a\r\nb", "a\nb")).toEqual([
      { type: "same", text: "a" },
      { type: "same", text: "b" },
    ]);

    const diff = computeLineDiff("line1\nline2\nline3\nline4", "line1\nline2b\nline3\nline5");
    expect(diff).toEqual([
      { type: "same", text: "line1" },
      { type: "removed", text: "line2" },
      { type: "added", text: "line2b" },
      { type: "same", text: "line3" },
      { type: "removed", text: "line4" },
      { type: "added", text: "line5" },
    ]);
  });

  test("falls back safely on very large diffs without throwing", () => {
    const bigOld = Array.from({ length: 600 }, (_, i) => `old-${i}`).join("\n");
    const bigNew = Array.from({ length: 600 }, (_, i) => `new-${i}`).join("\n");
    const diff = computeLineDiff(bigOld, bigNew);
    expect(diff.length).toBe(1200);
    expect(diff[0]).toEqual({ type: "removed", text: "old-0" });
    expect(diff[600]).toEqual({ type: "added", text: "new-0" });
  });
});

describe("8. Tag helpers", () => {
  test("strips reserved 'pinned' tag, supports Chinese/English commas, deduplicates and formats", () => {
    expect(parseTagsInput("  arch, pinned，db, PINNED, arch ， , ui  ")).toEqual([
      "arch",
      "db",
      "ui",
    ]);
    expect(visibleTags(["pinned", "Pinned", "design", "design", "  "])).toEqual(["design"]);
    expect(visibleTags(undefined)).toEqual([]);
    expect(formatTagsInput(["pinned", "rust", "nsh", "rust"])).toBe("rust, nsh");
  });
});

describe("9. resolveFdbUriNavigation", () => {
  test("resolves 4-segment, 3-segment, manual, pair, and validator-backed fdb:// URIs", () => {
    expect(resolveFdbUriNavigation("fdb://sp-1/tables/record/rec-9#row2")).toEqual({
      route: "tables",
      params: { tableId: "rec-9", anchor: "row2" },
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/doc-42#sec1")).toEqual({
      route: "pages",
      params: { pageId: "doc-42", anchor: "sec1" },
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/files/file-7")).toEqual({
      route: "files",
      params: { fileId: "file-7" },
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/conversations/conv-3")).toEqual({
      route: "agent",
      params: { conversationId: "conv-3" },
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/memory/mem-1")).toEqual({
      route: "memory",
      params: {},
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/manual/1700000000")).toBe("manual");
    expect(resolveFdbUriNavigation("fdb://pair?origin=https://example.com&code=123")).toEqual({
      route: "settings",
      params: { settingsSection: "servers" },
    });

    const customValidator = () => ({
      valid: true,
      kind: "resource",
      parsed: {
        resource: { provider: "kb", kind: "document", id: "doc-from-validator", anchor: "top" },
      },
    });
    expect(resolveFdbUriNavigation("fdb://sp-1/kb/doc/doc-raw", customValidator)).toEqual({
      route: "pages",
      params: { pageId: "doc-from-validator", anchor: "top" },
    });
  });

  test("blocks non-fdb schemes, control characters, and path traversal payloads", () => {
    expect(resolveFdbUriNavigation("https://evil.example/pages/1")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/../secret")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/%2e%2e/secret")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/a%2Fb")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/a%5cb")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/doc\x00evil")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/doc\nline")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/doc<script>")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://sp-1/pages/doc\\win")).toBeNull();
    expect(resolveFdbUriNavigation("fdb://")).toBeNull();
  });
});
