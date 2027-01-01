/**
 * HomeView — Composable Bento Grid workspace home (ADR-0004 Phase 1).
 * Features:
 * - Clean Space title + smart greeting / soft date subtitle (strips local placeholder user names)
 * - Elevated 48px floating-paper global AI input bar (with strict CJK IME composition guard)
 * - Canvas layout intent dispatch + Undo toast (`apiClient.undoCanvas`) vs. Agent prompt jump
 * - Verified deep-link routing (`pageId`/`conversationId`/`tableId`) with zero dead buttons
 * - 300ms throttled silent SSE refresh (never flashes skeleton screen)
 * - Multi-canvas page tabs, Edit layout mode, and right-side WidgetGallerySheet
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Storage, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { apiClient } from "../lib/api";
import { resolvedLocale, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeServerId,
  activeSpace,
  activeSpaceId,
  currentUser,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
  quickCaptureOpen,
} from "../lib/store";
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
  WidgetSize,
  WidgetSurface,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneSegmented,
} from "../ui";
import { BentoGrid } from "./home/BentoGrid";
import {
  createDefaultCanvasRecord,
  createDefaultHomeLayout,
  findNextFreeSlot,
  getBuiltinWidgetSources,
  loadLocalCanvases,
  moveWidgetToCell,
  packGrid,
  resizeWidget,
  resolveWidgetQuickAddRoute,
  resolveWidgetsLocally,
  saveLocalCanvases,
  shiftWidgetOrder,
} from "./home/defaults";
import { WidgetGallerySheet } from "./home/WidgetGallerySheet";

const SSE_THROTTLE_MS = 300;

export type OnboardingChecklistStepId = "provider" | "workspace" | "chat";

export interface OnboardingChecklistInput {
  dismissed: boolean;
  probeDone: boolean;
  hasProvider: boolean;
  hasTrustedFolder: boolean;
  hasConversation: boolean;
}

export interface OnboardingChecklistStep {
  id: OnboardingChecklistStepId;
  done: boolean;
  isPrimary: boolean;
}

export interface OnboardingChecklistState {
  visible: boolean;
  completedCount: number;
  totalCount: 3;
  steps: OnboardingChecklistStep[];
  nextStepId: OnboardingChecklistStepId | null;
}

/** Per-instance persistence key for permanently dismissing the 60-second onboarding Checklist (ZC-27). */
export function onboardingChecklistDismissKey(serverId: string): string {
  return `fdbase.home.onboardingChecklistDismissed.v1:${(serverId || "local").trim() || "local"}`;
}

/**
 * Computes whether to present the restrained 60-second onboarding Checklist card on HomeView
 * and which single next step owns the primary Tone UI CTA (ZC-27).
 */
export function computeOnboardingChecklistState(
  input: OnboardingChecklistInput,
): OnboardingChecklistState {
  const ordered: { id: OnboardingChecklistStepId; done: boolean }[] = [
    { id: "provider", done: input.hasProvider },
    { id: "workspace", done: input.hasTrustedFolder },
    { id: "chat", done: input.hasConversation },
  ];
  const completedCount = ordered.filter((s) => s.done).length;
  const nextStep = ordered.find((s) => !s.done) ?? null;
  const needsSetup = !input.hasProvider || (!input.hasTrustedFolder && !input.hasConversation);
  const visible = !input.dismissed && input.probeDone && needsSetup;

  return {
    visible,
    completedCount,
    totalCount: 3,
    nextStepId: nextStep ? nextStep.id : null,
    steps: ordered.map((step) => ({
      id: step.id,
      done: step.done,
      isPrimary: nextStep !== null && nextStep.id === step.id,
    })),
  };
}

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

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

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

