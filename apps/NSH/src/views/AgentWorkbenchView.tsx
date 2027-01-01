/**
 * AgentWorkbenchView — Unified ZCode-grade 3-pane AI Agent Workbench with native
 * `<ResizablePanelGroup>` (ZC-17 + 100x desktop chat):
 * - Left: Resizable `ThreadSidebarPane` (persisted width, magnetic snap-collapse <148px,
 *   time groups, pinning, dual-mode search with `/search` focus trigger, batch actions)
 * - Center: Calm centered `ChatStreamPane` (`minSize: 360px`)
 * - Right (closed by default, synced with TitleBar `store.inspectorOpen` + `⌘J`):
 *   Dynamic ContextDock (`Preview` / `Diff` / `Terminal` / `Worktrees` + closeable
 *   `AssetPreviewPane`, `BackgroundTaskOutputPane`, `SubagentInspectorPane`,
 *   `SessionDiagnosticsPane`, `EffectiveRuntimePane`).
 */
import { cleanup, effect, type JSX, signal, Storage, Text, View } from "nsh";
import {
  Button,
  ResizablePanel,
  ResizablePanelGroup,
  type ResizeHandleContext,
} from "nsh/base";
import { t } from "../lib/i18n";
import { getWorkbenchShortcutLabel } from "../lib/shortcuts";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  isSpacePluginEnabled,
  navigate,
  newItemRequest,
  subscribeEdgeEvent,
  threadSwitchRequest,
} from "../lib/store";
import { ToneIcon, ToneSegmented, type ToneSegmentedItem, ToneTooltip } from "../ui";
import {
  createAgentWorkbenchStore,
  type DynamicInspectorTab,
  type FixedInspectorTab,
  type InspectorTab,
} from "./agent/agentState";
import { AssetPreviewPane } from "./agent/AssetPreviewPane";
import { BackgroundTaskOutputPane } from "./agent/BackgroundTaskOutputPane";
import { ChatStreamPane } from "./agent/ChatStreamPane";
import { DiffInspectorPane } from "./agent/DiffInspectorPane";
import { EffectiveRuntimePane } from "./agent/EffectiveRuntimePane";
import { AGENT_MOTION, animateAgentLayout, resolveMotionStyle } from "./agent/motionPresets";
import { NeedsYouPanel } from "./agent/NeedsYouPanel";
import { RolePresetsDrawerPane } from "./agent/RolePresetsDrawerPane";
import { SessionDiagnosticsPane } from "./agent/SessionDiagnosticsPane";
import { SubagentInspectorPane } from "./agent/SubagentInspectorPane";
import { TerminalPane } from "./agent/TerminalPane";
import { ThreadSidebarPane } from "./agent/ThreadSidebarPane";
import { WorktreeInspectorPane } from "./agent/WorktreeAndLimitsPane";
import { WorkflowsView } from "./workflows/WorkflowsView";

export const AGENT_SIDEBAR_DEFAULT_WIDTH = 264;
export const AGENT_SIDEBAR_MIN_WIDTH = 196;
export const AGENT_SIDEBAR_DRAG_MIN = 120;
export const AGENT_SIDEBAR_SNAP_COLLAPSE = 148;
export const AGENT_SIDEBAR_MAX_WIDTH = 400;

export const AGENT_INSPECTOR_DEFAULT_WIDTH = 440;
export const AGENT_INSPECTOR_MIN_WIDTH = 360;
export const AGENT_INSPECTOR_DRAG_MIN = 220;
export const AGENT_INSPECTOR_SNAP_COLLAPSE = 260;
export const AGENT_INSPECTOR_MAX_WIDTH = 680;

export const AGENT_MAIN_MIN_WIDTH = 360;

export function agentLayoutStorageKey(spaceId: string): string {
  return `fdbase.agent.layout.v1:space:${(spaceId || "default").trim() || "default"}`;
}

