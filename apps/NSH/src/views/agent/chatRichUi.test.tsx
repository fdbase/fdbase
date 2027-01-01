/**
 * Unit & headless UI tests for Wave 1 rich chat & preview components:
 * - `MessageRichBlocks` (`fdb://` extraction + chips, bilingual labels, `MessageActionBar` edit/regenerate/disabled)
 * - `CompactionDivider` (bilingual capsule + expand/collapse solid summary card)
 * - `AssetPreviewPane` (empty / loading / error+retry / page / table / file|code + topbar actions)
 * - `DiffInspectorPane` (Copy Patch 1.8s feedback, Accept / Discard + inline irreversible confirm strip)
 */
import { describe, expect, open, test } from "nsh/test";
import { parseChatChartSpec } from "../bots/ChatInlineChartCard";
import { extractFdbUriRefs, parseFdbUri } from "../bots/MessageRichBlocks";

describe("MessageRichBlocks fdb:// URI parsing", () => {
  test("extracts unique page/table/file refs without swallowing trailing punctuation or tool_trace blocks", () => {
    const content = [
      "```tool_trace",
      '[{"tool_name":"kb.read","summary":"fdb://page/internal-ignored","status":"completed"}]',
      "```",
      "参考 [路线图](fdb://page/roadmap-q2)，指标见 fdb://table/tbl_metrics。",
      "重复引用 fdb://page/roadmap-q2, 代码见 fdb://file/src/main.rs! 无效协议 fdb://other/x。",
    ].join("\n");

    const refs = extractFdbUriRefs(content);
    expect(refs).toEqual([
      { uri: "fdb://page/roadmap-q2", kind: "page", id: "roadmap-q2" },
      { uri: "fdb://table/tbl_metrics", kind: "table", id: "tbl_metrics" },
      { uri: "fdb://file/src/main.rs", kind: "file", id: "src/main.rs" },
    ]);

    expect(parseFdbUri("fdb://PAGE/doc-1.")).toEqual({
      uri: "fdb://page/doc-1",
      kind: "page",
      id: "doc-1",
    });
    expect(parseFdbUri("https://example.com")).toBeNull();
  });

  test("parses structured chart JSON specs for native inline Plot rendering and rejects partial streaming JSON", () => {
    const spec = parseChatChartSpec(
      JSON.stringify({
        type: "bar",
        title: "Latency p95",
        data: [
          { label: "Mon", value: 42 },
          { label: "Tue", value: 38 },
        ],
      }),
    );
    expect(spec).toEqual({
      type: "bar",
      title: "Latency p95",
      subtitle: undefined,
      data: [
        { label: "Mon", value: 42 },
        { label: "Tue", value: 38 },
      ],
    });
    expect(parseChatChartSpec('{"type":"bar","data":[{"label":"Mon"')).toBeNull();
  });
});