function detectCanvasIntent(
  raw: string,
  layout: CanvasLayout,
  sources: CanvasSourcesResponse,
): { nextLayout: CanvasLayout; toastMessage: string } | null {
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();

  // Reset intent
  if (/恢复默认|重置主页|reset\s+(home|layout|canvas)/i.test(text)) {
    return {
      nextLayout: createDefaultHomeLayout(),
      toastMessage: t("home.canvasIntentReset"),
    };
  }

  // Surface / theme flip intent (e.g. "把倒计时改为普通底色" / "make countdown inverted")
  if (/普通底色|浅色底|默认底色|反色|深色底|inverted|default\s+surface/i.test(text)) {
    const nextSurface: WidgetSurface = /反色|深色底|inverted/i.test(text) ? "inverted" : "default";
    const targetWidget = layout.widgets.find((w) => {
      const title = (w.title || "").toLowerCase();
      return (
        (title && lower.includes(title)) ||
        (w.source_id.includes("countdown") && /倒计时|countdown/i.test(text))
      );
    });
    if (targetWidget) {
      return {
        nextLayout: {
          ...layout,
          widgets: layout.widgets.map((w) =>
            w.id === targetWidget.id
              ? { ...w, appearance: { ...w.appearance, surface: nextSurface } }
              : w,
          ),
        },
        toastMessage: isZhLocale()
          ? `已更新「${targetWidget.title || targetWidget.source_id}」外观`
          : `Updated "${targetWidget.title || targetWidget.source_id}" appearance`,
      };
    }
  }

  // Chart type switch intent (e.g. "把交付台账改成折线图")
  const chartKind: "line" | "bar" | "area" | "donut" | null = /折线图|line\s*chart/i.test(text)
    ? "line"
    : /柱状图|条形图|bar\s*chart/i.test(text)
      ? "bar"
      : /面积图|area\s*chart/i.test(text)
        ? "area"
        : /环形图|饼图|donut|pie/i.test(text)
          ? "donut"
          : null;
  if (chartKind && /改|换|切|变|turn|switch|change/i.test(text)) {
    const targetWidget =
      layout.widgets.find((w) => {
        const title = (w.title || "").toLowerCase();
        return (title && lower.includes(title)) || w.source_id.startsWith("table.");
      }) ?? null;
    if (targetWidget) {
      return {
        nextLayout: {
          ...layout,
          widgets: layout.widgets.map((w) =>
            w.id === targetWidget.id
              ? { ...w, config: { ...(w.config ?? {}), chart_type: chartKind } }
              : w,
          ),
        },
        toastMessage: isZhLocale()
          ? `已切换「${targetWidget.title || targetWidget.source_id}」图表样式`
          : `Updated chart style for "${targetWidget.title || targetWidget.source_id}"`,
      };
    }
  }

  // Move intent (e.g. "把倒计时放到右上角" / "move countdown to top right")
  if (/放到|移到|移动|move\s+/i.test(text)) {
    const targetWidget = layout.widgets.find((w) => {
      const title = (w.title || "").toLowerCase();
      return (
        (title && lower.includes(title)) ||
        (w.source_id.includes("countdown") && /倒计时|countdown/i.test(text)) ||
        (w.source_id.includes("checklist") && /待办|checklist/i.test(text)) ||
        (w.source_id.includes("recent_chats") && /对话|chat/i.test(text)) ||
        (w.source_id.includes("tables") && /数据表|table/i.test(text))
      );
    });
    if (targetWidget) {
      let tx = 0;
      let ty = 0;
      if (/右上|top\s*right/i.test(text)) {
        tx = 3;
        ty = 0;
      } else if (/左上|top\s*left/i.test(text)) {
        tx = 0;
        ty = 0;
      } else if (/右下|bottom\s*right/i.test(text)) {
        tx = 3;
        ty = 2;
      } else if (/左下|bottom\s*left/i.test(text)) {
        tx = 0;
        ty = 2;
      }
      return {
        nextLayout: {
          ...layout,
          widgets: moveWidgetToCell(layout.widgets, targetWidget.id, tx, ty, 4),
        },
        toastMessage: t("home.canvasIntentMoved", {
          title: targetWidget.title || targetWidget.source_id,
        }),
      };
    }
  }

  // Remove intent
  if (/移除|删掉|删除|隐藏|remove\s+/i.test(text)) {
    const targetWidget = layout.widgets.find((w) => {
      const title = (w.title || "").toLowerCase();
      return (
        (title && lower.includes(title)) ||
        (w.source_id.includes("countdown") && /倒计时|countdown/i.test(text)) ||
        (w.source_id.includes("checklist") && /待办|checklist/i.test(text)) ||
        (w.source_id.includes("quick_actions") && /快捷|action/i.test(text))
      );
    });
    if (targetWidget) {
      return {
        nextLayout: {
          ...layout,
          widgets: packGrid(
            layout.widgets.filter((w) => w.id !== targetWidget.id),
            4,
          ),
        },
        toastMessage: t("home.canvasIntentRemoved", {
          title: targetWidget.title || targetWidget.source_id,
        }),
      };
    }
  }

  // Resize intent
  const sizeMatch = /(1x1|2x1|1x2|2x2|4x1|4x2)/i.exec(text);
  if (sizeMatch && /调|改|变|放|缩|resize/i.test(text)) {
    const nextSize = sizeMatch[1].toLowerCase() as WidgetSize;
    const targetWidget =
      layout.widgets.find((w) => {
        const title = (w.title || "").toLowerCase();
        return title && lower.includes(title);
      }) ?? layout.widgets[0];
    if (targetWidget) {
      return {
        nextLayout: {
          ...layout,
          widgets: resizeWidget(layout.widgets, targetWidget.id, nextSize, 4),
        },
        toastMessage: t("home.canvasIntentResized", {
          title: targetWidget.title || targetWidget.source_id,
          size: nextSize,
        }),
      };
    }
  }

  // Add intent
  if (/添加|加上|新增|加一个|add\s+/i.test(text)) {
    const allSources = [...sources.builtins, ...sources.tables, ...sources.plugins];
    const matched = allSources.find((src) => {
      const title = src.title.toLowerCase();
      return (
        lower.includes(title) ||
        (src.source_id === "builtin.countdown" && /倒计时|countdown/i.test(text)) ||
        (src.source_id === "builtin.checklist" && /待办|checklist/i.test(text)) ||
        (src.source_id === "builtin.workspace_stats" && /指标|统计|stat/i.test(text)) ||
        (src.source_id === "builtin.approvals" && /审批|approval/i.test(text))
      );
    });
    if (matched) {
      const slot = findNextFreeSlot(layout.widgets, matched.default_size, 4);
      const added: CanvasWidgetItem = {
        id: `w-${Date.now().toString(36)}`,
        source_id: matched.source_id,
        title: matched.title,
        icon: matched.icon,
        size: matched.default_size,
        supported_sizes: matched.supported_sizes,
        x: slot.x,
        y: slot.y,
        appearance: matched.default_appearance ?? { surface: "default" },
        config: matched.default_config ? { ...matched.default_config } : undefined,
      };
      return {
        nextLayout: {
          ...layout,
          widgets: packGrid([...layout.widgets, added], 4),
        },
        toastMessage: t("home.canvasIntentAdded", { title: matched.title }),
      };
    }
  }

  return null;
}

