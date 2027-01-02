/**
 * AgentWorkbenchView — Unified 2-pane AI Agent Workbench with native `<ResizablePanelGroup>`:
 * - Left: Resizable `ThreadSidebarPane` (persisted width, magnetic snap-collapse <148px)
 * - Center: Calm centered `ChatStreamPane` (`minSize: 360px`) / Needs You / Role Presets / Workflows
 * - Right: Delegated globally to App Shell `SidePaneHost` (`docs/design/side-pane.md`).
 *   This view registers Agent-backed Tab Renderers (`local_file`, `workspace_doc`,
 *   `workspace_table`, `git_diff`, `terminal`, `worktrees`, `agent_inspect`) and live
 *   contextual recommendations into `sidePaneRegistry` with full cleanup on unmount.
 */
import { cleanup, computed, effect, type JSX, signal, Storage, View } from "nsh";
import {
  ResizablePanel,
  ResizablePanelGroup,
  type ResizeHandleContext,
} from "nsh/base";
import { mergeSingleDotStates, resolveSingleDotState, type SingleDotState } from "../lib/agentHubTypes";
import type { CommConversationItem } from "../lib/api/commApi";
import { t } from "../lib/i18n";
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
import {
  openSidePaneTab,
  registerSidePaneRecommendationProvider,
  registerSidePaneRenderer,
  setActiveSessionScope,
  type SidePaneRecommendationItem,
} from "../shell/sidepane";
import { createAgentWorkbenchStore } from "./agent/agentState";
import { AssetPreviewPane } from "./agent/AssetPreviewPane";
import { BackgroundTaskOutputPane } from "./agent/BackgroundTaskOutputPane";
import { ChatStreamPane } from "./agent/ChatStreamPane";
import { CommContactDetailPane } from "./agent/CommContactsPane";
import { CommNavRail, type CommRailSection } from "./agent/CommNavRail";
import { CommThreadDrawer } from "./agent/CommThreadDrawer";
import { CommParticipantsDialog } from "./agent/CommTopicsPane";
import { DiffInspectorPane } from "./agent/DiffInspectorPane";
import { EffectiveRuntimePane } from "./agent/EffectiveRuntimePane";
import { NeedsYouPanel } from "./agent/NeedsYouPanel";
import { SessionDiagnosticsPane } from "./agent/SessionDiagnosticsPane";
import { TerminalPane } from "./agent/TerminalPane";
import { ThreadSidebarPane } from "./agent/ThreadSidebarPane";
import { WorktreeInspectorPane } from "./agent/WorktreeAndLimitsPane";
import { WorkflowsView } from "./workflows/WorkflowsView";

export const AGENT_SIDEBAR_DEFAULT_WIDTH = 272;
export const AGENT_SIDEBAR_MIN_WIDTH = 196;
export const AGENT_SIDEBAR_DRAG_MIN = 120;
export const AGENT_SIDEBAR_SNAP_COLLAPSE = 148;
export const AGENT_SIDEBAR_MAX_WIDTH = 400;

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

