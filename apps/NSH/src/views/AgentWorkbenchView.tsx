/**
 * AgentWorkbenchView — Codync-aligned 2-column SplitCard AI Agent Workbench:
 * - Left: 264px Conversation Roster (`ThreadSidebarPane` with time groups, pinning, dual-mode search)
 * - Center: Calm centered Chat Canvas (`ChatStreamPane`)
 * - Right (closed by default, synced with TitleBar `store.inspectorOpen` + `⌘J` + smooth `LayoutAnimation`):
 *   Top-aligned 4-tab segmented Inspector (`预览` / `差异` / `终端` / `工作树`)
 */
import { cleanup, effect, type JSX, signal, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../lib/i18n";
import {
  activeRouteParams,
  dataRefreshTick,
  newItemRequest,
  subscribeEdgeEvent,
} from "../lib/store";
import { ToneIcon, ToneSegmented, type ToneSegmentedItem, ToneTooltip } from "../ui";
import { createAgentWorkbenchStore, type InspectorTab } from "./agent/agentState";
import { AssetPreviewPane } from "./agent/AssetPreviewPane";
import { ChatStreamPane } from "./agent/ChatStreamPane";
import { DiffInspectorPane } from "./agent/DiffInspectorPane";
import { AGENT_MOTION, animateAgentLayout } from "./agent/motionPresets";
import { TerminalPane } from "./agent/TerminalPane";
import { ThreadSidebarPane } from "./agent/ThreadSidebarPane";
import { WorktreeInspectorPane } from "./agent/WorktreeAndLimitsPane";

const inspectorTabs = (): readonly ToneSegmentedItem<InspectorTab>[] => [
  { value: "preview", label: t("agent.inspector.preview"), testID: "inspector-tab-preview" },
  { value: "diff", label: t("agent.inspector.diff"), testID: "inspector-tab-diff" },
  { value: "terminal", label: t("agent.inspector.terminal"), testID: "inspector-tab-terminal" },
  { value: "worktrees", label: t("agent.inspector.worktrees"), testID: "inspector-tab-worktrees" },
];

export function AgentWorkbenchView(): JSX.Element {
  const store = createAgentWorkbenchStore();
  const searchFocusSeq = signal<number>(0);
  let lastNewItemSeq = newItemRequest().seq;

  effect(() => {
    void dataRefreshTick();
    queueMicrotask(() => {
      void store.loadAll();
    });
  });

  // Honor RouteParams.conversationId from Home / ⌘K deep links
  effect(() => {
    const paramConvId = activeRouteParams().conversationId;
    if (paramConvId && paramConvId !== store.activeConversationId()) {
      queueMicrotask(() => {
        void store.selectConversation(paramConvId);
      });
    }
  });

  // Honor contextual ⌘N (`newItemRequest`) when on Agent route
  effect(() => {
    const req = newItemRequest();
    if (req.route === "agent" && req.seq !== lastNewItemSeq) {
      lastNewItemSeq = req.seq;
      queueMicrotask(() => {
        void store.createNewThread();
      });
    }
  });

  const stopEdgeSub = subscribeEdgeEvent("*", (ev) => {
    store.handleEdgeEvent(ev);
  });

  cleanup(() => {
    stopEdgeSub();
    store.dispose();
  });

  const switchInspectorTab = (tab: InspectorTab, skipLoad = false) => {
    animateAgentLayout(160);
    store.inspectorTab.set(tab);
    if (!skipLoad) {
      if (tab === "preview" && store.previewAsset()) {
        void store.refreshAssetPreview();
      }
      if (tab === "diff") void store.loadDiff();
      if (tab === "worktrees") {
        void store.loadWorktrees();
        void store.loadLimitsAndFallback();
      }
    }
  };

  return (
    <View testID="agent-workbench-view" class="flex-1 bg-background flex-row min-w-0">
      <ThreadSidebarPane store={store} searchFocusSeq={searchFocusSeq()} />

      <ChatStreamPane
        store={store}
        onRequestSearchFocus={() => searchFocusSeq.update((n) => n + 1)}
      />

      {/* Toggleable Right Inspector (synced with TitleBar + ⌘J) */}
      <If when={store.inspectorOpen()}>
        <View
          testID="agent-inspector-pane"
          class="w-[440px] border-l border-border bg-background flex-col shrink-0"
        >
          <View class="h-[52px] px-3 border-b border-border flex-row items-center justify-between gap-2">
            <ToneSegmented
              items={inspectorTabs()}
              value={store.inspectorTab}
              accessibilityLabel={t("agent.inspector.a11y")}
              onChange={(tab) => switchInspectorTab(tab)}
            />

            <Button
              accessibilityLabel={t("agent.inspector.closeA11y")}
              testID="inspector-close-btn"
              tooltip={<ToneTooltip label={t("nav.closeInspector")} shortcut="⌘J" placement="bottom" />}
              style={AGENT_MOTION.press}
              onPress={() => {
                animateAgentLayout(200);
                store.inspectorOpen.set(false);
              }}
              class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95]"
            >
              <ToneIcon name="x" size={14} class="tint-ink-secondary" />
            </Button>
          </View>

          <If when={store.inspectorTab() === "preview"}>
            <AssetPreviewPane
              asset={store.previewAsset()}
              loading={store.previewLoading()}
              error={store.previewError()}
              onRetry={() => void store.refreshAssetPreview()}
              onRefresh={() => void store.refreshAssetPreview()}
              onOpenInWorkspace={() => store.openPreviewInWorkspace()}
              testIDPrefix="agent-asset-preview"
            />
          </If>
          <If when={store.inspectorTab() === "diff"}>
            <DiffInspectorPane
              store={store}
              onAcceptDiff={() => void store.acceptCurrentDiff()}
              onRejectDiff={() => void store.rejectCurrentDiff()}
            />
          </If>
          <If when={store.inspectorTab() === "terminal"}>
            <TerminalPane store={store} />
          </If>
          <If when={store.inspectorTab() === "worktrees"}>
            <WorktreeInspectorPane
              store={store}
              onOpenDiff={() => switchInspectorTab("diff", true)}
            />
          </If>
        </View>
      </If>
    </View>
  );
}