export function HomeView(): JSX.Element {
  const docs = signal<KbNode[]>([]);
  const tables = signal<TableSchema[]>([]);
  const conversations = signal<ConversationItem[]>([]);
  const approvals = signal<ApprovalItem[]>([]);
  const loading = signal<boolean>(true);
  const loadError = signal<string | null>(null);

  const canvases = signal<CanvasRecord[]>([]);
  const activeCanvasId = signal<string>("");
  const remoteCanvasAvailable = signal<boolean>(true);
  const sources = signal<CanvasSourcesResponse>({ builtins: [], tables: [], plugins: [] });
  const resolvedMap = signal<Record<string, ResolvedWidgetData>>({});
  const undoStack = signal<CanvasLayout[]>([]);

  const editMode = signal<boolean>(false);
  const galleryOpen = signal<boolean>(false);
  const aiPrompt = signal<string>("");
  const aiFocused = signal<boolean>(false);
  const aiComposing = signal<boolean>(false);

  // Quick Create Page Dialog (preserves ⌘N & direct creation workflow)
  const createOpen = signal<boolean>(false);
  const draftPageTitle = signal<string>("");
  const creating = signal<boolean>(false);
  const createError = signal<string | null>(null);

  // ZC-27: 60-Second First-Use Onboarding Checklist (per-instance dismiss persistence)
  const checklistDismissed = signal<boolean>(false);
  const checklistProbeDone = signal<boolean>(false);
  const hasConfiguredProvider = signal<boolean>(false);
  const hasTrustedFolder = signal<boolean>(false);
  let probedServerId: string | null = null;

  let loadedSpaceId: string | null = null;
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

  const activeWidgets = computed<CanvasWidgetItem[]>(() => activeCanvas()?.layout.widgets ?? []);

  const resolveActiveCanvas = async (
    canvas: CanvasRecord,
    snapshot: {
      spaceId: string;
      docs: KbNode[];
      tables: TableSchema[];
      conversations: ConversationItem[];
      approvals: ApprovalItem[];
      userRole?: string;
    },
    tryRemote: boolean,
  ) => {
    if (tryRemote && !canvas.id.startsWith("local-home-")) {
      try {
        const res = await apiClient.resolveCanvas(canvas.id, { layout: canvas.layout });
        const nextMap: Record<string, ResolvedWidgetData> = {};
        for (const item of res.widgets ?? []) {
          nextMap[item.widget_id] = item;
        }
        resolvedMap.set(nextMap);
        return;
      } catch {
        // Fallback to local resolution seamlessly
      }
    }
    const localMap = resolveWidgetsLocally(canvas.layout.widgets, snapshot);
    resolvedMap.set(localMap);
  };

  const loadWorkspace = async (spaceId: string, opts?: { silent?: boolean }) => {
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

      // Sources: backend first, graceful builtin + table + core plugin fallback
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

      // Canvases: backend first, graceful local Storage fallback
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
      const chosen =
        loadedCanvases.find((c) => c.id === currentId) ?? loadedCanvases[0];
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

  // Initial load / space change + 300ms throttled silent SSE refresh (T9)
  effect(() => {
    const spaceId = activeSpaceId();
    const tick = dataRefreshTick();

    if (loadedSpaceId !== spaceId) {
      lastRefreshTick = tick;
      if (sseThrottleTimer) {
        clearTimeout(sseThrottleTimer);
        sseThrottleTimer = null;
      }
      void Promise.resolve().then(() => loadWorkspace(spaceId, { silent: false }));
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

  const probeOnboardingChecklist = async (serverId: string) => {
    const key = onboardingChecklistDismissKey(serverId);
    const serverChanged = probedServerId !== serverId;
    probedServerId = serverId;
    if (serverChanged) {
      checklistProbeDone.set(false);
    }

    const [dismissedRes, providersRes, modelsRes, trustRes] = await Promise.allSettled([
      Storage.getItem(key),
      apiClient.listProviders(),
      apiClient.listGatewayModels(),
      nativeBridge.trustList(),
    ]);

    if (probedServerId !== serverId) return;

    const dismissed =
      dismissedRes.status === "fulfilled" && dismissedRes.value === "1";
    const providers =
      providersRes.status === "fulfilled" && Array.isArray(providersRes.value)
        ? providersRes.value.filter((p) => p.enabled !== false)
        : [];
    const models =
      modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value.models)
        ? modelsRes.value.models
        : [];
    const trusted =
      trustRes.status === "fulfilled" && Array.isArray(trustRes.value)
        ? trustRes.value
        : [];

    checklistDismissed.set(dismissed);
    hasConfiguredProvider.set(providers.length > 0 || models.length > 0);
    hasTrustedFolder.set(trusted.length > 0);
    checklistProbeDone.set(true);
  };

  effect(() => {
    const serverId = activeServerId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => probeOnboardingChecklist(serverId));
  });

  const handleDismissOnboardingChecklist = () => {
    const key = onboardingChecklistDismissKey(activeServerId());
    animateLayout(180);
    checklistDismissed.set(true);
    void Storage.setItem(key, "1").catch(() => undefined);
  };

  const onboardingChecklist = computed<OnboardingChecklistState>(() =>
    computeOnboardingChecklistState({
      dismissed: checklistDismissed() || editMode() || Boolean(loadError()),
      probeDone: checklistProbeDone(),
      hasProvider: hasConfiguredProvider(),
      hasTrustedFolder: hasTrustedFolder(),
      hasConversation: conversations().length > 0,
    }),
  );

  const openOnboardingStepTarget = (stepId: OnboardingChecklistStepId) => {
    if (stepId === "provider") {
      navigate("settings", { settingsSection: "providers" });
      return;
    }
    if (stepId === "workspace") {
      navigate("settings", { settingsSection: "trust" });
      return;
    }
    navigate("agent");
  };

  const openCreateDialog = () => {
    draftPageTitle.set("");
    createError.set(null);
    createOpen.set(true);
  };

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "home") {
        void Promise.resolve().then(() => openCreateDialog());
      }
    }
  });

  const persistLayout = async (
    nextLayout: CanvasLayout,
    opts?: { pushUndo?: boolean; toastMessage?: string },
  ) => {
    const current = activeCanvas();
    if (!current) return;
    if (opts?.pushUndo !== false) {
      undoStack.update((stack) => [...stack.slice(-9), current.layout]);
    }

    const optimistic: CanvasRecord = {
      ...current,
      layout: nextLayout,
      revision: current.revision + 1,
      updated_at: new Date().toISOString(),
    };
    const nextList = canvases().map((c) => (c.id === current.id ? optimistic : c));
    canvases.set(nextList);
    saveLocalCanvases(activeSpaceId(), nextList);

    const snapshot = {
      spaceId: activeSpaceId(),
      docs: docs(),
      tables: tables(),
      conversations: conversations(),
      approvals: approvals(),
      userRole: currentUser()?.role,
    };

    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        const saved = await apiClient.updateCanvas(current.id, {
          layout: nextLayout,
          expected_revision: current.revision,
        });
        const syncedList = canvases().map((c) => (c.id === saved.id ? saved : c));
        canvases.set(syncedList);
        saveLocalCanvases(activeSpaceId(), syncedList);
        await resolveActiveCanvas(saved, snapshot, true);
      } catch {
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

  const handleUndo = async () => {
    const current = activeCanvas();
    if (!current) return;
    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        const undone = await apiClient.undoCanvas(current.id);
        const synced = canvases().map((c) => (c.id === undone.id ? undone : c));
        canvases.set(synced);
        saveLocalCanvases(activeSpaceId(), synced);
        await resolveActiveCanvas(
          undone,
          {
            spaceId: activeSpaceId(),
            docs: docs(),
            tables: tables(),
            conversations: conversations(),
            approvals: approvals(),
            userRole: currentUser()?.role,
          },
          true,
        );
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

  const handleResetDefault = async () => {
    const current = activeCanvas();
    if (!current) return;
    if (remoteCanvasAvailable() && !current.id.startsWith("local-home-")) {
      try {
        const reset = await apiClient.resetCanvas(current.id);
        const synced = canvases().map((c) => (c.id === reset.id ? reset : c));
        canvases.set(synced);
        saveLocalCanvases(activeSpaceId(), synced);
        await resolveActiveCanvas(
          reset,
          {
            spaceId: activeSpaceId(),
            docs: docs(),
            tables: tables(),
            conversations: conversations(),
            approvals: approvals(),
            userRole: currentUser()?.role,
          },
          true,
        );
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

  const handleMoveWidget = (widgetId: string, x: number, y: number) => {
    const current = activeCanvas();
    if (!current) return;
    void persistLayout({
      ...current.layout,
      widgets: moveWidgetToCell(current.layout.widgets, widgetId, x, y, 4),
    });
  };

  const handleResizeWidget = (widgetId: string, size: WidgetSize) => {
    const current = activeCanvas();
    if (!current) return;
    void persistLayout({
      ...current.layout,
      widgets: resizeWidget(current.layout.widgets, widgetId, size, 4),
    });
  };

  const handleSurfaceChange = (widgetId: string, surface: WidgetSurface) => {
    const current = activeCanvas();
    if (!current) return;
    void persistLayout({
      ...current.layout,
      widgets: current.layout.widgets.map((w) =>
        w.id === widgetId ? { ...w, appearance: { ...w.appearance, surface } } : w,
      ),
    });
  };

  const handleRemoveWidget = (widgetId: string) => {
    const current = activeCanvas();
    if (!current) return;
    const removed = current.layout.widgets.find((w) => w.id === widgetId);
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid(
          current.layout.widgets.filter((w) => w.id !== widgetId),
          4,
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
    void persistLayout({
      ...current.layout,
      widgets: shiftWidgetOrder(current.layout.widgets, widgetId, delta, 4),
    });
  };

  const handleAddWidget = (item: Omit<CanvasWidgetItem, "id" | "x" | "y">) => {
    const current = activeCanvas();
    if (!current) return;
    const slot = findNextFreeSlot(current.layout.widgets, item.size, 4);
    const created: CanvasWidgetItem = {
      ...item,
      id: `w-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      x: slot.x,
      y: slot.y,
    };
    void persistLayout(
      {
        ...current.layout,
        widgets: packGrid([...current.layout.widgets, created], 4),
      },
      {
        pushUndo: true,
        toastMessage: t("widget.addedToast", { title: created.title || created.source_id }),
      },
    );
  };

  const handleToggleChecklist = (itemId: string, checked: boolean) => {
    const current = activeCanvas();
    if (!current) return;
    const nextWidgets = current.layout.widgets.map((w) => {
      if (w.source_id !== "builtin.checklist") return w;
      const items = Array.isArray(w.config?.items)
        ? (w.config!.items as { id: string; label: string; checked: boolean }[]).map((it) =>
            it.id === itemId ? { ...it, checked } : it,
          )
        : [];
      return { ...w, config: { ...w.config, items } };
    });
    void persistLayout({ ...current.layout, widgets: nextWidgets }, { pushUndo: false });
  };

  const handleAiSubmit = () => {
    if (aiComposing()) return;
    const text = aiPrompt().trim();
    if (!text) return;
    aiPrompt.set("");
    const current = activeCanvas();
    if (current) {
      const intent = detectCanvasIntent(text, current.layout, sources());
      if (intent) {
        void persistLayout(intent.nextLayout, {
          pushUndo: true,
          toastMessage: intent.toastMessage,
        });
        return;
      }
    }
    navigate("agent", { initialPrompt: text });
  };

  const handleCreatePage = async () => {
    const title = draftPageTitle().trim();
    if (!title) {
      createError.set(t("home.enterTitle"));
      return;
    }
    creating.set(true);
    createError.set(null);
    try {
      const created = await apiClient.createKbNode(activeSpaceId(), {
        title,
        kind: "page",
        content_markdown: "",
      });
      animateLayout(160);
      docs.update((list) => [created, ...list]);
      createOpen.set(false);
      draftPageTitle.set("");
      navigate("pages", { pageId: created.id });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("home.createDocFailed");
      createError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creating.set(false);
    }
  };

  const widgetHandlers = {
    onUri: (uri: string) => dispatchHomeWidgetUri(uri),
    onCommand: (cmd: string) => {
      if (cmd === "new_doc") {
        openCreateDialog();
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
  };

  const greetingLine = computed(() => formatHomeSubtitle(currentUser()?.name));

  const aiPlaceholder = computed(() =>
    isZhLocale()
      ? "问 AI 任何问题，或说“把交付台账改成折线图”来编排桌面…"
      : "Ask AI anything, or say \"turn delivery ledger into a line chart\" to arrange Home…",
  );

  const hasAiInput = computed(() => aiPrompt().trim().length > 0);

  return (
    <View class="flex-1 bg-background" testID="home-view">
      <Scroll class="flex-1" contentClass="px-8 py-6 gap-6 max-w-[1160px] w-full self-center">
        {/* Top Row: Space Title + Soft Date / Greeting Subtitle + Edit / Add Controls */}
        <View class="flex-row items-center justify-between gap-4 flex-wrap">
          <View class="gap-0.5">
            <Text class="text-2xl font-semibold text-foreground" testID="home-space-title">
              {activeSpace().name}
            </Text>
            <Text class="text-xs text-ink-tertiary tabular-nums" testID="home-greeting">
              {greetingLine()}
            </Text>
          </View>

          <View class="flex-row items-center gap-2">
            <If when={!editMode()}>
              <ToneButton
                label={t("home.newDoc")}
                variant="ghost"
                size="sm"
                testID="home-create-page-btn"
                onPress={openCreateDialog}
              />
              <ToneButton
                label={t("home.editLayout")}
                variant="secondary"
                size="sm"
                testID="home-edit-layout-btn"
                onPress={() => editMode.set(true)}
              />
            </If>

            <If when={editMode()}>
              <ToneButton
                label={t("home.resetDefault")}
                variant="ghost"
                size="sm"
                testID="home-reset-default-btn"
                onPress={() => void handleResetDefault()}
              />
              <ToneButton
                label={t("home.doneEditing")}
                variant="primary"
                size="sm"
                testID="home-done-edit-btn"
                onPress={() => editMode.set(false)}
              />
            </If>

            <ToneButton
              label={t("home.addWidget")}
              variant={editMode() ? "secondary" : "primary"}
              size="sm"
              testID="home-add-widget-btn"
              onPress={() => galleryOpen.set(true)}
            />
          </View>
        </View>

        {/* Global AI Input Bar: Elevated 48px floating paper surface with strict CJK IME guard */}
        <View
          style={G2}
          class={`h-[48px] rounded-xl bg-surface border shadow-tone-s px-3.5 flex-row items-center gap-2.5 ${
            aiFocused() ? "border-ring" : "border-border"
          }`}
          testID="home-ai-bar"
        >
          <ToneIcon name="brain" size={17} class="tint-ink-secondary" />
          <View class="flex-1 min-w-0">
            <Input
              value={aiPrompt()}
              placeholder={aiPlaceholder()}
              autoCorrect={false}
              spellCheck={false}
              submitBehavior="submit"
              accessibilityLabel={t("home.aiInputA11y")}
              testID="home-ai-input"
              class="w-full text-sm text-foreground placeholder:text-ink-tertiary"
              onFocus={() => aiFocused.set(true)}
              onBlur={() => aiFocused.set(false)}
              onCompositionChange={({ composing }) => aiComposing.set(composing)}
              onChange={({ value }) => aiPrompt.set(value)}
              onSubmit={() => {
                if (aiComposing()) return;
                handleAiSubmit();
              }}
            />
          </View>
          <Button
            testID="home-ai-send-btn"
            accessibilityLabel={t("home.aiSend")}
            disabled={!hasAiInput()}
            style={MOTION.press}
            class={`w-8 h-8 rounded-full items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
              hasAiInput()
                ? "bg-foreground hover:opacity-90"
                : "bg-tint-group opacity-60"
            }`}
            onPress={handleAiSubmit}
          >
            <ToneIcon
              name="chevron-right"
              size={15}
              class={hasAiInput() ? "tint-background" : "tint-ink-tertiary"}
            />
          </Button>
        </View>

        {/* Multi-Canvas Page Tabs (hidden when only 1 canvas exists) */}
        <If when={canvases().length > 1}>
          <View class="flex-row items-center" testID="home-canvas-tabs">
            <ToneSegmented
              value={activeCanvasId}
              items={canvases().map((c) => ({ value: c.id, label: c.title }))}
              onChange={(id) => {
                activeCanvasId.set(id);
                const next = canvases().find((c) => c.id === id);
                if (next) {
                  void resolveActiveCanvas(
                    next,
                    {
                      spaceId: activeSpaceId(),
                      docs: docs(),
                      tables: tables(),
                      conversations: conversations(),
                      approvals: approvals(),
                      userRole: currentUser()?.role,
                    },
                    remoteCanvasAvailable(),
                  );
                }
              }}
            />
          </View>
        </If>

        {/* Workspace Error Banner */}
        <If when={Boolean(loadError())}>
          <View
            style={G2}
            class="rounded-lg bg-surface border border-border/60 px-4 py-3 flex-row items-center justify-between"
            testID="home-error-banner"
          >
            <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
            <ToneButton
              label={t("common.retry")}
              variant="ghost"
              size="sm"
              onPress={() => void loadWorkspace(activeSpaceId(), { silent: false })}
            />
          </View>
        </If>

        {/* ZC-27: Restrained 60-Second Onboarding Checklist (single primary CTA, permanently dismissible, zero Emoji) */}
        <If when={onboardingChecklist().visible}>
          <View
            style={G2}
            class="rounded-xl bg-surface border border-border px-5 py-3.5 gap-2"
            testID="home-onboarding-checklist"
          >
            <View class="flex-row items-center justify-between gap-3">
              <View class="flex-row items-center gap-2.5 min-w-0">
                <Text class="text-sm font-semibold text-foreground">
                  {t("home.checklist.title")}
                </Text>
                <Text
                  class="text-xs font-medium text-ink-tertiary tabular-nums"
                  testID="home-onboarding-progress"
                >
                  {t("home.checklist.progress", {
                    done: onboardingChecklist().completedCount,
                    total: onboardingChecklist().totalCount,
                  })}
                </Text>
              </View>
              <ToneButton
                label={t("home.checklist.dismiss")}
                variant="ghost"
                size="sm"
                testID="home-onboarding-dismiss"
                onPress={handleDismissOnboardingChecklist}
              />
            </View>

            <View class="flex-col">
              <Each of={onboardingChecklist().steps} key={(s) => s.id}>
                {(step, index) => {
                  const title = () =>
                    step().id === "provider"
                      ? t("home.checklist.stepProvider")
                      : step().id === "workspace"
                        ? t("home.checklist.stepTrust")
                        : t("home.checklist.stepChat");
                  const actionLabel = () =>
                    step().id === "provider"
                      ? t("home.checklist.stepProviderCta")
                      : step().id === "workspace"
                        ? t("home.checklist.stepTrustCta")
                        : t("home.checklist.stepChatCta");
                  const variant = () =>
                    step().isPrimary ? "primary" : step().done ? "ghost" : "secondary";

                  return (
                    <View
                      testID={`home-onboarding-step-${step().id}`}
                      class={`flex-row items-center justify-between gap-3 py-2 ${
                        index() > 0 ? "border-t border-border/60" : ""
                      }`}
                    >
                      <View class="flex-row items-center gap-3 min-w-0 flex-1">
                        <View
                          class={`w-5 h-5 rounded-full items-center justify-center shrink-0 ${
                            step().done
                              ? "bg-tint-group"
                              : step().isPrimary
                                ? "bg-foreground"
                                : "bg-tint-group"
                          }`}
                        >
                          <If
                            when={step().done}
                            else={
                              <Text
                                class={`text-xs font-medium tabular-nums ${
                                  step().isPrimary ? "text-background" : "text-ink-secondary"
                                }`}
                              >
                                {String(index() + 1)}
                              </Text>
                            }
                          >
                            <ToneIcon name="check" size={12} class="tint-added" />
                          </If>
                        </View>
                        <Text
                          class={`text-sm font-medium truncate flex-1 ${
                            step().done ? "text-ink-secondary" : "text-foreground"
                          }`}
                        >
                          {title()}
                        </Text>
                      </View>
                      <ToneButton
                        label={actionLabel()}
                        variant={variant()}
                        size="sm"
                        testID={`home-onboarding-action-${step().id}`}
                        onPress={() => openOnboardingStepTarget(step().id)}
                      />
                    </View>
                  );
                }}
              </Each>
            </View>
          </View>
        </If>

        {/* Bento Grid or 3-Option Empty State */}
        <If
          when={activeWidgets().length > 0}
          else={
            <View
              testID="home-empty-state"
              style={G2}
              class="rounded-2xl bg-surface border border-border/60 px-6 py-10 items-center gap-4"
            >
              <ToneIcon name="blocks" size={24} />
              <View class="items-center gap-1 max-w-[420px]">
                <Text class="text-base font-semibold text-foreground text-center">
                  {t("home.emptyTitle")}
                </Text>
                <Text class="text-xs text-ink-tertiary text-center">
                  {t("home.emptyDesc")}
                </Text>
              </View>
              <View class="flex-row items-center gap-2 flex-wrap justify-center">
                <ToneButton
                  label={t("home.emptyAddFirst")}
                  variant="primary"
                  size="md"
                  testID="home-empty-add-first"
                  onPress={() => galleryOpen.set(true)}
                />
                <ToneButton
                  label={t("home.emptyUseDefault")}
                  variant="secondary"
                  size="md"
                  testID="home-empty-use-default"
                  onPress={() => void handleResetDefault()}
                />
                <ToneButton
                  label={t("home.emptyAskAi")}
                  variant="ghost"
                  size="md"
                  testID="home-empty-ask-ai"
                  onPress={() =>
                    navigate("agent", { initialPrompt: t("home.emptyAskAiPrompt") })
                  }
                />
              </View>
            </View>
          }
        >
          <BentoGrid
            widgets={activeWidgets()}
            resolvedMap={resolvedMap()}
            loading={loading()}
            editMode={editMode()}
            handlers={widgetHandlers}
            onMoveWidget={handleMoveWidget}
            onResizeWidget={handleResizeWidget}
            onSurfaceChange={handleSurfaceChange}
            onRemoveWidget={handleRemoveWidget}
            onShiftOrder={handleShiftOrder}
            onRetry={() => void loadWorkspace(activeSpaceId(), { silent: false })}
            onQuickAddForWidget={(w) => {
              const route = resolveWidgetQuickAddRoute(w.source_id);
              if (route === "new_doc") {
                openCreateDialog();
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
                  title: isZhLocale()
                    ? "已打开关联工作区视图"
                    : "Opened linked workspace view",
                  severity: "neutral",
                });
              }
            }}
          />
        </If>
      </Scroll>

      {/* Widget Gallery Drawer */}
      <WidgetGallerySheet
        open={galleryOpen()}
        sources={sources()}
        tables={tables()}
        onClose={() => galleryOpen.set(false)}
        onAddWidget={handleAddWidget}
        onOpenPlugins={() => navigate("plugins")}
      />

      {/* Quick Create Page Dialog */}
      <ToneDialog
        open={createOpen()}
        title={t("home.newDoc")}
        testID="home-create-page-dialog"
        onClose={() => createOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => createOpen.set(false)}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creating()}
              testID="home-confirm-create-page"
              onPress={() => void handleCreatePage()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("home.titleLabel")}
          value={draftPageTitle()}
          placeholder={t("home.titlePlaceholder")}
          error={createError()}
          autoFocus={true}
          testID="home-create-page-input"
          onChange={(v) => {
            draftPageTitle.set(v);
            if (createError()) createError.set(null);
          }}
          onSubmit={() => void handleCreatePage()}
        />
      </ToneDialog>
    </View>
  );
}