export function AgentWorkbenchView(): JSX.Element {
  const store = createAgentWorkbenchStore();
  const sidebarWidth = signal(AGENT_SIDEBAR_DEFAULT_WIDTH);
  const sidebarLastExpanded = signal(AGENT_SIDEBAR_DEFAULT_WIDTH);
  const sidebarCollapsed = signal(false);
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
      }),
    ).catch(() => undefined);
  };

  // Restore persisted sidebar split width per space
  effect(() => {
    const key = agentLayoutStorageKey(activeSpaceId());
    void Storage.getItem(key)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as {
          sidebarWidth?: number;
          sidebarCollapsed?: boolean;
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
      })
      .catch(() => undefined);
  });

  // Sync active conversation scope for soft-bound session tabs in SidePaneHost
  effect(() => {
    const convId = store.activeConversationId() || null;
    queueMicrotask(() => setActiveSessionScope(convId));
    const active = store.activeConversation() as CommConversationItem | null;
    if (convId && active && (active.space_kind === "group" || active.space_kind === "topic") && store.comm.participantCounts()[convId] === undefined) {
      queueMicrotask(() => void store.comm.refreshParticipantCount(convId));
    }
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
      if (params.agentSubMode === "bots") {
        store.hub.setHubSubMode("chat");
        store.comm.setSubTab("contacts");
        if (params.botId) store.comm.selectedDirectoryKey.set(`bot:${params.botId}`);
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
        store.comm.setSubTab("messages");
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

  // Bridge legacy `/diff`, `/terminal`, `/preview` slash commands explicitly changing `store.inspectorTab`
  let lastInspectorTab = store.inspectorTab();
  effect(() => {
    const tab = store.inspectorTab();
    const isOpen = store.inspectorOpen();
    if (tab === lastInspectorTab) return;
    lastInspectorTab = tab;
    if (!isOpen) return;
    queueMicrotask(() => {
      if (tab === "diff") {
        openSidePaneTab({
          key: "git_diff:session",
          kind: "git_diff",
          title: t("sidepane.launcher.changes"),
          scope: "session",
          sessionId: store.activeConversationId() || null,
        });
      } else if (tab === "terminal") {
        openSidePaneTab({
          key: "terminal:default",
          kind: "terminal",
          title: t("sidepane.launcher.terminal"),
          scope: "workspace",
        });
      } else if (tab === "worktrees") {
        openSidePaneTab({
          key: "worktrees:default",
          kind: "worktrees",
          title: t("sidepane.launcher.worktrees"),
          scope: "workspace",
        });
      }
    });
  });

  const previewHasDiff = () => {
    const path = store.previewTarget()?.relPath;
    if (!path) return false;
    return store.diffFiles().some((f) => f.path === path);
  };

  const renderAssetPreview = () => (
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
        openSidePaneTab({
          key: "git_diff:session",
          kind: "git_diff",
          title: t("sidepane.launcher.changes"),
          scope: "session",
          sessionId: store.activeConversationId() || null,
        });
      }}
    />
  );

  // Register Agent-backed Tab Renderers & live contextual recommendations in global SidePaneRegistry
  const unregRenderers = [
    registerSidePaneRenderer("local_file", (ctx) => {
      const relPath = typeof ctx.tab.meta?.relPath === "string" ? ctx.tab.meta.relPath : "";
      if (relPath && store.previewTarget()?.relPath !== relPath) {
        const line = typeof ctx.tab.meta?.line === "number" ? ctx.tab.meta.line : null;
        queueMicrotask(() => store.openFilePreview(relPath, line));
      }
      return renderAssetPreview();
    }),
    registerSidePaneRenderer("git_diff", () => {
      if (store.repoRoot() && store.diffFiles().length === 0 && !store.loadingDiff()) {
        queueMicrotask(() => void store.loadDiff());
      }
      return (
        <DiffInspectorPane
          store={store}
          onAcceptDiff={() => void store.acceptCurrentDiff()}
          onRejectDiff={() => void store.rejectCurrentDiff()}
        />
      );
    }),
    registerSidePaneRenderer("terminal", (ctx) => {
      if (ctx.tab.meta?.isBgTask) {
        return (
          <BackgroundTaskOutputPane
            visible={ctx.isActive}
            selectedTaskId={
              typeof ctx.tab.meta?.bgTaskId === "string"
                ? ctx.tab.meta.bgTaskId
                : store.selectedBgTaskId()
            }
            onSelectTask={(id) => store.selectedBgTaskId.set(id)}
          />
        );
      }
      return <TerminalPane store={store} />;
    }),
    registerSidePaneRenderer("worktrees", () => {
      if (store.repoRoot() && store.worktrees().length === 0 && !store.loadingWorktrees()) {
        queueMicrotask(() => {
          void store.loadWorktrees();
          void store.auditWorktrees();
          void store.loadLimitsAndFallback();
        });
      }
      return (
        <WorktreeInspectorPane
          store={store}
          onOpenDiff={() =>
            openSidePaneTab({
              key: "git_diff:session",
              kind: "git_diff",
              title: t("sidepane.launcher.changes"),
              scope: "session",
              sessionId: store.activeConversationId() || null,
            })
          }
        />
      );
    }),
    registerSidePaneRenderer("agent_inspect", (ctx) => {
      if (ctx.tab.meta?.mode === "runtime") {
        if (!store.effectiveRuntime() && !store.loadingRuntime()) {
          queueMicrotask(() => void store.inspectEffectiveRuntime());
        }
        return (
          <EffectiveRuntimePane
            snapshot={store.effectiveRuntime()}
            loading={store.loadingRuntime()}
            configStaleEpoch={store.staleConfigEpoch()}
            onRefresh={() => void store.inspectEffectiveRuntime()}
            onReconnect={() => void store.reconnectForConfigEpoch()}
          />
        );
      }
      return (
        <SessionDiagnosticsPane
          metrics={store.turnMetrics()}
          contextUsedTokens={store.contextUsedTokens()}
          contextWindow={store.selectedModel()?.context_window ?? 0}
          engineLabel={store.selectedEngineLabel()}
        />
      );
    }),
    registerSidePaneRecommendationProvider("agent-live-context", () => {
      const items: SidePaneRecommendationItem[] = [];
      const changedFiles = store.diffFiles();
      const stats = store.diffStats();
      if (changedFiles.length > 0 || stats.added > 0 || stats.deleted > 0) {
        items.push({
          id: "agent-dirty-diff",
          kind: "git_diff",
          title: t("sidepane.recommend.dirtyDiff"),
          subtitle: `${changedFiles.length} files`,
          badge: `+${stats.added} -${stats.deleted}`,
          icon: "git-branch",
          priority: 10,
          descriptor: {
            key: "git_diff:session",
            kind: "git_diff",
            title: t("sidepane.launcher.changes"),
            icon: "git-branch",
            scope: "session",
            sessionId: store.activeConversationId() || null,
          },
        });
      }
      for (const worker of store.hub.activeWorkers().slice(0, 2)) {
        const wConvId = worker.conversation.id;
        const wTitle = worker.conversation.title || t("sidepane.recommend.activeSubagent");
        items.push({
          id: `agent-worker:${wConvId}`,
          kind: "agent_chat",
          title: wTitle,
          subtitle: t("sidepane.recommend.activeSubagent"),
          icon: "message-square",
          priority: 15,
          descriptor: {
            key: `worker:${wConvId}`,
            kind: "agent_chat",
            title: wTitle,
            icon: "message-square",
            scope: "session",
            sessionId: store.activeConversationId() || null,
            meta: { isWorker: true, conversationId: wConvId },
          },
        });
      }
      return items;
    }),
  ];

  const stopEdgeSub = subscribeEdgeEvent("*", (ev) => {
    store.handleEdgeEvent(ev);
  });

  cleanup(() => {
    for (const unreg of unregRenderers) unreg();
    setActiveSessionScope(null);
    stopEdgeSub();
    store.dispose();
  });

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

  const activeRailSection = computed<CommRailSection>(() =>
    store.hub.hubSubMode() === "workflows" && isSpacePluginEnabled("core.workflows") ? "workflows" : store.hub.hubSubMode() === "needs_you" ? "needs_you" : store.comm.subTab(),
  );
  const messagesRailDot = computed<SingleDotState>(() => mergeSingleDotStates([
    store.hub.supervisorDot(),
    ...(store.conversations() as CommConversationItem[]).filter((c) => !c.muted_folded).map((c) => resolveSingleDotState({ attention_dot: c.attention_dot, needs_approval: c.needs_approval || c.worker_status === "blocked", failed: c.failed, unread: c.unread })),
  ]));
  const handleSelectRailSection = (section: CommRailSection) => {
    if (section === "needs_you") { void store.hub.openNeedsYou(); return; }
    if (section === "workflows") { store.hub.setHubSubMode("workflows"); return; }
    store.hub.setHubSubMode("chat"); store.comm.setSubTab(section);
  };

  return (
    <View testID="agent-workbench-view" class="flex-1 bg-background flex-row min-w-0">
      <CommNavRail
        activeSection={activeRailSection()}
        messagesDot={messagesRailDot()}
        needsYouCount={store.hub.needsYouCount()}
        workflowsEnabled={isSpacePluginEnabled("core.workflows")}
        onSelectSection={handleSelectRailSection}
      />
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
          visible={!sidebarCollapsed() && activeRailSection() !== "workflows"}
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

        {/* Center: Unified AI Hub Main Surface (Contacts / Chat + Thread Drawer / Needs You / Workflows) */}
        <ResizablePanel
          testID="agent-chat-panel"
          minSize={AGENT_MAIN_MIN_WIDTH}
          class="flex-1 min-w-0 flex-col bg-background overflow-hidden"
        >
          <If when={activeRailSection() === "contacts"}>
            <CommContactDetailPane
              comm={store.comm}
              bots={store.bots()}
              onOpenSupervisor={() => void store.hub.openSupervisor()}
              onStartChatWithBot={(bot) => void store.hub.startConversationWithBot(bot)}
              onOpenGroup={(conv) => { store.hub.setHubSubMode("chat"); void store.selectConversation(conv.id); }}
            />
          </If>
          <If when={activeRailSection() === "needs_you"}>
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
              onOpenWorker={(convId) => { store.comm.setSubTab("messages"); void store.hub.openWorkerConversation(convId); }}
              onOpenWorkflowRun={(workflowId, runId) => {
                store.hub.setHubSubMode("workflows");
                navigate("agent", { agentSubMode: "workflows", workflowId, runId });
              }}
            />
          </If>
          <If when={activeRailSection() === "workflows"}>
            <WorkflowsView />
          </If>
          <If when={activeRailSection() === "messages" || activeRailSection() === "topics"}>
            <View class="flex-1 min-h-0 flex-row overflow-hidden">
              <ChatStreamPane
                store={store}
                onRequestSearchFocus={() => searchFocusSeq.update((n) => n + 1)}
              />
              <If when={Boolean(store.comm.activeThreadRoot())}>
                <CommThreadDrawer comm={store.comm} />
              </If>
            </View>
          </If>
        </ResizablePanel>
      </ResizablePanelGroup>
      <CommParticipantsDialog comm={store.comm} />
    </View>
  );
}
