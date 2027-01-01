/**
 * useHomeCanvasController — High-cohesion state, SWR cache, persistence,
 * multi-step undo, single-widget refresh, and multi-canvas lifecycle controller
 * for HomeView (ADR-0004 Wave 2).
 */
import { cleanup, computed, effect, signal } from "nsh";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  activeSpaceId,
  currentUser,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
  quickCaptureOpen,
} from "../../lib/store";
import type {
  ApprovalItem,
  CanvasLayout,
  CanvasRecord,
  CanvasSourcesResponse,
  CanvasWidgetItem,
  ConversationItem,
  KbNode,
  ResolvedWidgetData,
  TableSchema,
  WidgetChecklistItem,
  WidgetDensity,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { animateLayout } from "../../ui";
import type { CanvasIntentResult } from "./canvasIntentEngine";
import {
  buildHomeTemplateLayout,
  compactGridLayout,
  createDefaultCanvasRecord,
  createDefaultHomeLayout,
  findNextFreeSlot,
  getBuiltinWidgetSources,
  type HomeTemplateId,
  loadLocalCanvases,
  type LocalWorkspaceSnapshot,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  resolveWidgetQuickAddRoute,
  resolveWidgetsLocally,
  saveLocalCanvases,
  shiftWidgetOrder,
} from "./defaults";
import type { WidgetInteractionHandlers } from "./WidgetPrimitives";

const SSE_THROTTLE_MS = 300;
const MAX_UNDO_STEPS = 20;

const PLACEHOLDER_LOCAL_USER_NAMES = new Set([
  "",
  "本机用户",
  "local machine",
  "我的本机",
  "this mac",
]);

const ZH_WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;
const EN_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const EN_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function timeGreeting(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour < 12) return t("home.greetingMorning");
  if (hour < 18) return t("home.greetingAfternoon");
  return t("home.greetingEvening");
}