describe("Rich chat & preview headless UI (zh-CN)", () => {
  test("renders fdb:// asset chips, MessageActionBar actions & disabled state, and CompactionDivider expand/collapse", async () => {
    const app = await open("./ChatRichUiTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.waitFor("id:rich-ui-harness");

    // 1. fdb:// asset chips rendered at bottom of MessageRichBody and trigger onOpenFdbUri
    await app.waitFor("id:rich-msg-fdb-refs");
    await app.press("id:rich-msg-fdb-ref-0");
    await app.waitUntil(() =>
      app.texts().includes("log:openUri:page:roadmap-q2:fdb://page/roadmap-q2"),
    );
    await app.press("id:rich-msg-fdb-ref-1");
    await app.waitUntil(() =>
      app.texts().includes("log:openUri:table:tbl_metrics:fdb://table/tbl_metrics"),
    );
    await app.press("id:rich-msg-fdb-ref-2");
    await app.waitUntil(() =>
      app.texts().includes("log:openUri:file:src/main.rs:fdb://file/src/main.rs"),
    );

    // 2. MessageActionBar: edit, regenerate, quote, copy & disabled guard
    await app.press("id:rich-actions-edit");
    await app.waitUntil(() => app.texts().includes("log:action:edit"));
    await app.press("id:rich-actions-regenerate");
    await app.waitUntil(() => app.texts().includes("log:action:regenerate"));
    await app.press("id:rich-actions-quote");
    await app.waitUntil(() => app.texts().includes("log:action:quote"));
    await app.press("id:rich-actions-copy");
    await app.waitFor("text:已复制");

    await app.press("id:toggle-actions-disabled");
    expect(app.enabled("id:rich-actions-edit")).toBe(false);
    expect(app.enabled("id:rich-actions-regenerate")).toBe(false);
    expect(app.enabled("id:rich-actions-copy")).toBe(false);

    // 3. CompactionDivider: collapsed by default, toggles summary card open and closed
    await app.waitFor("id:rich-compact-toggle");
    expect(app.texts().join(" ")).toContain("已压缩 12 条历史消息 · 查看摘要");
    expect(app.shows("id:rich-compact-summary")).toBe(false);

    await app.press("id:rich-compact-toggle");
    await app.waitFor("id:rich-compact-summary");
    expect(app.texts().join(" ")).toContain("保留了架构决策与 API 契约摘要。");
    expect(app.texts().join(" ")).toContain("已压缩 12 条历史消息 · 收起摘要");

    await app.press("id:rich-compact-toggle");
    expect(app.shows("id:rich-compact-summary")).toBe(false);
  });

  test("AssetPreviewPane handles empty, loading, error+retry, page, table, and code preview with topbar actions", async () => {
    const app = await open("./ChatRichUiTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.press("id:harness-tab-preview");

    // Empty state
    await app.waitFor("id:preview-pane-empty");
    expect(app.texts().join(" ")).toContain("选择资产以预览");

    // Loading state
    await app.press("id:preview-mode-loading");
    await app.waitFor("id:preview-pane-loading");
    expect(app.texts().join(" ")).toContain("正在加载预览");

    // Error state + Retry button
    await app.press("id:preview-mode-error");
    await app.waitFor("id:preview-pane-error");
    expect(app.texts().join(" ")).toContain("Network timeout");
    await app.press("id:preview-pane-retry");
    await app.waitUntil(() => app.texts().includes("log:preview:retry"));

    // Page markdown preview + open in workspace + refresh
    await app.press("id:preview-mode-page");
    await app.waitFor("id:preview-pane-page");
    expect(app.texts().join(" ")).toContain("Q2 Roadmap");
    await app.press("id:preview-pane-open-workspace");
    await app.waitUntil(() => app.texts().includes("log:preview:open:fdb://page/roadmap-q2"));
    await app.press("id:preview-pane-refresh");
    await app.waitUntil(() => app.texts().includes("log:preview:refresh"));

    // Table preview (headers, rows, total count)
    await app.press("id:preview-mode-table");
    await app.waitFor("id:preview-pane-table");
    const tableTexts = app.texts().join(" ");
    expect(tableTexts).toContain("Latency p95");
    expect(tableTexts).toContain("99.8%");
    expect(tableTexts).toContain("共 2 行");

    // Code/file preview + one-click copy feedback
    await app.press("id:preview-mode-code");
    await app.waitFor("id:preview-pane-code-card");
    expect(app.texts().join(" ")).toContain("rust");
    expect(app.texts().join(" ")).toContain("3 行");
    await app.press("id:preview-pane-code-copy");
    await app.waitUntil(() => app.texts().includes("log:preview:copy:src/main.rs"));
    await app.waitFor("text:已复制");
  });

  test("DiffInspectorPane supports Copy Patch, Accept changes, and inline irreversible Discard confirmation", async () => {
    const app = await open("./ChatRichUiTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "zh-Hans-CN",
    });
    await app.press("id:harness-tab-diff");
    await app.waitFor("id:diff-copy-patch-btn");
    await app.waitFor("id:diff-decision-bar");

    // Copy Patch gives 1.8s copied feedback
    await app.press("id:diff-copy-patch-btn");
    await app.waitFor("text:已复制");

    // Accept changes triggers onAcceptDiff
    await app.press("id:diff-accept-btn");
    await app.waitUntil(() => app.texts().includes("log:diff:accept:all"));

    // Discard changes opens inline confirmation strip (no native alert/confirm)
    await app.press("id:diff-reject-btn");
    await app.waitFor("id:diff-reject-confirm-bar");
    expect(app.texts().join(" ")).toContain("无法恢复");

    // Cancel closes confirm bar without invoking onRejectDiff
    await app.press("id:diff-reject-cancel-btn");
    expect(app.shows("id:diff-reject-confirm-bar")).toBe(false);
    expect(app.texts()).toContain("log:diff:accept:all");

    // Confirm discard invokes onRejectDiff and collapses confirmation strip
    await app.press("id:diff-reject-btn");
    await app.waitFor("id:diff-reject-confirm-bar");
    await app.press("id:diff-reject-confirm-btn");
    await app.waitUntil(() => app.texts().includes("log:diff:reject:all"));
    expect(app.shows("id:diff-reject-confirm-bar")).toBe(false);
  });
});

describe("Bilingual English adaptation (en-US)", () => {
  test("renders English labels across MessageRichBlocks, CompactionDivider, AssetPreviewPane, and DiffInspectorPane", async () => {
    const app = await open("./ChatRichUiTestHarness.tsx", {
      width: 1360,
      height: 860,
      locale: "en-US",
    });
    await app.waitFor("id:rich-ui-harness");

    const richTexts = app.texts().join(" ");
    expect(richTexts).toContain("Copy code");
    expect(richTexts).toContain("Copy");
    expect(richTexts).toContain("Edit");
    expect(richTexts).toContain("Regenerate");
    expect(richTexts).toContain("Pending");
    expect(richTexts).toContain("Approve");
    expect(richTexts).toContain("Reject");
    expect(richTexts).toContain("Compacted 12 messages · View summary");

    await app.press("id:harness-tab-preview");
    await app.waitFor("id:preview-pane-empty");
    expect(app.texts().join(" ")).toContain("Select an asset to preview");

    await app.press("id:harness-tab-diff");
    await app.waitFor("id:diff-copy-patch-btn");
    const diffTexts = app.texts().join(" ");
    expect(diffTexts).toContain("Copy Patch");
    expect(diffTexts).toContain("Accept changes");
    expect(diffTexts).toContain("Discard changes");
  });
});
