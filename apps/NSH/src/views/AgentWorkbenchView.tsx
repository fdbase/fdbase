/**
 * AgentWorkbenchView — Upgraded Resizable 3-Pane AI Agent Workbench (`ZC-03`, `ZC-17`, `ZC-19`, `ZC-26`, `ZC-27`, `ZC-32`):
 * - Native `<ResizablePanelGroup>` / `<ResizablePanel>` with 0ms frame-synced drag resize,
 *   180ms explicit toggle animation (`reduceMotion` guarded), magnetic sidebar collapse remembering
 *   `lastExpandedWidth`, center `min-w-[360px]`, and right `ContextDock` inner `min-w-[360px]` anti-wrap
 * - Space-scoped persistence of panel widths & active dock tab via NSH `Storage`
 * - Upgraded right `ContextDock`: 3 fixed tabs (`Diff` / `Terminal` / `Worktrees`) + dynamic closable tabs
 *   (`AssetPreviewPane` with `path:line` focus/1.8s highlight + dirty diff jump, `SubagentInspectorPane`,
 *   `EffectiveRuntimePane`, `SessionDiagnosticsPane`, `BackgroundTaskOutputPane`)
 * - `⇧⌘F` Inspector full-width toggle, `TerminalPane.insertCommandText` (NEVER appends `\r`),
 *   and "Save as Page" Space KB creation with direct Toast deep link
 */