/** Formats the soft date subtitle used when no real user nickname is configured. */
export function formatSoftDateSubtitle(now: Date = new Date()): string {
  if (isZhLocale()) {
    return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${ZH_WEEKDAYS[now.getDay()]}`;
  }
  return `${EN_WEEKDAYS[now.getDay()]}, ${EN_MONTHS[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;
}

/**
 * Computes the top header subtitle:
 * - Strips placeholder local names (`本机用户` / `Local Machine` / `我的本机` / empty) → soft date subtitle.
 * - Keeps time-of-day greeting when a real nickname is set.
 */
export function formatHomeSubtitle(userName?: string | null, now: Date = new Date()): string {
  const trimmed = (userName ?? "").trim();
  if (PLACEHOLDER_LOCAL_USER_NAMES.has(trimmed.toLowerCase())) {
    return formatSoftDateSubtitle(now);
  }
  return isZhLocale() ? `${timeGreeting(now)}，${trimmed}` : `${timeGreeting(now)}, ${trimmed}`;
}

/**
 * Verified deep-link dispatcher for Home widget items & header open buttons (T7).
 * Guarantees exact `pageId` / `conversationId` / `tableId` passthrough and explicit
 * navigation or Toast feedback for every plugin route (zero dead buttons).
 */
export function dispatchHomeWidgetUri(uri: string): void {
  const trimmed = uri.trim();
  if (!trimmed) return;
  const clean = trimmed
    .replace(/^fdb:\/\/[^/]+\//i, "")
    .replace(/^\/?spaces\/[^/]+\//i, "")
    .replace(/^\/+/, "");
  const parts = clean.split("/").filter(Boolean);
  const section = (parts[0] ?? "").toLowerCase();
  const id =
    section === "kb" && parts[1]?.toLowerCase() === "documents"
      ? parts[2]
      : parts[1];

  switch (section) {
    case "kb":
    case "pages":
    case "page":
    case "documents":
    case "document":
    case "workspace":
      navigate("pages", id ? { pageId: id } : {});
      return;
    case "chat":
    case "agent":
    case "conversations":
    case "conversation":
      navigate("agent", id ? { conversationId: id } : {});
      return;
    case "tables":
    case "table":
      navigate("tables", id ? { tableId: id } : {});
      return;
    case "files":
    case "file":
      navigate("files", id ? { fileId: id } : {});
      return;
    case "bots":
    case "bot":
    case "triggers":
      navigate("bots", id ? { botId: id } : {});
      return;
    case "memory":
    case "memories":
      navigate("memory");
      return;
    case "plugins":
    case "plugin":
      navigate("plugins");
      return;
    case "settings":
    case "usage":
      navigate("settings");
      return;
    case "calendar":
      navigate("pages", id ? { pageId: id } : {});
      pushToast({
        title: isZhLocale() ? "已打开日程关联工作区" : "Opened workspace for calendar schedule",
        severity: "neutral",
      });
      return;
    case "meetings":
      navigate("pages", id ? { pageId: id } : {});
      pushToast({
        title: isZhLocale() ? "已打开会议纪要工作区" : "Opened workspace for meeting notes",
        severity: "neutral",
      });
      return;
    case "workflows":
      navigate("plugins");
      pushToast({
        title: isZhLocale() ? "工作流在插件中心查看与管理" : "View and manage workflows in Plugin Center",
        severity: "neutral",
      });
      return;
    case "projects":
      navigate("tables", id ? { tableId: id } : {});
      pushToast({
        title: isZhLocale() ? "已打开项目多维表视图" : "Opened project tables view",
        severity: "neutral",
      });
      return;
    default:
      pushToast({
        title: isZhLocale()
          ? `暂未启用「${section || trimmed}」独立视图`
          : `No standalone view enabled for "${section || trimmed}"`,
        severity: "neutral",
      });
  }
}

export interface SpaceHomeSnapshot {
  canvases: CanvasRecord[];
  activeCanvasId: string;
  remoteCanvasAvailable: boolean;
  sources: CanvasSourcesResponse;
  resolvedMap: Record<string, ResolvedWidgetData>;
  docs: KbNode[];
  tables: TableSchema[];
  conversations: ConversationItem[];
  approvals: ApprovalItem[];
  updatedAt: number;
}

/** Module-level SWR cache keyed by `spaceId` for 0ms skeleton-free re-entry. */
const spaceSwrCache = new Map<string, SpaceHomeSnapshot>();

/** Clears the module-level Home SWR cache (used for test isolation & logout). */
export function clearHomeSwrCache(): void {
  spaceSwrCache.clear();
}

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

function cloneLayout(layout: CanvasLayout): CanvasLayout {
  return {
    ...layout,
    widgets: layout.widgets.map((w) => ({
      ...w,
      appearance: w.appearance ? { ...w.appearance } : undefined,
      config: w.config ? { ...w.config } : undefined,
      supported_sizes: w.supported_sizes ? [...w.supported_sizes] : undefined,
    })),
  };
}

export interface UseHomeCanvasControllerOptions {
  onDispatchUri: (uri: string) => void;
}

export function useHomeCanvasController(options: UseHomeCanvasControllerOptions) {
  const initialSpaceId = activeSpaceId();
  const initialCached = spaceSwrCache.get(initialSpaceId);

  const docs = signal<KbNode[]>(initialCached?.docs ?? []);
  const tables = signal<TableSchema[]>(initialCached?.tables ?? []);
  const conversations = signal<ConversationItem[]>(initialCached?.conversations ?? []);
  const approvals = signal<ApprovalItem[]>(initialCached?.approvals ?? []);
  const loading = signal<boolean>(!initialCached);
  const loadError = signal<string | null>(null);

  const canvases = signal<CanvasRecord[]>(initialCached?.canvases ?? []);
  const activeCanvasId = signal<string>(initialCached?.activeCanvasId ?? "");
  const remoteCanvasAvailable = signal<boolean>(initialCached?.remoteCanvasAvailable ?? true);
  const sources = signal<CanvasSourcesResponse>(
    initialCached?.sources ?? { builtins: [], tables: [], plugins: [] },
  );
  const resolvedMap = signal<Record<string, ResolvedWidgetData>>(
    initialCached?.resolvedMap ?? {},
  );
  const refreshingIds = signal<ReadonlySet<string>>(new Set());
  const undoStack = signal<CanvasLayout[]>([]);

  const editMode = signal<boolean>(false);
  const galleryOpen = signal<boolean>(false);

  // Quick Create Page Dialog (preserves ⌘N & direct creation workflow)
  const createPageOpen = signal<boolean>(false);
  const draftPageTitle = signal<string>("");
  const creatingPage = signal<boolean>(false);
  const createPageError = signal<string | null>(null);

  // New Home Canvas Page Dialog
  const createCanvasOpen = signal<boolean>(false);
  const draftCanvasTitle = signal<string>("");
  const draftCanvasTemplate = signal<HomeTemplateId>("overview");
  const creatingCanvas = signal<boolean>(false);

  let loadedSpaceId: string | null = initialSpaceId;
  let initialized = false;
  let lastRefreshTick = dataRefreshTick();
  let sseThrottleTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (sseThrottleTimer) {
      clearTimeout(sseThrottleTimer);
      sseThrottleTimer = null;
    }
  });

  const activeCanvas = computed<CanvasRecord | null>(() => {
    const list = canvases();
    if (list.length === 0) return null;
    const id = activeCanvasId();
    return list.find((c) => c.id === id) ?? list[0];
  });

  const activeLayout = computed<CanvasLayout>(
    () => activeCanvas()?.layout ?? { version: 1, columns: 4, widgets: [] },
  );

  const activeWidgets = computed<CanvasWidgetItem[]>(() => activeLayout().widgets);
  const canUndo = computed<boolean>(() => undoStack().length > 0);

  const buildSnapshot = (spaceId: string = activeSpaceId()): LocalWorkspaceSnapshot => ({
    spaceId,
    docs: docs(),
    tables: tables(),
    conversations: conversations(),
    approvals: approvals(),
    userRole: currentUser()?.role,
  });

  const writeSwrCache = (spaceId: string = activeSpaceId()) => {
    if (canvases().length === 0) return;
    spaceSwrCache.set(spaceId, {
      canvases: canvases(),
      activeCanvasId: activeCanvasId(),
      remoteCanvasAvailable: remoteCanvasAvailable(),
      sources: sources(),
      resolvedMap: resolvedMap(),
      docs: docs(),
      tables: tables(),
      conversations: conversations(),
      approvals: approvals(),
      updatedAt: Date.now(),
    });
  };

  const hydrateFromSwr = (spaceId: string): boolean => {
    const cached = spaceSwrCache.get(spaceId);
    if (!cached) return false;
    docs.set(cached.docs);
    tables.set(cached.tables);
    conversations.set(cached.conversations);
    approvals.set(cached.approvals);
    canvases.set(cached.canvases);
    activeCanvasId.set(cached.activeCanvasId);
    remoteCanvasAvailable.set(cached.remoteCanvasAvailable);
    sources.set(cached.sources);
    resolvedMap.set(cached.resolvedMap);
    loading.set(false);
    loadError.set(null);
    return true;
  };

  const resolveActiveCanvas = async (
    canvas: CanvasRecord,
    snapshot: LocalWorkspaceSnapshot,
    tryRemote: boolean,
  ): Promise<void> => {
    if (tryRemote && !canvas.id.startsWith("local-home-")) {
      try {
        const res = await apiClient.resolveCanvas(canvas.id, { layout: canvas.layout });
        const nextMap: Record<string, ResolvedWidgetData> = {};
        for (const item of res.widgets ?? []) {
          nextMap[item.widget_id] = item;
        }
        resolvedMap.set(nextMap);
        writeSwrCache(snapshot.spaceId);
        return;
      } catch {
        // Fallback to local resolution seamlessly
      }
    }
    const localMap = resolveWidgetsLocally(canvas.layout.widgets, snapshot);
    resolvedMap.set(localMap);
    writeSwrCache(snapshot.spaceId);
  };

  const loadWorkspace = async (spaceId: string, opts?: { silent?: boolean }): Promise<void> => {
    const silent = Boolean(opts?.silent);
    if (!silent) {
      loading.set(true);
      loadError.set(null);
    }
    try {
      const [docsRes, tablesRes, convsRes, approvalsRes, canvasesRes, sourcesRes] =
        await Promise.allSettled([
          apiClient.listKbDocuments(spaceId),
          apiClient.listTables(spaceId),
          apiClient.listConversations(spaceId),
          apiClient.listApprovals(spaceId),
          apiClient.listCanvases(spaceId, "home"),
          apiClient.listCanvasSources(spaceId),
        ]);

      if (!silent) {
        animateLayout(160);
      }

      const coreErrors: string[] = [];
      const nextDocs = docsRes.status === "fulfilled" ? docsRes.value : [];
      if (docsRes.status === "rejected") {
        coreErrors.push(
          docsRes.reason instanceof Error ? docsRes.reason.message : String(docsRes.reason),
        );
      }
      const nextTables = tablesRes.status === "fulfilled" ? tablesRes.value.tables ?? [] : [];
      if (tablesRes.status === "rejected") {
        coreErrors.push(
          tablesRes.reason instanceof Error ? tablesRes.reason.message : String(tablesRes.reason),
        );
      }
      const nextConvs =
        convsRes.status === "fulfilled" ? convsRes.value.conversations ?? [] : [];
      if (convsRes.status === "rejected") {
        coreErrors.push(
          convsRes.reason instanceof Error ? convsRes.reason.message : String(convsRes.reason),
        );
      }
      const nextApprovals =
        approvalsRes.status === "fulfilled" ? approvalsRes.value.approvals ?? [] : [];

      docs.set(nextDocs);
      tables.set(nextTables);
      conversations.set(nextConvs);
      approvals.set(nextApprovals);

      if (coreErrors.length > 0 && !silent) {
        loadError.set(coreErrors[0] || t("home.loadFailed"));
      } else if (coreErrors.length === 0) {
        loadError.set(null);
      }

      const fallbackSources = getBuiltinWidgetSources(nextTables);
      if (sourcesRes.status === "fulfilled") {
        const remote = sourcesRes.value;
        sources.set({
          builtins: remote.builtins.length > 0 ? remote.builtins : fallbackSources.builtins,
          tables: remote.tables.length > 0 ? remote.tables : fallbackSources.tables,
          plugins: remote.plugins.length > 0 ? remote.plugins : fallbackSources.plugins,
        });
      } else {
        sources.set(fallbackSources);
      }

      let loadedCanvases: CanvasRecord[];
      let isRemote = false;
      if (canvasesRes.status === "fulfilled" && canvasesRes.value.canvases.length > 0) {
        loadedCanvases = canvasesRes.value.canvases;
        isRemote = true;
      } else {
        loadedCanvases = (await loadLocalCanvases(spaceId)) ?? [createDefaultCanvasRecord(spaceId)];
        isRemote = false;
      }
      remoteCanvasAvailable.set(isRemote);
      canvases.set(loadedCanvases);
      loadedSpaceId = spaceId;

      const currentId = activeCanvasId();
      const chosen = loadedCanvases.find((c) => c.id === currentId) ?? loadedCanvases[0];
      activeCanvasId.set(chosen.id);

      await resolveActiveCanvas(
        chosen,
        {
          spaceId,
          docs: nextDocs,
          tables: nextTables,
          conversations: nextConvs,
          approvals: nextApprovals,
          userRole: currentUser()?.role,
        },
        isRemote,
      );
    } catch (err) {
      if (!silent) {
        loadError.set(err instanceof Error ? err.message : t("home.loadFailed"));
      }
    } finally {
      if (!silent) {
        loading.set(false);
      }
    }
  };

  // Initial load / space change (SWR instant hydrate) + 300ms throttled silent SSE refresh (T9)
  effect(() => {
    const spaceId = activeSpaceId();
    const tick = dataRefreshTick();

    if (!initialized) {
      initialized = true;
      loadedSpaceId = spaceId;
      lastRefreshTick = tick;
      const hitCache = Boolean(initialCached);
      void Promise.resolve().then(() => loadWorkspace(spaceId, { silent: hitCache }));
      return;
    }

    if (loadedSpaceId !== spaceId) {
      loadedSpaceId = spaceId;
      lastRefreshTick = tick;
      if (sseThrottleTimer) {
        clearTimeout(sseThrottleTimer);
        sseThrottleTimer = null;
      }
      void Promise.resolve().then(() => {
        undoStack.set([]);
        const hitCache = hydrateFromSwr(spaceId);
        return loadWorkspace(spaceId, { silent: hitCache });
      });
      return;
    }

    if (tick !== lastRefreshTick) {
      lastRefreshTick = tick;
      if (sseThrottleTimer) {
        clearTimeout(sseThrottleTimer);
      }
      sseThrottleTimer = setTimeout(() => {
        sseThrottleTimer = null;
        void loadWorkspace(spaceId, { silent: true });
      }, SSE_THROTTLE_MS);
    }
  });

  const openCreatePageDialog = () => {
    draftPageTitle.set("");
    createPageError.set(null);
    createPageOpen.set(true);
  };

  const openCreateCanvasDialog = () => {
    draftCanvasTitle.set("");
    draftCanvasTemplate.set("overview");
    createCanvasOpen.set(true);
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "home") {
        void Promise.resolve().then(() => openCreatePageDialog());
      }
    }
  });

  const persistLayout = async (
    nextLayout: CanvasLayout,
    opts?: { pushUndo?: boolean; toastMessage?: string; throwOnRemoteError?: boolean },
  ): Promise<void> => {
    const current = activeCanvas();
    if (!current) return;

    const previousList = canvases();
    const previousStack = undoStack();
    const spaceId = activeSpaceId();

    if (opts?.pushUndo !== false) {
      undoStack.update((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), cloneLayout(current.layout)]);
    }

    const optimistic: CanvasRecord = {
      ...current,
      layout: nextLayout,
      revision: current.revision + 1,
      updated_at: new Date().toISOString(),
    };
    const nextList = previousList.map((c) => (c.id === current.id ? optimistic : c));
    canvases.set(nextList);
    saveLocalCanvases(spaceId, nextList);

    const snapshot = buildSnapshot(spaceId);

    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        const saved = await apiClient.updateCanvas(current.id, {
          layout: nextLayout,
          expected_revision: current.revision,
        });
        const syncedList = canvases().map((c) => (c.id === saved.id ? saved : c));
        canvases.set(syncedList);
        saveLocalCanvases(spaceId, syncedList);
        await resolveActiveCanvas(saved, snapshot, true);
      } catch (err) {
        if (opts?.throwOnRemoteError) {
          canvases.set(previousList);
          undoStack.set(previousStack);
          saveLocalCanvases(spaceId, previousList);
          await resolveActiveCanvas(current, snapshot, false);
          pushToast({
            title: isZhLocale() ? "布局保存失败，已回滚" : "Failed to save layout; reverted",
            severity: "danger",
          });
          throw err;
        }
        await resolveActiveCanvas(optimistic, snapshot, false);
      }
    } else {
      await resolveActiveCanvas(optimistic, snapshot, false);
    }

    if (opts?.toastMessage) {
      pushToast({
        title: opts.toastMessage,
        severity: "neutral",
        actionLabel: t("common.undo"),
        onAction: () => void handleUndo(),
        timeout: 6000,
      });
    }
  };

  const handleRollbackLayout = (previousWidgets: CanvasWidgetItem[]) => {
    const current = activeCanvas();
    if (!current) return;
    const restored: CanvasRecord = {
      ...current,
      layout: { ...current.layout, widgets: previousWidgets },
    };
    const nextList = canvases().map((c) => (c.id === current.id ? restored : c));
    canvases.set(nextList);
    saveLocalCanvases(activeSpaceId(), nextList);
    void resolveActiveCanvas(restored, buildSnapshot(), false);
  };

  const handleUndo = async (): Promise<void> => {
    const current = activeCanvas();
    if (!current) return;
    const spaceId = activeSpaceId();

    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        const undone = await apiClient.undoCanvas(current.id);
        const synced = canvases().map((c) => (c.id === undone.id ? undone : c));
        canvases.set(synced);
        if (undoStack().length > 0) {
          undoStack.update((s) => s.slice(0, -1));
        }
        saveLocalCanvases(spaceId, synced);
        await resolveActiveCanvas(undone, buildSnapshot(spaceId), true);
        pushToast({ title: t("home.layoutUndone"), severity: "neutral" });
        return;
      } catch {
        // fall through to local undo stack
      }
    }

    const stack = undoStack();
    if (stack.length === 0) return;
    const previous = stack[stack.length - 1];
    undoStack.set(stack.slice(0, -1));
    await persistLayout(previous, { pushUndo: false });
    pushToast({ title: t("home.layoutUndone"), severity: "neutral" });
  };

  const handleResetDefault = async (): Promise<void> => {
    const current = activeCanvas();
    if (!current) return;
    const spaceId = activeSpaceId();

    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        undoStack.update((stack) => [...stack.slice(-(MAX_UNDO_STEPS - 1)), cloneLayout(current.layout)]);
        const reset = await apiClient.resetCanvas(current.id);
        const synced = canvases().map((c) => (c.id === reset.id ? reset : c));
        canvases.set(synced);
        saveLocalCanvases(spaceId, synced);
        await resolveActiveCanvas(reset, buildSnapshot(spaceId), true);
        pushToast({ title: t("home.layoutReset"), severity: "success" });
        return;
      } catch {
        // fall through to local reset
      }
    }
    await persistLayout(createDefaultHomeLayout(), {
      pushUndo: true,
      toastMessage: t("home.layoutReset"),
    });
  };

  const handleMoveWidget = (widgetId: string, x: number, y: number): Promise<void> => {
    const current = activeCanvas();
    if (!current) return Promise.resolve();
    const cols = current.layout.columns ?? 4;
    return persistLayout(
      {
        ...current.layout,
        widgets: moveWidgetToCell(current.layout.widgets, widgetId, x, y, cols),
      },
      { pushUndo: true, throwOnRemoteError: true },
    );
  };

  const handleResizeWidget = (widgetId: string, size: WidgetSize): Promise<void> => {
    const current = activeCanvas();
    if (!current) return Promise.resolve();
    const cols = current.layout.columns ?? 4;
    return persistLayout(
      {
        ...current.layout,
        widgets: resizeWidget(current.layout.widgets, widgetId, size, cols),
      },
      { pushUndo: true, throwOnRemoteError: true },
    );
  };

  const handleSurfaceChange = (widgetId: string, surface: WidgetSurface) => {
    const current = activeCanvas();
    if (!current) return;
    void persistLayout(
      {
        ...current.layout,
        widgets: current.layout.widgets.map((w) =>
          w.id === widgetId ? { ...w, appearance: { ...w.appearance, surface } } : w,
        ),
      },
      { pushUndo: true },
    );
  };

  const handleDensityChange = (widgetId: string, density: WidgetDensity) => {
    const current = activeCanvas();
    if (!current) return;
    void persistLayout(
      {
        ...current.layout,
        widgets: current.layout.widgets.map((w) =>
          w.id === widgetId ? { ...w, appearance: { ...w.appearance, density } } : w,
        ),
      },
      { pushUndo: true },
    );
  };

  const handleRenameWidget = (widgetId: string, title: string) => {
    const trimmed = title.trim();
    const current = activeCanvas();
    if (!current || !trimmed) return;
    void persistLayout(
      {
        ...current.layout,
        widgets: current.layout.widgets.map((w) =>
          w.id === widgetId ? { ...w, title: trimmed } : w,
        ),
      },
      {
        pushUndo: true,
        toastMessage: isZhLocale()
          ? `已重命名为「${trimmed}」`
          : `Renamed to "${trimmed}"`,
      },
    );
  };

  const handleDuplicateWidget = (widgetId: string) => {
    const current = activeCanvas();
    if (!current) return;
    const source = current.layout.widgets.find((w) => w.id === widgetId);
    if (!source) return;
    const cols = current.layout.columns ?? 4;
    const slot = findNextFreeSlot(current.layout.widgets, source.size, cols);
    const copyTitle = source.title
      ? isZhLocale()
        ? `${source.title} 副本`
        : `${source.title} Copy`
      : undefined;
    const duplicated: CanvasWidgetItem = {
      ...source,
      id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      title: copyTitle,
      x: slot.x,
      y: slot.y,
      appearance: source.appearance ? { ...source.appearance } : undefined,
      config: source.config ? { ...source.config } : undefined,
    };
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid([...current.layout.widgets, duplicated], cols),
      },
      {
        pushUndo: true,
        toastMessage: isZhLocale()
          ? `已复制「${source.title || source.source_id}」`
          : `Duplicated "${source.title || source.source_id}"`,
      },
    );
  };

  const handleRemoveWidget = (widgetId: string) => {
    const current = activeCanvas();
    if (!current) return;
    const cols = current.layout.columns ?? 4;
    const removed = current.layout.widgets.find((w) => w.id === widgetId);
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid(
          current.layout.widgets.filter((w) => w.id !== widgetId),
          cols,
        ),
      },
      {
        pushUndo: true,
        toastMessage: removed
          ? t("widget.removedToast", { title: removed.title || removed.source_id })
          : undefined,
      },
    );
  };

  const handleShiftOrder = (widgetId: string, delta: -1 | 1) => {
    const current = activeCanvas();
    if (!current) return;
    const cols = current.layout.columns ?? 4;
    void persistLayout(
      {
        ...current.layout,
        widgets: shiftWidgetOrder(current.layout.widgets, widgetId, delta, cols),
      },
      { pushUndo: true },
    );
  };

  const handleAddWidget = (item: Omit<CanvasWidgetItem, "id" | "x" | "y">) => {
    const current = activeCanvas();
    if (!current) return;
    const cols = current.layout.columns ?? 4;
    const slot = findNextFreeSlot(current.layout.widgets, item.size, cols);
    const created: CanvasWidgetItem = {
      ...item,
      id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      x: slot.x,
      y: slot.y,
    };
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid([...current.layout.widgets, created], cols),
      },
      {
        pushUndo: true,
        toastMessage: t("widget.addedToast", { title: created.title || created.source_id }),
      },
    );
  };

  const handleCompactLayout = () => {
    const current = activeCanvas();
    if (!current) return;
    const cols = current.layout.columns ?? 4;
    void persistLayout(
      {
        ...current.layout,
        widgets: compactGridLayout(current.layout.widgets, cols),
      },
      {
        pushUndo: true,
        toastMessage: isZhLocale() ? "已自动紧致整理桌面布局" : "Compacted home layout",
      },
    );
  };

  const handleApplyTemplate = (templateId: HomeTemplateId, customToast?: string) => {
    const nextLayout = buildHomeTemplateLayout(templateId);
    const defaultLabel =
      templateId === "focus"
        ? isZhLocale()
          ? "已切换至「专注执行」模板"
          : "Applied Focus template"
        : templateId === "knowledge"
          ? isZhLocale()
            ? "已切换至「知识与数据驾驶舱」模板"
            : "Applied Knowledge template"
          : isZhLocale()
            ? "已切换至「全能总控」模板"
            : "Applied Overview template";
    void persistLayout(nextLayout, {
      pushUndo: true,
      toastMessage: customToast ?? defaultLabel,
    });
  };

  const handleRefreshWidget = async (widgetId: string): Promise<void> => {
    const current = activeCanvas();
    if (!current) return;
    const target = current.layout.widgets.find((w) => w.id === widgetId);
    if (!target) return;

    refreshingIds.update((prev) => {
      const next = new Set(prev);
      next.add(widgetId);
      return next;
    });

    const spaceId = activeSpaceId();
    try {
      if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
        try {
          const singleLayout: CanvasLayout = {
            ...current.layout,
            widgets: [target],
          };
          const res = await apiClient.resolveCanvas(current.id, { layout: singleLayout });
          const matched = (res.widgets ?? []).find((w) => w.widget_id === widgetId);
          if (matched) {
            resolvedMap.update((prev) => ({ ...prev, [widgetId]: matched }));
            writeSwrCache(spaceId);
            return;
          }
        } catch {
          // Fall back to local single-widget refresh
        }
      }

      const localSingle = resolveWidgetsLocally([target], buildSnapshot(spaceId));
      if (localSingle[widgetId]) {
        resolvedMap.update((prev) => ({ ...prev, [widgetId]: localSingle[widgetId] }));
        writeSwrCache(spaceId);
      }
    } finally {
      refreshingIds.update((prev) => {
        const next = new Set(prev);
        next.delete(widgetId);
        return next;
      });
    }
  };

  const handleToggleChecklist = (itemId: string, checked: boolean, widgetId?: string) => {
    const current = activeCanvas();
    if (!current) return;
    const nextWidgets = current.layout.widgets.map((w) => {
      if (w.source_id !== "builtin.checklist") return w;
      if (widgetId && w.id !== widgetId) return w;
      const items = Array.isArray(w.config?.items)
        ? (w.config!.items as WidgetChecklistItem[]).map((it) =>
            it.id === itemId ? { ...it, checked } : it,
          )
        : [];
      return { ...w, config: { ...w.config, items } };
    });
    void persistLayout({ ...current.layout, widgets: nextWidgets }, { pushUndo: false });
  };

  const handleAddChecklistItem = (label: string, widgetId?: string) => {
    const trimmed = label.trim();
    const current = activeCanvas();
    if (!current || !trimmed) return;

    const targetId =
      widgetId ??
      current.layout.widgets.find((w) => w.source_id === "builtin.checklist")?.id;
    if (!targetId) return;

    const newItem: WidgetChecklistItem = {
      id: `chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      label: trimmed,
      checked: false,
    };

    const nextWidgets = current.layout.widgets.map((w) => {
      if (w.id !== targetId) return w;
      const existing = Array.isArray(w.config?.items)
        ? (w.config!.items as WidgetChecklistItem[])
        : [];
      return {
        ...w,
        config: {
          ...w.config,
          allow_add: w.config?.allow_add !== false,
          items: [...existing, newItem],
        },
      };
    });

    void persistLayout({ ...current.layout, widgets: nextWidgets }, { pushUndo: false });
  };

  const handleQuickInputSubmit = async (
    value: string,
    command?: string,
    widgetId?: string,
  ): Promise<void> => {
    const trimmed = value.trim();
    if (!trimmed) return;

    if (command === "ask_ai" || command === "agent") {
      navigate("agent", { initialPrompt: trimmed });
      return;
    }

    if (command === "add_checklist" || command === "checklist") {
      const checklistWidget = activeWidgets().find((w) => w.source_id === "builtin.checklist");
      if (checklistWidget) {
        handleAddChecklistItem(trimmed, checklistWidget.id);
        pushToast({
          title: isZhLocale() ? `已添加待办「${trimmed}」` : `Added task "${trimmed}"`,
          severity: "success",
        });
        return;
      }
    }

    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title: trimmed.slice(0, 64),
        kind: "page",
        content_markdown: trimmed,
      });
      docs.update((list) => [created, ...list]);
      writeSwrCache();
      pushToast({
        title: isZhLocale() ? `已快速记录「${created.title}」` : `Captured "${created.title}"`,
        severity: "success",
      });
    } catch {
      const checklistWidget = activeWidgets().find(
        (w) => w.source_id === "builtin.checklist" && (!widgetId || w.id !== widgetId),
      );
      if (checklistWidget) {
        handleAddChecklistItem(trimmed, checklistWidget.id);
      }
      pushToast({
        title: isZhLocale() ? `已记录：${trimmed}` : `Captured: ${trimmed}`,
        severity: "neutral",
      });
    }
  };

  /* ── Multi-Canvas Page Lifecycle ──────────────────────────────────── */

  const handleSwitchCanvas = (canvasId: string) => {
    if (activeCanvasId() === canvasId) return;
    const next = canvases().find((c) => c.id === canvasId);
    if (!next) return;
    activeCanvasId.set(canvasId);
    undoStack.set([]);
    writeSwrCache();
    void resolveActiveCanvas(next, buildSnapshot(), remoteCanvasAvailable());
  };

  const handleCreateCanvas = async (
    rawTitle: string,
    templateId: HomeTemplateId = "overview",
  ): Promise<void> => {
    const spaceId = activeSpaceId();
    const index = canvases().length + 1;
    const title =
      rawTitle.trim() || (isZhLocale() ? `桌面页 ${index}` : `Page ${index}`);
    const layout = buildHomeTemplateLayout(templateId);

    creatingCanvas.set(true);
    try {
      let created: CanvasRecord = {
        id: `local-home-${spaceId}-${Date.now().toString(36)}`,
        space_id: spaceId,
        scope_type: "home",
        title,
        layout,
        revision: 1,
        is_default: false,
        updated_at: new Date().toISOString(),
      };

      if (remoteCanvasAvailable()) {
        try {
          const remoteCreated = await apiClient.post<CanvasRecord>("/api/v1/canvases", {
            space_id: spaceId,
            scope_type: "home",
            title,
            layout,
          });
          if (remoteCreated?.id) {
            created = {
              ...created,
              ...remoteCreated,
              title: remoteCreated.title || title,
              layout: remoteCreated.layout?.widgets ? remoteCreated.layout : layout,
            };
          }
        } catch {
          // Gracefully keep local canvas record when server does not expose POST /canvases
        }
      }

      const nextList = [...canvases(), created];
      canvases.set(nextList);
      activeCanvasId.set(created.id);
      undoStack.set([]);
      saveLocalCanvases(spaceId, nextList);
      createCanvasOpen.set(false);
      draftCanvasTitle.set("");
      await resolveActiveCanvas(created, buildSnapshot(spaceId), remoteCanvasAvailable());
      pushToast({
        title: isZhLocale() ? `已新建桌面页「${title}」` : `Created home page "${title}"`,
        severity: "success",
      });
    } finally {
      creatingCanvas.set(false);
    }
  };

  const handleRenameCanvas = async (canvasId: string, rawTitle: string): Promise<void> => {
    const title = rawTitle.trim();
    if (!title) return;
    const target = canvases().find((c) => c.id === canvasId);
    if (!target) return;
    const spaceId = activeSpaceId();

    const updated: CanvasRecord = {
      ...target,
      title,
      updated_at: new Date().toISOString(),
    };
    const nextList = canvases().map((c) => (c.id === canvasId ? updated : c));
    canvases.set(nextList);
    saveLocalCanvases(spaceId, nextList);
    writeSwrCache(spaceId);

    if (remoteCanvasAvailable() && !canvasId.startsWith("local-home-")) {
      try {
        await apiClient.updateCanvas(canvasId, {
          title,
          layout: target.layout,
          expected_revision: target.revision,
        });
      } catch {
        // Keep optimistic local rename
      }
    }

    pushToast({
      title: isZhLocale() ? `桌面页已重命名为「${title}」` : `Renamed page to "${title}"`,
      severity: "neutral",
    });
  };

  const handleDeleteCanvas = async (canvasId: string): Promise<void> => {
    const list = canvases();
    if (list.length <= 1) {
      pushToast({
        title: isZhLocale() ? "至少保留 1 个桌面页" : "At least one home page is required",
        severity: "neutral",
      });
      return;
    }

    const removed = list.find((c) => c.id === canvasId);
    const remaining = list.filter((c) => c.id !== canvasId);
    const spaceId = activeSpaceId();

    canvases.set(remaining);
    saveLocalCanvases(spaceId, remaining);

    if (activeCanvasId() === canvasId) {
      const nextActive = remaining[0];
      activeCanvasId.set(nextActive.id);
      undoStack.set([]);
      await resolveActiveCanvas(nextActive, buildSnapshot(spaceId), remoteCanvasAvailable());
    } else {
      writeSwrCache(spaceId);
    }

    if (remoteCanvasAvailable() && !canvasId.startsWith("local-home-")) {
      try {
        await apiClient.del(`/api/v1/canvases/${encodeURIComponent(canvasId)}`);
      } catch {
        // Local deletion already applied
      }
    }

    pushToast({
      title: isZhLocale()
        ? `已删除桌面页「${removed?.title ?? ""}」`
        : `Deleted page "${removed?.title ?? ""}"`,
      severity: "neutral",
    });
  };

  /* ── Command Bar & Widget Quick Actions ────────────────────────────── */

  const handleApplyIntent = (result: CanvasIntentResult) => {
    if (result.kind === "layout") {
      void persistLayout(result.nextLayout, {
        pushUndo: true,
        toastMessage: result.toastMessage,
      });
      return;
    }
    switch (result.action) {
      case "toggle_edit":
        editMode.set(!editMode());
        return;
      case "open_gallery":
        galleryOpen.set(true);
        return;
      case "undo":
        void handleUndo();
        return;
      case "new_canvas":
        openCreateCanvasDialog();
        return;
      case "apply_template":
        handleApplyTemplate(result.templateId ?? "overview", result.toastMessage);
        return;
    }
  };

  const handleCreatePage = async (): Promise<void> => {
    const title = draftPageTitle().trim();
    if (!title) {
      createPageError.set(t("home.enterTitle"));
      return;
    }
    creatingPage.set(true);
    createPageError.set(null);
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title,
        kind: "page",
        content_markdown: "",
      });
      animateLayout(160);
      docs.update((list) => [created, ...list]);
      writeSwrCache();
      createPageOpen.set(false);
      draftPageTitle.set("");
      navigate("pages", { pageId: created.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("home.createDocFailed");
      createPageError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creatingPage.set(false);
    }
  };

  const handleQuickAddForWidget = (w: CanvasWidgetItem) => {
    const route = resolveWidgetQuickAddRoute(w.source_id);
    if (route === "new_doc") {
      openCreatePageDialog();
    } else if (route === "agent") {
      navigate("agent");
    } else if (route === "tables") {
      const tableId =
        typeof w.config?.table_id === "string"
          ? w.config.table_id
          : w.source_id.startsWith("table.")
            ? w.source_id.slice(6)
            : undefined;
      navigate("tables", tableId ? { tableId } : {});
    } else if (route === "bots") {
      navigate("bots", { openCreateBot: true });
    } else if (route === "memory") {
      navigate("memory");
    } else if (route === "plugins") {
      navigate("plugins");
      pushToast({
        title: isZhLocale()
          ? "工作流在插件中心查看与管理"
          : "View and manage workflows in Plugin Center",
        severity: "neutral",
      });
    } else if (route === "pages") {
      navigate("pages");
      pushToast({
        title: isZhLocale() ? "已打开关联工作区视图" : "Opened linked workspace view",
        severity: "neutral",
      });
    }
  };

  const widgetHandlers: WidgetInteractionHandlers = {
    onUri: (uri: string) => options.onDispatchUri(uri),
    onCommand: (cmd: string) => {
      if (cmd === "new_doc") {
        openCreatePageDialog();
      } else if (cmd === "new_chat") {
        navigate("agent");
      } else if (cmd === "new_bot") {
        navigate("bots", { openCreateBot: true });
      } else if (cmd === "quick_capture") {
        quickCaptureOpen.set(true);
      } else {
        pushToast({
          title: isZhLocale() ? `未识别的快捷动作：${cmd}` : `Unknown quick action: ${cmd}`,
          severity: "neutral",
        });
      }
    },
    onToggleChecklist: handleToggleChecklist,
    onAddChecklistItem: handleAddChecklistItem,
    onQuickInputSubmit: (value, command, widgetId) =>
      void handleQuickInputSubmit(value, command, widgetId),
  };

  return {
    // State signals & computed views
    docs,
    tables,
    conversations,
    approvals,
    loading,
    loadError,
    canvases,
    activeCanvasId,
    activeCanvas,
    activeLayout,
    activeWidgets,
    sources,
    resolvedMap,
    refreshingIds,
    undoStack,
    canUndo,
    editMode,
    galleryOpen,
    createPageOpen,
    draftPageTitle,
    creatingPage,
    createPageError,
    createCanvasOpen,
    draftCanvasTitle,
    draftCanvasTemplate,
    creatingCanvas,
    widgetHandlers,

    // Actions
    reloadWorkspace: () => loadWorkspace(activeSpaceId(), { silent: false }),
    openCreatePageDialog,
    openCreateCanvasDialog,
    handleCreatePage,
    handleUndo,
    handleResetDefault,
    handleRollbackLayout,
    handleMoveWidget,
    handleResizeWidget,
    handleSurfaceChange,
    handleDensityChange,
    handleRenameWidget,
    handleDuplicateWidget,
    handleRemoveWidget,
    handleShiftOrder,
    handleAddWidget,
    handleCompactLayout,
    handleApplyTemplate,
    handleRefreshWidget,
    handleToggleChecklist,
    handleAddChecklistItem,
    handleQuickInputSubmit,
    handleSwitchCanvas,
    handleCreateCanvas,
    handleRenameCanvas,
    handleDeleteCanvas,
    handleApplyIntent,
    handleQuickAddForWidget,
  };
}