export function resolveAgentSidebarResize(
  size: number,
  lastExpanded: number,
): { collapsed: boolean; width: number; lastExpanded: number } {
  const safeLast = Math.min(
    AGENT_SIDEBAR_MAX_WIDTH,
    Math.max(AGENT_SIDEBAR_MIN_WIDTH, Math.round(lastExpanded || AGENT_SIDEBAR_DEFAULT_WIDTH)),
  );
  if (!Number.isFinite(size)) return { collapsed: false, width: safeLast, lastExpanded: safeLast };
  if (size < AGENT_SIDEBAR_SNAP_COLLAPSE) {
    return { collapsed: true, width: safeLast, lastExpanded: safeLast };
  }
  const clamped = Math.min(
    AGENT_SIDEBAR_MAX_WIDTH,
    Math.max(AGENT_SIDEBAR_MIN_WIDTH, Math.round(size)),
  );
  return { collapsed: false, width: clamped, lastExpanded: clamped };
}

type PrimaryInspectorTab = FixedInspectorTab | "preview";

const primaryInspectorTabs = (): readonly ToneSegmentedItem<PrimaryInspectorTab>[] => [
  { value: "preview", label: t("agent.inspector.preview"), testID: "inspector-tab-preview" },
  { value: "diff", label: t("agent.inspector.diff"), testID: "inspector-tab-diff" },
  { value: "terminal", label: t("agent.inspector.terminal"), testID: "inspector-tab-terminal" },
  { value: "worktrees", label: t("agent.inspector.worktrees"), testID: "inspector-tab-worktrees" },
];

function dynamicTabLabel(tab: DynamicInspectorTab): string {
  switch (tab) {
    case "preview":
      return t("agent.diff.contextTab");
    case "bg_tasks":
      return t("agent.diff.bgShellsTab");
    case "subagent":
      return t("agent.tools.categorySubagent");
    case "diagnostics":
      return t("settings.diag.title");
    case "runtime":
      return t("settings.runtime.title");
  }
}