import { cleanup, computed, effect, type JSX, signal, Storage, Text, View } from "nsh";
import { Button, ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import { workbenchCommandEvent } from "../lib/shortcuts";
import {
  activeRouteParams,
  activeSpaceId,
  dataRefreshTick,
  narrowScreenCompactSecondary,
  navigate,
  newItemRequest,
  pushToast,
  subscribeEdgeEvent,
} from "../lib/store";
import { MOTION, resolveMotionStyle, ToneIcon, type ToneIconName, ToneTooltip } from "../ui";
import { createAgentWorkbenchStore, type InspectorTab } from "./agent/agentState";
import { AssetPreviewPane, type PreviewAssetItem } from "./agent/AssetPreviewPane";
import {
  BackgroundTaskOutputPane,
  type BackgroundTaskOutputSnapshot,
} from "./agent/BackgroundTaskOutputPane";
import { ChatStreamPane } from "./agent/ChatStreamPane";
import { DiffInspectorPane } from "./agent/DiffInspectorPane";
import {
  EffectiveRuntimePane,
  type EffectiveRuntimeSnapshot,
} from "./agent/EffectiveRuntimePane";
import { animateAgentLayout } from "./agent/motionPresets";
import {
  SessionDiagnosticsPane,
  type TurnDiagnosticEntry,
} from "./agent/SessionDiagnosticsPane";
import { SubagentInspectorPane } from "./agent/SubagentInspectorPane";
import {
  TerminalPane,
  type TerminalCommandInsertRequest,
  type TerminalPaneHandle,
} from "./agent/TerminalPane";
import { ThreadSidebarPane } from "./agent/ThreadSidebarPane";
import { WorktreeInspectorPane } from "./agent/WorktreeAndLimitsPane";
import type { UnifiedToolStep } from "./agent/zcodeChatModel";

type FixedDockTab = "diff" | "terminal" | "worktrees";
type DynamicDockTabId = "preview" | "subagent" | "runtime" | "diagnostics" | "bg-task";
type ActiveDockTab = FixedDockTab | DynamicDockTabId;

const SIDEBAR_DEFAULT_WIDTH = 264;
const SIDEBAR_MAGNET_THRESHOLD = 188;
const INSPECTOR_DEFAULT_WIDTH = 440;
const DOCK_PREFS_PREFIX = "fdbase.agent.paneLayout.v1:";

type ExtendedWorkbenchStore = ReturnType<typeof createAgentWorkbenchStore> & {
  turnDiagnostics?: () => TurnDiagnosticEntry[];
  effectiveRuntimeSnapshot?: () => EffectiveRuntimeSnapshot | null;
  currentConfigEpoch?: () => number | null;
  reconnectRequired?: () => boolean;
  inspectEffectiveRuntime?: () => Promise<EffectiveRuntimeSnapshot | null>;
  reconnectActiveSession?: () => Promise<void>;
  backgroundTaskSnapshot?: () => BackgroundTaskOutputSnapshot | null;
  fetchBackgroundTaskTail?: (
    taskId: string,
    maxBytes: number,
  ) => Promise<BackgroundTaskOutputSnapshot>;
  killBackgroundTask?: (taskId: string) => Promise<void>;
};

export function AgentWorkbenchView(): JSX.Element {
  const store = createAgentWorkbenchStore();
  const extStore = store as ExtendedWorkbenchStore;

  const searchFocusSeq = signal<number>(0);

  // ZC-17 Resizable split state (0ms drag, 180ms explicit toggle, magnetic collapse)
  const sidebarWidth = signal<number>(SIDEBAR_DEFAULT_WIDTH);
  const lastExpandedSidebarWidth = signal<number>(SIDEBAR_DEFAULT_WIDTH);
  const sidebarMagnetCollapsed = signal<boolean>(false);
  const inspectorWidth = signal<number>(INSPECTOR_DEFAULT_WIDTH);
  const inspectorFullWidth = signal<boolean>(false);

  // ZC-19/26/27/32 Dynamic ContextDock tabs state
  const openDynamicTabs = signal<DynamicDockTabId[]>([]);
  const activeDockTab = signal<ActiveDockTab>("diff");

  // AssetPreviewPane `path:line` focus state
  const previewFocusLine = signal<number | null>(null);
  const previewFocusEndLine = signal<number | null>(null);
  const previewFocusSeq = signal<number>(0);

  // DiffInspectorPane `revealLine` state
  const diffRevealLine = signal<number | null>(null);
  const diffRevealPath = signal<string | null>(null);
  const diffRevealSeq = signal<number>(0);

  // TerminalPane imperative handle + declarative fallback (`ZC-03`)
  let terminalHandle: TerminalPaneHandle | null = null;
  const pendingTerminalCmd = signal<TerminalCommandInsertRequest | null>(null);
  let terminalCmdSeq = 0;

  // Dynamic tab payloads
  const inspectedSubagent = signal<UnifiedToolStep | null>(null);
  const localRuntimeSnapshot = signal<EffectiveRuntimeSnapshot | null>(null);
  const runtimeLoading = signal(false);
  const runtimeError = signal<string | null>(null);
  const reconnecting = signal(false);

  let lastNewItemSeq = newItemRequest().seq;
  let lastCmdSeq = workbenchCommandEvent()?.seq ?? 0;

  const isEn = () => resolvedLocale() === "en";

  // Hydrate per-Space split sizes
  effect(() => {
    const sid = activeSpaceId();
    if (!sid) return;
    void Storage.getItem(`${DOCK_PREFS_PREFIX}${sid}`)
      .then((raw) => {
        if (!raw) return;
        const parsed = JSON.parse(raw) as {
          sidebarWidth?: number;
          inspectorWidth?: number;
          sidebarCollapsed?: boolean;
        };
        if (typeof parsed.sidebarWidth === "number" && parsed.sidebarWidth >= 200) {
          sidebarWidth.set(Math.min(380, parsed.sidebarWidth));
          lastExpandedSidebarWidth.set(Math.min(380, parsed.sidebarWidth));
        }
        if (typeof parsed.inspectorWidth === "number" && parsed.inspectorWidth >= 360) {
          inspectorWidth.set(Math.min(720, parsed.inspectorWidth));
        }
        if (typeof parsed.sidebarCollapsed === "boolean") {
          sidebarMagnetCollapsed.set(parsed.sidebarCollapsed);
        }
      })
      .catch(() => undefined);
  });

  const persistPanePrefs = () => {
    const sid = activeSpaceId();
    if (!sid) return;
    void Storage.setItem(
      `${DOCK_PREFS_PREFIX}${sid}`,
      JSON.stringify({
        sidebarWidth: lastExpandedSidebarWidth(),
        inspectorWidth: inspectorWidth(),
        sidebarCollapsed: sidebarMagnetCollapsed(),
      }),
    ).catch(() => undefined);
  };

  // Sync legacy `store.inspectorTab` changes (e.g. from Slash `/diff`, `/terminal`, `/preview`, `openFdbAssetPreview`)
  effect(() => {
    const storeTab = store.inspectorTab();
    if (storeTab === "preview") {
      if (!openDynamicTabs().includes("preview")) {
        openDynamicTabs.update((tabs) => [...tabs, "preview"]);
      }
      activeDockTab.set("preview");
    } else if (storeTab === "diff" || storeTab === "terminal" || storeTab === "worktrees") {
      activeDockTab.set(storeTab);
    }
  });

  // Also ensure `preview` dynamic tab opens whenever `store.previewAsset()` gets populated
  effect(() => {
    if (store.previewAsset() && store.inspectorOpen() && store.inspectorTab() === "preview") {
      if (!openDynamicTabs().includes("preview")) {
        openDynamicTabs.update((tabs) => [...tabs, "preview"]);
      }
      activeDockTab.set("preview");
    }
  });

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

  // Honor `⇧⌘F` Inspector full-width toggle (when inspector open) & `⌃T` terminal shortcut
  effect(() => {
    const ev = workbenchCommandEvent();
    if (!ev || ev.seq <= lastCmdSeq) return;
    lastCmdSeq = ev.seq;
    if (ev.id === "toggleTerminal") {
      openDockTab("terminal");
    }
  });

  const stopEdgeSub = subscribeEdgeEvent("*", (ev) => {
    store.handleEdgeEvent(ev);
  });

  cleanup(() => {
    stopEdgeSub();
    store.dispose();
  });

  const ensureDynamicTab = (id: DynamicDockTabId) => {
    if (!openDynamicTabs().includes(id)) {
      openDynamicTabs.update((tabs) => [...tabs, id]);
    }
  };

  const closeDynamicTab = (id: DynamicDockTabId) => {
    openDynamicTabs.update((tabs) => tabs.filter((tId) => tId !== id));
    if (activeDockTab() === id) {
      activeDockTab.set("diff");
      store.inspectorTab.set("diff");
    }
  };

  const loadEffectiveRuntimeSnapshot = async () => {
    runtimeLoading.set(true);
    runtimeError.set(null);
    try {
      if (extStore.inspectEffectiveRuntime) {
        const snap = await extStore.inspectEffectiveRuntime();
        if (snap) localRuntimeSnapshot.set(snap);
      } else {
        const engineId = store.selectedEngineId();
        const engine = engineId.startsWith("harness:") ? engineId.slice("harness:".length) : "zeroclaw";
        const snap = await nativeBridge.harnessInspectEffectiveRuntime({
          engine,
          cwd: store.terminalCwd() || store.repoRoot() || ".",
          model: store.selectedModelId() ?? undefined,
          reasoningEffort: store.reasoningEffort(),
        });
        if (snap) {
          localRuntimeSnapshot.set(snap as unknown as EffectiveRuntimeSnapshot);
        }
      }
    } catch (err) {
      runtimeError.set(err instanceof Error ? err.message : String(err));
    } finally {
      runtimeLoading.set(false);
    }
  };

  const openDockTab = (tab: ActiveDockTab, skipLoad = false) => {
    const wasClosed = !store.inspectorOpen();
    if (wasClosed) {
      animateAgentLayout(180);
      store.inspectorOpen.set(true);
    }
    if (
      tab === "preview" ||
      tab === "subagent" ||
      tab === "runtime" ||
      tab === "diagnostics" ||
      tab === "bg-task"
    ) {
      ensureDynamicTab(tab);
    }
    activeDockTab.set(tab);
    if (tab === "preview" || tab === "diff" || tab === "terminal" || tab === "worktrees") {
      store.inspectorTab.set(tab as InspectorTab);
    }

    if (!skipLoad) {
      if (tab === "preview" && store.previewAsset()) {
        void store.refreshAssetPreview();
      }
      if (tab === "diff") void store.loadDiff();
      if (tab === "worktrees") {
        void store.loadWorktrees();
        void store.loadLimitsAndFallback();
      }
      if (tab === "runtime") {
        void loadEffectiveRuntimeSnapshot();
      }
    }
  };

  const handleInspectFile = async (relPath: string, line?: number, endLine?: number) => {
    const clean = relPath.trim().replace(/^\/+/, "");
    if (!clean) return;
    previewFocusLine.set(line ?? null);
    previewFocusEndLine.set(endLine ?? null);
    previewFocusSeq.update((n) => n + 1);

    const root = store.repoRoot().trim();
    const isDirty = store.diffFiles().some((f) => f.path === clean || f.path.endsWith(`/${clean}`));

    openDockTab("preview", true);
    store.previewLoading.set(true);
    store.previewError.set(null);
    try {
      const res = await nativeBridge.workspaceReadFile(root || ".", clean);
      const baseName = clean.split("/").pop() || clean;
      store.previewAsset.set({
        uri: `file://${clean}`,
        kind: "code",
        id: clean,
        title: baseName,
        subtitle: clean,
        content: res.content,
        relPath: clean,
        dirty: isDirty,
      });
    } catch (err) {
      store.previewError.set(err instanceof Error ? err.message : String(err));
    } finally {
      store.previewLoading.set(false);
    }
  };

  const handleOpenDiffInspector = (relPath?: string, line?: number) => {
    if (relPath) {
      store.selectedDiffPath.set(relPath);
      diffRevealPath.set(relPath);
    }
    if (typeof line === "number" && line > 0) {
      diffRevealLine.set(line);
      diffRevealSeq.update((n) => n + 1);
    }
    openDockTab("diff");
  };

  const handleInspectSubagent = (step: UnifiedToolStep) => {
    inspectedSubagent.set(step);
    openDockTab("subagent", true);
  };

  /** ZC-03: Opens terminal tab and writes raw text to PTY — NEVER appends `\r` or `\n`. */
  const handleInsertToTerminal = (command: string) => {
    const sanitized = command.replace(/[\r\n]+$/g, "");
    if (!sanitized) return;
    openDockTab("terminal", true);
    if (terminalHandle) {
      void terminalHandle.insertCommandText(sanitized);
    } else {
      terminalCmdSeq += 1;
      pendingTerminalCmd.set({ text: sanitized, seq: terminalCmdSeq });
    }
  };

  /** ZC-03: Saves a code block as a Space KB Page and offers a one-click jump Toast. */
  const handleSaveAsPage = async (code: string, language: string) => {
    const sid = activeSpaceId();
    if (!sid || !code.trim()) return;
    const langTag = (language || "text").trim();
    const convTitle = store.activeConversation()?.title?.trim();
    const title = convTitle
      ? `${convTitle} (${langTag})`
      : isEn()
        ? `Code snippet (${langTag})`
        : `代码片段（${langTag}）`;
    const markdown = `# ${title}\n\n\`\`\`${langTag}\n${code}\n\`\`\`\n`;
    try {
      const created = await apiClient.createKbNode(sid, {
        title,
        kind: "page",
        content_markdown: markdown,
      });
      pushToast({
        title: isEn() ? `Saved "${created.title}" to Pages` : `已保存为文档「${created.title}」`,
        severity: "success",
        actionLabel: isEn() ? "Open Page" : "前往查看",
        onAction: () => {
          navigate("workspace", { workspaceKind: "page", pageId: created.id });
        },
        timeout: 6000,
      });
    } catch (err) {
      pushToast({
        title: isEn() ? "Failed to save as page" : "保存为文档失败",
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const previewAssetIsDirty = computed<boolean>(() => {
    const asset = store.previewAsset();
    if (!asset) return false;
    if (asset.dirty) return true;
    const rel = asset.relPath || (asset.uri.startsWith("file://") ? asset.uri.slice(7) : "");
    if (!rel) return false;
    return store.diffFiles().some((f) => f.path === rel || f.path.endsWith(`/${rel}`));
  });

  const effectiveRuntimeSnap = computed<EffectiveRuntimeSnapshot | null>(
    () => store.effectiveRuntime() ?? localRuntimeSnapshot(),
  );

  const sidebarVisible = computed<boolean>(
    () => !sidebarMagnetCollapsed() && !narrowScreenCompactSecondary() && !inspectorFullWidth(),
  );

  const dynamicTabMeta = (id: DynamicDockTabId): { label: string; icon: ToneIconName; testID: string } => {
    switch (id) {
      case "preview":
        return {
          label: t("agent.inspector.preview"),
          icon: "eye",
          testID: "inspector-tab-preview",
        };
      case "subagent":
        return {
          label: isEn() ? "Subagent" : "子代理",
          icon: "layers",
          testID: "inspector-tab-subagent",
        };
      case "runtime":
        return {
          label: isEn() ? "Runtime" : "运行环境",
          icon: "sliders-horizontal",
          testID: "inspector-tab-runtime",
        };
      case "diagnostics":
        return {
          label: isEn() ? "Diagnostics" : "会话诊断",
          icon: "info",
          testID: "inspector-tab-diagnostics",
        };
      case "bg-task":
        return {
          label: isEn() ? "Background" : "后台输出",
          icon: "terminal",
          testID: "inspector-tab-bg-task",
        };
    }
  };

  const fixedTabs = (): { id: FixedDockTab; label: string; testID: string }[] => [
    { id: "diff", label: t("agent.inspector.diff"), testID: "inspector-tab-diff" },
    { id: "terminal", label: t("agent.inspector.terminal"), testID: "inspector-tab-terminal" },
    { id: "worktrees", label: t("agent.inspector.worktrees"), testID: "inspector-tab-worktrees" },
  ];

  return (
    <View testID="agent-workbench-view" class="flex-1 bg-background flex-row min-w-0">
      {/* Compact Sidebar Restore Button when Magnetically Collapsed */}
      <If when={sidebarMagnetCollapsed() && !narrowScreenCompactSecondary() && !inspectorFullWidth()}>
        <View class="w-9 border-r border-border bg-sidebar py-3 items-center shrink-0">
          <Button
            testID="agent-sidebar-restore-btn"
            accessibilityLabel={isEn() ? "Expand conversations" : "展开对话列表"}
            tooltip={
              <ToneTooltip
                label={isEn() ? "Expand conversations" : "展开对话列表"}
                placement="right"
              />
            }
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => {
              animateAgentLayout(180);
              sidebarMagnetCollapsed.set(false);
              sidebarWidth.set(lastExpandedSidebarWidth());
              persistPanePrefs();
            }}
            class="w-7 h-7 rounded-[8px] items-center justify-center hover:bg-tint-field"
          >
            <ToneIcon name="panel-left" size={14} class="tint-ink-secondary" />
          </Button>
        </View>
      </If>

      <ResizablePanelGroup
        axis="horizontal"
        handleClass="bg-border group-hover:bg-outline group-active:bg-ring"
        handleThumbClass="h-6 w-[3px] rounded-full bg-ink-tertiary opacity-0 group-hover:opacity-60"
        handleAccessibilityLabel={isEn() ? "Resize panel" : "调整分栏宽度"}
        class="flex-1 min-w-0 h-full"
      >
        {/* Left Thread Sidebar Panel (Magnetic collapse remembering lastExpandedWidth) */}
        <ResizablePanel
          fixed={true}
          size={sidebarWidth()}
          minSize={180}
          maxSize={380}
          visible={sidebarVisible()}
          onResize={({ size }) => {
            if (size < SIDEBAR_MAGNET_THRESHOLD) {
              sidebarMagnetCollapsed.set(true);
              persistPanePrefs();
              return;
            }
            sidebarWidth.set(size);
            lastExpandedSidebarWidth.set(size);
            persistPanePrefs();
          }}
        >
          <ThreadSidebarPane
            store={store}
            searchFocusSeq={searchFocusSeq()}
            onRequestCollapse={() => {
              animateAgentLayout(180);
              sidebarMagnetCollapsed.set(true);
              persistPanePrefs();
            }}
          />
        </ResizablePanel>

        {/* Center Chat Stream Panel (min-w-[360px], hidden only when Inspector is Full-Width) */}
        <ResizablePanel
          minSize={360}
          visible={!inspectorFullWidth() || !store.inspectorOpen()}
        >
          <View class="flex-1 min-w-[360px] h-full">
            <ChatStreamPane
              store={store}
              onRequestSearchFocus={() => {
                if (sidebarMagnetCollapsed()) {
                  animateAgentLayout(180);
                  sidebarMagnetCollapsed.set(false);
                }
                searchFocusSeq.update((n) => n + 1);
              }}
              onInspectFile={(path, line, endLine) => void handleInspectFile(path, line, endLine)}
              onOpenDiffInspector={(path, line) => handleOpenDiffInspector(path, line)}
              onInspectSubagent={(step) => handleInspectSubagent(step)}
              onInsertToTerminal={(cmd) => handleInsertToTerminal(cmd)}
              onSaveAsPage={(code, lang) => handleSaveAsPage(code, lang)}
              onOpenEffectiveRuntime={() => openDockTab("runtime")}
              onOpenDiagnostics={() => openDockTab("diagnostics", true)}
            />
          </View>
        </ResizablePanel>

        {/* Right ContextDock Panel (3 Fixed Tabs + Dynamic Closable Tabs; inner min-w-[360px]) */}
        <ResizablePanel
          fixed={!inspectorFullWidth()}
          size={inspectorFullWidth() ? undefined : inspectorWidth()}
          minSize={360}
          maxSize={inspectorFullWidth() ? undefined : 760}
          visible={store.inspectorOpen()}
          onResize={({ size }) => {
            if (!inspectorFullWidth() && size >= 360) {
              inspectorWidth.set(size);
              persistPanePrefs();
            }
          }}
        >
          <If when={store.inspectorOpen()}>
            <View
              testID="agent-inspector-pane"
              class="flex-1 min-w-[360px] h-full bg-background flex-col"
            >
              {/* ContextDock Tab Bar: 3 Fixed Tabs + Dynamic Closable Tabs + Full-Width & Close */}
              <View class="min-h-[52px] px-2.5 py-2 border-b border-border flex-row flex-wrap items-center justify-between gap-1.5 shrink-0">
                <View class="flex-row flex-wrap items-center gap-1 flex-1 min-w-0">
                  <Each of={fixedTabs()} key={(tab) => tab.id}>
                    {(tab) => {
                      const active = () => activeDockTab() === tab().id;
                      return (
                        <Button
                          testID={tab().testID}
                          selected={active()}
                          style={resolveMotionStyle(MOTION.hover)}
                          onPress={() => openDockTab(tab().id)}
                          class={`h-7 px-2.5 rounded-[8px] items-center justify-center shrink-0 focus-visible:outline-2 focus-visible:outline-ring ${
                            active()
                              ? "bg-tint-strong"
                              : "bg-transparent hover:bg-tint-field"
                          }`}
                        >
                          <Text
                            class={`text-xs ${
                              active() ? "font-medium text-foreground" : "text-ink-secondary"
                            }`}
                          >
                            {tab().label}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>

                  <Each of={openDynamicTabs()} key={(id) => id}>
                    {(id) => {
                      const meta = () => dynamicTabMeta(id());
                      const active = () => activeDockTab() === id();
                      return (
                        <View
                          style={resolveMotionStyle(MOTION.hover)}
                          class={`h-7 pl-2 pr-1 rounded-[8px] flex-row items-center gap-1 shrink-0 ${
                            active() ? "bg-tint-strong" : "bg-tint-field"
                          }`}
                        >
                          <Button
                            testID={meta().testID}
                            selected={active()}
                            onPress={() => openDockTab(id(), true)}
                            class="flex-row items-center gap-1 bg-transparent"
                          >
                            <ToneIcon
                              name={meta().icon}
                              size={12}
                              class={active() ? "tint-foreground" : "tint-ink-secondary"}
                            />
                            <Text
                              class={`text-xs ${
                                active() ? "font-medium text-foreground" : "text-ink-secondary"
                              }`}
                            >
                              {meta().label}
                            </Text>
                          </Button>
                          <Button
                            testID={`${meta().testID}-close`}
                            accessibilityLabel={t("common.close")}
                            onPress={() => closeDynamicTab(id())}
                            class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong"
                          >
                            <ToneIcon name="x" size={10} class="tint-ink-tertiary" />
                          </Button>
                        </View>
                      );
                    }}
                  </Each>
                </View>

                <View class="flex-row items-center gap-1 shrink-0">
                  <Button
                    testID="inspector-diagnostics-btn"
                    accessibilityLabel={isEn() ? "Session diagnostics" : "会话诊断"}
                    tooltip={
                      <ToneTooltip
                        label={isEn() ? "Session diagnostics" : "会话诊断"}
                        placement="bottom"
                      />
                    }
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => openDockTab("diagnostics", true)}
                    class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${
                      activeDockTab() === "diagnostics"
                        ? "bg-tint-strong"
                        : "hover:bg-tint-field"
                    }`}
                  >
                    <ToneIcon name="info" size={13} class="tint-ink-secondary" />
                  </Button>

                  <Button
                    testID="inspector-expand-btn"
                    accessibilityLabel={
                      inspectorFullWidth()
                        ? isEn()
                          ? "Restore split view"
                          : "恢复分屏宽度"
                        : isEn()
                          ? "Expand inspector full width"
                          : "全宽展开检查器"
                    }
                    tooltip={
                      <ToneTooltip
                        label={
                          inspectorFullWidth()
                            ? isEn()
                              ? "Restore split"
                              : "恢复分屏"
                            : isEn()
                              ? "Full width"
                              : "全宽展开"
                        }
                        shortcut="⇧⌘F"
                        placement="bottom"
                      />
                    }
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => {
                      animateAgentLayout(180);
                      inspectorFullWidth.update((v) => !v);
                    }}
                    class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${
                      inspectorFullWidth() ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                  >
                    <ToneIcon
                      name={inspectorFullWidth() ? "minimize-2" : "maximize-2"}
                      size={13}
                      class="tint-ink-secondary"
                    />
                  </Button>

                  <Button
                    accessibilityLabel={t("agent.inspector.closeA11y")}
                    testID="inspector-close-btn"
                    tooltip={
                      <ToneTooltip label={t("nav.closeInspector")} shortcut="⌘J" placement="bottom" />
                    }
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => {
                      animateAgentLayout(180);
                      inspectorFullWidth.set(false);
                      store.inspectorOpen.set(false);
                    }}
                    class="w-7 h-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                  >
                    <ToneIcon name="x" size={14} class="tint-ink-secondary" />
                  </Button>
                </View>
              </View>

              {/* Active Dock Pane Body */}
              <If when={activeDockTab() === "diff"}>
                <DiffInspectorPane
                  store={store}
                  revealLine={diffRevealLine()}
                  revealPath={diffRevealPath()}
                  revealRequestId={diffRevealSeq()}
                  onAcceptDiff={() => void store.acceptCurrentDiff()}
                  onRejectDiff={() => void store.rejectCurrentDiff()}
                />
              </If>

              <If when={activeDockTab() === "terminal"}>
                <TerminalPane
                  store={store}
                  handleRef={(handle) => {
                    terminalHandle = handle;
                  }}
                  pendingCommandInsert={pendingTerminalCmd()}
                />
              </If>

              <If when={activeDockTab() === "worktrees"}>
                <WorktreeInspectorPane
                  store={store}
                  onOpenDiff={() => openDockTab("diff", true)}
                />
              </If>

              <If when={activeDockTab() === "preview"}>
                <AssetPreviewPane
                  asset={store.previewAsset()}
                  loading={store.previewLoading()}
                  error={store.previewError()}
                  focusLine={previewFocusLine()}
                  focusEndLine={previewFocusEndLine()}
                  focusRequestId={previewFocusSeq()}
                  isDirty={previewAssetIsDirty()}
                  onViewUncommittedDiff={(asset: PreviewAssetItem, revealLine?: number | null) => {
                    const rel =
                      asset.relPath || (asset.uri.startsWith("file://") ? asset.uri.slice(7) : undefined);
                    handleOpenDiffInspector(rel, revealLine ?? undefined);
                  }}
                  onRetry={() => void store.refreshAssetPreview()}
                  onRefresh={() => void store.refreshAssetPreview()}
                  onOpenInWorkspace={() => store.openPreviewInWorkspace()}
                  testIDPrefix="agent-asset-preview"
                />
              </If>

              <If when={activeDockTab() === "subagent"}>
                <SubagentInspectorPane
                  subagent={inspectedSubagent()}
                  onInspectFile={(path: string, line?: number) => void handleInspectFile(path, line)}
                  onOpenDiffInspector={(path: string) => handleOpenDiffInspector(path)}
                  onClose={() => closeDynamicTab("subagent")}
                  testIDPrefix="agent-subagent-inspector"
                />
              </If>

              <If when={activeDockTab() === "runtime"}>
                <EffectiveRuntimePane
                  snapshot={effectiveRuntimeSnap()}
                  loading={store.effectiveRuntimeLoading() || runtimeLoading()}
                  error={store.effectiveRuntimeError() ?? runtimeError()}
                  currentConfigEpoch={store.latestConfigEpoch()}
                  reconnectRequired={store.reconnectRequired()}
                  reconnecting={store.reconnectingRuntime() || reconnecting()}
                  onRefresh={() => void loadEffectiveRuntimeSnapshot()}
                  onReconnect={async () => {
                    reconnecting.set(true);
                    try {
                      await store.reconnectLocalRuntime();
                      await loadEffectiveRuntimeSnapshot();
                    } finally {
                      reconnecting.set(false);
                    }
                  }}
                  testIDPrefix="agent-effective-runtime"
                />
              </If>

              <If when={activeDockTab() === "diagnostics"}>
                <SessionDiagnosticsPane
                  conversationTitle={store.activeConversation()?.title}
                  turns={extStore.turnDiagnostics?.() ?? []}
                  testIDPrefix="agent-session-diagnostics"
                />
              </If>

              <If when={activeDockTab() === "bg-task"}>
                <BackgroundTaskOutputPane
                  taskId={extStore.backgroundTaskSnapshot?.()?.taskId ?? null}
                  visible={store.inspectorOpen() && activeDockTab() === "bg-task"}
                  initialSnapshot={extStore.backgroundTaskSnapshot?.() ?? null}
                  fetchTail={extStore.fetchBackgroundTaskTail}
                  onKill={extStore.killBackgroundTask}
                  onClose={() => closeDynamicTab("bg-task")}
                  testIDPrefix="agent-bg-task-output"
                />
              </If>
            </View>
          </If>
        </ResizablePanel>
      </ResizablePanelGroup>
    </View>
  );
}
