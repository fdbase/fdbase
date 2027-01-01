/**
 * ChatRichUiTestHarness — Headless `nsh/test` mount harness for `MessageRichBlocks`,
 * `CompactionDivider`, `AssetPreviewPane`, and `DiffInspectorPane`.
 */
import { mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { setNativeBridgeForTest } from "../../lib/native";
import type { ApprovalItem } from "../../lib/types";
import {
  InlineApprovalCard,
  MessageActionBar,
  MessageRichBody,
} from "../bots/MessageRichBlocks";
import { createAgentWorkbenchStore } from "./agentState";
import { AssetPreviewPane, type PreviewAssetItem } from "./AssetPreviewPane";
import { CompactionDivider } from "./CompactionDivider";
import { DiffInspectorPane } from "./DiffInspectorPane";

const SAMPLE_MESSAGE = [
  "```tool_trace",
  '[{"tool_name":"kb.read","summary":"Read roadmap","status":"completed"}]',
  "```",
  "请查看 [产品路线图](fdb://page/roadmap-q2)，核心指标见 fdb://table/tbl_metrics，代码见 fdb://file/src/main.rs。",
  "```ts",
  "export const ready = true;",
  "```",
].join("\n");

const SAMPLE_APPROVAL: ApprovalItem = {
  id: "apr-ui-1",
  title: "Execute tool: calendar_create_event",
  tool_name: "calendar_create_event",
  payload_preview: "Create release review event",
  status: "pending",
  created_at: "2026-04-02T10:00:00Z",
};

const SAMPLE_PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,2 +1,3 @@
-const oldFlag = false;
+const nextFlag = true;
+export const ready = nextFlag;
`;

const PAGE_ASSET: PreviewAssetItem = {
  uri: "fdb://page/roadmap-q2",
  kind: "page",
  id: "roadmap-q2",
  title: "Q2 Roadmap",
  content: "# Q2 Roadmap\n\nShip native preview split pane and diff confirmation.",
};

const TABLE_ASSET: PreviewAssetItem = {
  uri: "fdb://table/tbl_metrics",
  kind: "table",
  id: "tbl_metrics",
  title: "Release Metrics",
  columns: [
    { key: "metric", label: "Metric" },
    { key: "value", label: "Value", align: "right" },
  ],
  rows: [
    { metric: "Latency p95", value: 42 },
    { metric: "Pass Rate", value: "99.8%" },
  ],
  totalRows: 2,
};

const CODE_ASSET: PreviewAssetItem = {
  uri: "fdb://file/src/main.rs",
  kind: "code",
  id: "src/main.rs",
  title: "main.rs",
  language: "rust",
  content: "fn main() {\n    println!(\"fdbase\");\n}",
};

function ChatRichUiTestHarness() {
  const activeTab = signal<"rich" | "preview" | "diff">("rich");
  const lastLog = signal<string>("ready");
  const actionsDisabled = signal<boolean>(false);
  const previewMode = signal<"empty" | "loading" | "error" | "page" | "table" | "code">("empty");

  setNativeBridgeForTest({
    onEvent: () => () => {},
    gitStatus: async () => ({
      isGitRepo: true,
      repoRoot: "/workspace/demo",
      branch: "main",
      ahead: 0,
      behind: 0,
      dirty: true,
      staged: [],
      unstaged: ["src/app.ts"],
      untracked: [],
    }),
    gitDiff: async () => ({
      repoRoot: "/workspace/demo",
      patch: SAMPLE_PATCH,
      stats: { filesChanged: 1, added: 2, deleted: 1 },
    }),
  });

  const diffStore = createAgentWorkbenchStore();
  diffStore.repoRoot.set("/workspace/demo");
  diffStore.diffPatch.set(SAMPLE_PATCH);
  diffStore.diffStats.set({ added: 2, deleted: 1 });
  diffStore.gitStatus.set({
    isGitRepo: true,
    repoRoot: "/workspace/demo",
    branch: "main",
    ahead: 0,
    behind: 0,
    dirty: true,
    staged: [],
    unstaged: ["src/app.ts"],
    untracked: [],
  });

  const currentAsset = (): PreviewAssetItem | null => {
    const mode = previewMode();
    if (mode === "page") return PAGE_ASSET;
    if (mode === "table") return TABLE_ASSET;
    if (mode === "code") return CODE_ASSET;
    return null;
  };

  return (
    <View testID="rich-ui-harness" class="flex-1 bg-background flex-col p-3 gap-2">
      <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2 shrink-0">
        <View class="flex-row items-center gap-1.5">
          <Button
            testID="harness-tab-rich"
            onPress={() => activeTab.set("rich")}
            class="px-2.5 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">Rich</Text>
          </Button>
          <Button
            testID="harness-tab-preview"
            onPress={() => activeTab.set("preview")}
            class="px-2.5 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">Preview</Text>
          </Button>
          <Button
            testID="harness-tab-diff"
            onPress={() => activeTab.set("diff")}
            class="px-2.5 py-1 rounded-md bg-tint-field"
          >
            <Text class="text-xs text-foreground">Diff</Text>
          </Button>
        </View>
        <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">
          {`log:${lastLog()}`}
        </Text>
      </View>

      <If when={activeTab() === "rich"}>
        <Scroll class="flex-1" contentClass="gap-3 py-1">
          <MessageRichBody
            content={SAMPLE_MESSAGE}
            testIDPrefix="rich-msg"
            onOpenFdbUri={(ref) => lastLog.set(`openUri:${ref.kind}:${ref.id}:${ref.uri}`)}
          />

          <View class="flex-row items-center gap-2">
            <MessageActionBar
              content="Sample body text"
              testIDPrefix="rich-actions"
              disabled={actionsDisabled()}
              onQuote={() => lastLog.set("action:quote")}
              onEdit={() => lastLog.set("action:edit")}
              onRegenerate={() => lastLog.set("action:regenerate")}
            />
            <Button
              testID="toggle-actions-disabled"
              onPress={() => actionsDisabled.update((v) => !v)}
              class="px-2 py-0.5 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-ink-secondary">ToggleDisabled</Text>
            </Button>
          </View>

          <InlineApprovalCard
            approval={SAMPLE_APPROVAL}
            onDecide={(_item, decision) => lastLog.set(`approval:${decision}`)}
          />

          <CompactionDivider
            compactedCount={12}
            summary="保留了架构决策与 API 契约摘要。"
            createdAt="10:30"
            testIDPrefix="rich-compact"
          />
        </Scroll>
      </If>

      <If when={activeTab() === "preview"}>
        <View class="flex-1 flex-col gap-2 min-h-0">
          <View class="flex-row items-center gap-1.5 shrink-0">
            <Button
              testID="preview-mode-empty"
              onPress={() => previewMode.set("empty")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Empty</Text>
            </Button>
            <Button
              testID="preview-mode-loading"
              onPress={() => previewMode.set("loading")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Loading</Text>
            </Button>
            <Button
              testID="preview-mode-error"
              onPress={() => previewMode.set("error")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Error</Text>
            </Button>
            <Button
              testID="preview-mode-page"
              onPress={() => previewMode.set("page")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Page</Text>
            </Button>
            <Button
              testID="preview-mode-table"
              onPress={() => previewMode.set("table")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Table</Text>
            </Button>
            <Button
              testID="preview-mode-code"
              onPress={() => previewMode.set("code")}
              class="px-2 py-1 rounded-md bg-tint-field"
            >
              <Text class="text-xs text-foreground">Code</Text>
            </Button>
          </View>

          <AssetPreviewPane
            asset={currentAsset()}
            loading={previewMode() === "loading"}
            error={previewMode() === "error" ? "Network timeout" : null}
            testIDPrefix="preview-pane"
            onRetry={() => lastLog.set("preview:retry")}
            onRefresh={() => lastLog.set("preview:refresh")}
            onOpenInWorkspace={(asset) => lastLog.set(`preview:open:${asset.uri}`)}
            onCopy={(_text, asset) => lastLog.set(`preview:copy:${asset.id}`)}
          />
        </View>
      </If>

      <If when={activeTab() === "diff"}>
        <View class="flex-1 min-h-0">
          <DiffInspectorPane
            store={diffStore}
            onAcceptDiff={(_patch, path) => lastLog.set(`diff:accept:${path ?? "all"}`)}
            onRejectDiff={(_patch, path) => lastLog.set(`diff:reject:${path ?? "all"}`)}
          />
        </View>
      </If>
    </View>
  );
}

mount(ChatRichUiTestHarness);