export function AgentWorkbenchView(): JSX.Element {
  const store = createAgentWorkbenchStore();
  const sidebarWidth = signal(AGENT_SIDEBAR_DEFAULT_WIDTH);
  const sidebarLastExpanded = signal(AGENT_SIDEBAR_DEFAULT_WIDTH);
  const sidebarCollapsed = signal(false);
  const inspectorWidth = signal(AGENT_INSPECTOR_DEFAULT_WIDTH);
  const searchFocusSeq = signal<number>(0);

  let lastNewItemSeq = newItemRequest().seq;
  let lastThreadSwitchSeq = threadSwitchRequest().seq;

  const persistLayout = () => {
    const key = agentLayoutStorageKey(activeSpaceId());
    void Storage.setItem(
      key,
      JSON.stringify({
        sidebarWidth: sidebarLastExpanded(),
        sidebarCollapsed: sidebarCollapsed(),
        inspectorWidth: inspectorWidth(),
      }),
    ).catch(() => undefined);
  };

  // Restore persisted split-pane widths per space
  effect(() => {
    const key = agentLayoutStorageKey(activeSpaceId());
    void Storage.getItem(key)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as {
          sidebarWidth?: number;
          sidebarCollapsed?: boolean;
          inspectorWidth?: number;
        };
        if (typeof parsed.sidebarWidth === "number" && Number.isFinite(parsed.sidebarWidth)) {
          const clamped = Math.min(
            AGENT_SIDEBAR_MAX_WIDTH,
            Math.max(AGENT_SIDEBAR_MIN_WIDTH, Math.round(parsed.sidebarWidth)),
          );
          sidebarWidth.set(clamped);
          sidebarLastExpanded.set(clamped);
        }
        if (typeof parsed.sidebarCollapsed === "boolean") {
          sidebarCollapsed.set(parsed.sidebarCollapsed);
        }
        if (typeof parsed.inspectorWidth === "number" && Number.isFinite(parsed.inspectorWidth)) {
          const clampedInsp = Math.min(
            AGENT_INSPECTOR_MAX_WIDTH,
            Math.max(AGENT_INSPECTOR_MIN_WIDTH, Math.round(parsed.inspectorWidth)),
          );
          inspectorWidth.set(clampedInsp);
        }
      })
      .catch(() => undefined);
  });

  effect(() => {
    void dataRefreshTick();
    queueMicrotask(() => {
      void store.loadAll();
    });
  });

  // Honor RouteParams.conversationId & agentSubMode (including legacy bots/workflows deep links)
  effect(() => {
    const params = activeRouteParams();
    if (params.agentSubMode) {
      if (params.agentSubMode === "bots" && isSpacePluginEnabled("core.bots")) {
        store.hub.setHubSubMode("bots");
      } else if (params.agentSubMode === "workflows" && isSpacePluginEnabled("core.workflows")) {
        store.hub.setHubSubMode("workflows");
      } else if (params.agentSubMode === "needs_you") {
        store.hub.setHubSubMode("needs_you");
      } else {
        store.hub.setHubSubMode("chat");
      }
    }
    const paramConvId = params.conversationId;
    if (paramConvId && paramConvId !== store.activeConversationId()) {
      queueMicrotask(() => {
        store.hub.setHubSubMode("chat");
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

  // Honor ⇧⌘[ / ⇧⌘] adjacent conversation switching (ZC-08)
  effect(() => {
    const req = threadSwitchRequest();
    if (req.seq !== lastThreadSwitchSeq) {
      lastThreadSwitchSeq = req.seq;
      queueMicrotask(() => {
        void store.switchAdjacentConversation(req.direction);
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

  // ZC-17: Never call global `animateAgentLayout` on Inspector tab switches
  const switchInspectorTab = (tab: InspectorTab, skipLoad = false) => {
    store.inspectorTab.set(tab);
    if (!skipLoad) {
      if (tab === "preview" && store.previewAsset()) {
        void store.refreshAssetPreview();
      }
      if (tab === "diff") void store.loadDiff();
      if (tab === "worktrees") {
        void store.loadWorktrees();
        void store.auditWorktrees();
        void store.loadLimitsAndFallback();
      }
    }
  };

  const renderResizeHandle = (ctx: ResizeHandleContext): JSX.Element => (
    <View
      class={`h-full ${
        ctx.state === "dragging" || ctx.state === "pressed"
          ? "w-[2px] bg-ring"
          : ctx.state === "hovered"
            ? "w-[2px] bg-outline"
            : "w-[1px] bg-border"
      }`}
    />
  );

  const activePrimaryTab = (): PrimaryInspectorTab => {
    const tab = store.inspectorTab();
    if (tab === "preview" || tab === "diff" || tab === "terminal" || tab === "worktrees") {
      return tab;
    }
    return "diff";
  };

  const secondaryDynamicTabs = () =>
    store.openDynamicTabs().filter((tab) => tab !== "preview");

  const previewHasDiff = () => {
    const path = store.previewTarget()?.relPath;
    if (!path) return false;
    return store.diffFiles().some((f) => f.path === path);
  };

  return (
    <View testID="agent-workbench-view" class="flex-1 bg-background flex-row min-w-0">
      <ResizablePanelGroup
        axis="horizontal"
        class="flex-1 min-w-0 overflow-hidden"
        testID="agent-split-group"
        handleClass="w-[1px] bg-border group-hover:w-[2px] group-hover:bg-outline group-active:w-[2px] group-active:bg-ring"
        renderHandle={renderResizeHandle}
      >
        {/* Left: Resizable Thread Sidebar */}
        <ResizablePanel
          testID="agent-sidebar-panel"
          size={sidebarWidth()}
          minSize={AGENT_SIDEBAR_DRAG_MIN}
          maxSize={AGENT_SIDEBAR_MAX_WIDTH}
          fixed={true}
          visible={!sidebarCollapsed()}
          class="bg-sidebar flex-col overflow-hidden"
          onResize={({ size }) => {
            const next = resolveAgentSidebarResize(size, sidebarLastExpanded());
            sidebarCollapsed.set(next.collapsed);
            sidebarWidth.set(next.width);
            sidebarLastExpanded.set(next.lastExpanded);
            persistLayout();
          }}
        >
          <ThreadSidebarPane store={store} searchFocusSeq={searchFocusSeq()} />
        </ResizablePanel>

        {/* Center: Unified AI Hub Main Surface (Chat / Needs You / Role Presets / Workflows) */}
        <ResizablePanel
          testID="agent-chat-panel"
          minSize={AGENT_MAIN_MIN_WIDTH}
          class="flex-1 min-w-0 flex-col bg-background overflow-hidden"
        >
          <If when={store.hub.hubSubMode() === "needs_you"}>
            <NeedsYouPanel
              data={store.hub.needsYou()}
              fallbackApprovals={store.serverApprovals()}
              fallbackBlockedWorkers={store.hub.activeWorkers().filter((w) => w.status === "blocked")}
              loading={store.hub.loadingHub()}
              onRefresh={() => void store.hub.loadNeedsYou()}
              onBackToChat={() => store.hub.setHubSubMode("chat")}
              onDecideApproval={(apr, dec) => {
                void store.decideServerApproval(apr, dec).then(() => store.hub.loadNeedsYou());
              }}
              onOpenWorker={(convId) => void store.hub.openWorkerConversation(convId)}
              onOpenWorkflowRun={(workflowId, runId) => {
                store.hub.setHubSubMode("workflows");
                navigate("agent", { agentSubMode: "workflows", workflowId, runId });
              }}
            />
          </If>
          <If when={store.hub.hubSubMode() === "bots" && isSpacePluginEnabled("core.bots")}>
            <RolePresetsDrawerPane
              bots={store.bots()}
              onStartChatWithBot={(bot) => void store.hub.startConversationWithBot(bot)}
              onBackToChat={() => store.hub.setHubSubMode("chat")}
              onOpenSupervisor={() => void store.hub.openSupervisor()}
            />
          </If>
          <If
            when={
              store.hub.hubSubMode() === "workflows" && isSpacePluginEnabled("core.workflows")
            }
          >
            <WorkflowsView />
          </If>
          <If
            when={
              store.hub.hubSubMode() === "chat" ||
              (store.hub.hubSubMode() === "bots" && !isSpacePluginEnabled("core.bots")) ||
              (store.hub.hubSubMode() === "workflows" && !isSpacePluginEnabled("core.workflows"))
            }
          >
            <ChatStreamPane
              store={store}
              onRequestSearchFocus={() => searchFocusSeq.update((n) => n + 1)}
            />
          </If>
        </ResizablePanel>

        {/* Right: Toggleable Resizable ContextDock Inspector */}
        <ResizablePanel
          testID="agent-inspector-panel"
          size={inspectorWidth()}
          minSize={AGENT_INSPECTOR_DRAG_MIN}
          maxSize={AGENT_INSPECTOR_MAX_WIDTH}
          fixed={true}
          visible={store.inspectorOpen()}
          class="bg-background flex-col overflow-hidden"
          onResize={({ size }) => {
            if (size < AGENT_INSPECTOR_SNAP_COLLAPSE) {
              store.inspectorOpen.set(false);
              return;
            }
            const clamped = Math.min(
              AGENT_INSPECTOR_MAX_WIDTH,
              Math.max(AGENT_INSPECTOR_MIN_WIDTH, Math.round(size)),
            );
            inspectorWidth.set(clamped);
            persistLayout();
          }}
        >
          <If when={store.inspectorOpen()}>
            <View
              testID="agent-inspector-pane"
              class="flex-1 min-w-[360px] bg-background flex-col min-h-0"
            >
              {/* Primary 4-tab bar + Close button */}
              <View class="h-[52px] px-3 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
                <ToneSegmented
                  items={primaryInspectorTabs()}
                  value={activePrimaryTab}
                  accessibilityLabel={t("agent.inspector.a11y")}
                  onChange={(tab) => switchInspectorTab(tab)}
                />

                <Button
                  accessibilityLabel={t("agent.inspector.closeA11y")}
                  testID="inspector-close-btn"
                  tooltip={
                    <ToneTooltip
                      label={t("nav.closeInspector")}
                      shortcut={getWorkbenchShortcutLabel("inspector.toggle")}
                      placement="bottom"
                    />
                  }
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => {
                    animateAgentLayout(180);
                    store.inspectorOpen.set(false);
                  }}
                  class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                >
                  <ToneIcon name="x" size={14} class="tint-ink-secondary" />
                </Button>
              </View>

              {/* Dynamic Closeable ContextDock Tabs Strip (ZC-26/27/32) */}
              <If when={secondaryDynamicTabs().length > 0}>
                <View
                  testID="agent-dynamic-dock-tabs"
                  class="px-3 py-1.5 border-b border-border bg-surface flex-row items-center gap-1.5 flex-wrap shrink-0"
                >
                  <Each of={secondaryDynamicTabs()} key={(tab) => tab}>
                    {(tab) => {
                      const active = () => store.inspectorTab() === tab();
                      return (
                        <View
                          class={`flex-row items-center rounded-sm ${
                            active() ? "bg-tint-strong" : "bg-tint-field"
                          }`}
                        >
                          <Button
                            testID={`inspector-dyn-tab-${tab()}`}
                            selected={active()}
                            onPress={() => store.inspectorTab.set(tab())}
                            class="px-2 py-0.5"
                          >
                            <Text class="text-xs font-medium text-foreground">
                              {dynamicTabLabel(tab())}
                            </Text>
                          </Button>
                          <Button
                            testID={`inspector-dyn-close-${tab()}`}
                            accessibilityLabel={t("common.close")}
                            onPress={() => store.closeDynamicDockTab(tab())}
                            class="pr-1.5 py-0.5"
                          >
                            <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                          </Button>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>

              {/* Tab Content Panels */}
              <If when={store.inspectorTab() === "preview"}>
                <AssetPreviewPane
                  asset={store.previewAsset()}
                  loading={store.previewLoading()}
                  error={store.previewError()}
                  onRetry={() => void store.refreshAssetPreview()}
                  onRefresh={() => void store.refreshAssetPreview()}
                  onOpenInWorkspace={() => store.openPreviewInWorkspace()}
                  testIDPrefix="agent-asset-preview"
                  repoRoot={store.repoRoot()}
                  target={store.previewTarget()}
                  hasUncommittedDiff={previewHasDiff()}
                  onOpenInDiff={(relPath) => {
                    void store.loadDiff(null, relPath);
                    store.inspectorTab.set("diff");
                  }}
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
              <If when={store.inspectorTab() === "bg_tasks"}>
                <BackgroundTaskOutputPane
                  visible={store.inspectorOpen() && store.inspectorTab() === "bg_tasks"}
                  selectedTaskId={store.selectedBgTaskId()}
                  onSelectTask={(id) => store.selectedBgTaskId.set(id)}
                />
              </If>
              <If when={store.inspectorTab() === "subagent"}>
                <SubagentInspectorPane
                  step={store.inspectedSubagent()}
                  onOpenFile={(relPath, line) => store.openFilePreview(relPath, line)}
                />
              </If>
              <If when={store.inspectorTab() === "diagnostics"}>
                <SessionDiagnosticsPane
                  metrics={store.turnMetrics()}
                  contextUsedTokens={store.contextUsedTokens()}
                  contextWindow={store.selectedModel()?.context_window ?? 0}
                  engineLabel={store.selectedEngineLabel()}
                />
              </If>
              <If when={store.inspectorTab() === "runtime"}>
                <EffectiveRuntimePane
                  snapshot={store.effectiveRuntime()}
                  loading={store.loadingRuntime()}
                  configStaleEpoch={store.staleConfigEpoch()}
                  onRefresh={() => void store.inspectEffectiveRuntime()}
                  onReconnect={() => void store.reconnectForConfigEpoch()}
                />
              </If>
            </View>
          </If>
        </ResizablePanel>
      </ResizablePanelGroup>
    </View>
  );
}
