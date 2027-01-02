/**
 * MemoryView — Three-column Tone UI MemoryHub workbench (ADR-0006).
 * Integrates MemorySidebarRail, MemoryEntryCard, MemoryHotDocView, MemoryDetailInspector,
 * MemoryEditorDialog / MemoryConflictDialog, MemoryConfigSheet, and MemoryVersionModal
 * with real `/memory/config`, hot-layer token budgeting, dual-mode recall, and bulk actions.
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  type JSX,
  keymap,
  Scroll,
  signal,
  Text,
  View,
} from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient, MemoryConflictError } from "../lib/api";
import { type MessageKey, t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import {
  activeSpaceId,
  dataRefreshTick,
  navigate,
  newItemRequest,
  pushToast,
  toastUndo,
} from "../lib/store";
import type {
  MemoryDreamRun,
  MemoryDriverKind,
  MemoryDriverStatus,
  MemoryEntry,
  MemoryMetricsSummary,
  MemoryProviderConfig,
  MemoryRecallHit,
  MemoryRecallResult,
  MemoryStrategyPreset,
  MemoryTier,
  UpdateMemoryProviderConfigRequest,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { MemoryImportModal } from "./MemoryImportModal";
import { MemoryConfigSheet } from "./memory/MemoryConfigSheet";
import { MemoryDetailInspector } from "./memory/MemoryDetailInspector";
import {
  type ConflictResolutionState,
  MemoryConflictDialog,
  MemoryEditorDialog,
  type MemoryEditorPayload,
} from "./memory/MemoryEditorDialog";
import { MemoryEntryCard } from "./memory/MemoryEntryCard";
import { MemoryGovernancePanel } from "./memory/MemoryGovernancePanel";
import { MemoryHotDocView } from "./memory/MemoryHotDocView";
import { MemorySidebarRail } from "./memory/MemorySidebarRail";
import { MemoryVersionModal } from "./memory/MemoryVersionModal";
import {
  BUILTIN_STRATEGY_PRESETS,
  computeFallbackMemoryMetrics,
  createDefaultDriverStatus,
  DEFAULT_DRIVER_STATUS,
} from "./memory/memoryGovernance";
import {
  buildTopicTree,
  computeHotBudget,
  DEFAULT_HOT_TOKEN_CAP,
  DEFAULT_INDEX_TOKEN_CAP,
  filterAndSortMemories,
  type MemorySortMode,
  renderEntriesMarkdown,
  resolveFdbUriNavigation,
} from "./memory/memoryModel";
import { StyledSelect } from "./workspace/StyledSelect";

type MemoryCategoryFilter = "all" | MemoryEntry["category"];
type MemoryTierFilter = "all" | MemoryTier;
type MemoryStaleFilter = "all" | "stale_only";
type MemoryViewMode = "list" | "hot_doc";

const CATEGORY_SPECS: ReadonlyArray<{ value: MemoryEntry["category"]; labelKey: MessageKey }> = [
  { value: "fact", labelKey: "memory.cat.fact" },
  { value: "preference", labelKey: "memory.cat.preference" },
  { value: "decision", labelKey: "memory.cat.decision" },
  { value: "procedure", labelKey: "memory.cat.procedure" },
  { value: "episode", labelKey: "memory.cat.episode" },
];

function defaultMemoryConfig(spaceId: string): MemoryProviderConfig {
  return {
    space_id: spaceId,
    active_driver: "builtin.space",
    mcp_server_id: null,
    strategy_skill_slug: "memory-default",
    memory_rev: 0,
    hot_token_cap: DEFAULT_HOT_TOKEN_CAP,
    index_token_cap: DEFAULT_INDEX_TOKEN_CAP,
  };
}

function normalizeMemoryConfig(raw: unknown, spaceId: string): MemoryProviderConfig {
  const fallback = defaultMemoryConfig(spaceId);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Partial<MemoryProviderConfig>;
  const hotCap =
    typeof obj.hot_token_cap === "number" &&
    Number.isFinite(obj.hot_token_cap) &&
    obj.hot_token_cap > 0
      ? obj.hot_token_cap
      : fallback.hot_token_cap;
  const indexCap =
    typeof obj.index_token_cap === "number" &&
    Number.isFinite(obj.index_token_cap) &&
    obj.index_token_cap > 0
      ? obj.index_token_cap
      : fallback.index_token_cap;
  return {
    space_id: typeof obj.space_id === "string" && obj.space_id ? obj.space_id : spaceId,
    active_driver: obj.active_driver === "mcp" ? "mcp" : "builtin.space",
    mcp_server_id: typeof obj.mcp_server_id === "string" ? obj.mcp_server_id : null,
    strategy_skill_slug:
      typeof obj.strategy_skill_slug === "string" && obj.strategy_skill_slug.trim()
        ? obj.strategy_skill_slug.trim()
        : fallback.strategy_skill_slug,
    memory_rev:
      typeof obj.memory_rev === "number" && Number.isFinite(obj.memory_rev)
        ? obj.memory_rev
        : 0,
    hot_token_cap: hotCap,
    index_token_cap: indexCap,
    updated_at: obj.updated_at ?? null,
  };
}

async function writeClipboardText(text: string): Promise<void> {
  if (typeof Clipboard.writeText === "function") {
    await Clipboard.writeText(text);
    return;
  }
  if (typeof Clipboard.write === "function") {
    await Clipboard.write({ text });
  }
}

const viewModeSegments = (): readonly ToneSegmentedItem<MemoryViewMode>[] => [
  { value: "list", label: t("memory.view.list"), testID: "memory-view-list" },
  { value: "hot_doc", label: t("memory.view.hotDoc"), testID: "memory-view-hot-doc" },
];

const tierSegments = (): readonly ToneSegmentedItem<MemoryTierFilter>[] => [
  { value: "all", label: t("common.all"), testID: "memory-tier-all" },
  { value: "hot_index", label: t("memory.tier.hot_index"), testID: "memory-tier-hot_index" },
  { value: "cold_note", label: t("memory.tier.cold_note"), testID: "memory-tier-cold_note" },
];


const categorySegments = (): readonly ToneSegmentedItem<MemoryCategoryFilter>[] => [
  { value: "all", label: t("common.all"), testID: "memory-cat-all" },
  ...CATEGORY_SPECS.map((opt) => ({
    value: opt.value as MemoryCategoryFilter,
    label: t(opt.labelKey),
    testID: `memory-cat-${opt.value}`,
  })),
];

const sortSelectItems = (inRecallMode: boolean): SelectItem[] => {
  const items: SelectItem[] = [
    { value: "pinned_updated", title: t("memory.sort.pinnedUpdated") },
    { value: "updated_desc", title: t("memory.sort.updated") },
    { value: "tokens_desc", title: t("memory.sort.tokens") },
  ];
  if (inRecallMode) {
    items.unshift({ value: "recall_score", title: t("memory.sort.relevance") });
  }
  return items;
};

export function MemoryView(): JSX.Element {
  // Core data & config state
  const entries = signal<MemoryEntry[]>([]);
  const config = signal<MemoryProviderConfig>(defaultMemoryConfig(activeSpaceId()));
  const recallResult = signal<MemoryRecallResult | null>(null);
  const loading = signal<boolean>(true);

  // Layout & navigation signals
  const railOpen = signal<boolean>(true);
  const viewMode = signal<MemoryViewMode>("list");
  const selectedEntryId = signal<string | null>(null);

  // Filter, sort & search signals
  const searchOpen = signal<boolean>(false);
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const tierFilter = signal<MemoryTierFilter>("all");
  const staleFilter = signal<MemoryStaleFilter>("all");
  const pinnedOnly = signal<boolean>(false);
  const categoryFilter = signal<MemoryCategoryFilter>("all");
  const topicFilter = signal<string | null>(null);
  const sortBy = signal<MemorySortMode>("pinned_updated");

  // M5 + E7 Governance & M7 Import Wizard state
  const governanceOpen = signal<boolean>(false);
  const importModalOpen = signal<boolean>(false);
  const driverStatus = signal<MemoryDriverStatus>(DEFAULT_DRIVER_STATUS);
  const switchingDriver = signal<boolean>(false);
  const strategies = signal<MemoryStrategyPreset[]>([...BUILTIN_STRATEGY_PRESETS]);
  const activeStrategySlug = signal<string>("memory-default-personal");
  const switchingStrategy = signal<boolean>(false);
  const personalOptIn = signal<boolean>(false);
  const updatingOptIn = signal<boolean>(false);
  const dreamRuns = signal<MemoryDreamRun[]>([]);
  const undoingRunId = signal<string | null>(null);
  const serverMetrics = signal<MemoryMetricsSummary | null>(null);

  // Bulk management state
  const bulkMode = signal<boolean>(false);
  const selectedIds = signal<string[]>([]);
  const bulkBusy = signal<boolean>(false);

  // Editor & CAS conflict state
  const editorOpen = signal<boolean>(false);
  const editingEntry = signal<MemoryEntry | null>(null);
  const editorDefaultTier = signal<MemoryTier>("cold_note");
  const saving = signal<boolean>(false);
  const formError = signal<string | null>(null);
  const conflictState = signal<ConflictResolutionState | null>(null);
  const resolvingConflict = signal<boolean>(false);

  // Config sheet, tier busy & version modal
  const configOpen = signal<boolean>(false);
  const savingConfig = signal<boolean>(false);
  const busyTierId = signal<string | null>(null);
  const versionModalEntry = signal<MemoryEntry | null>(null);

  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  // Derived models
  const budget = computed(() =>
    computeHotBudget(entries(), config().hot_token_cap, config().index_token_cap),
  );

  const staleCount = computed(() => entries().filter((item) => Boolean(item.stale)).length);

  const topicTree = computed(() => buildTopicTree(entries()));

  const categoryCounts = computed<Record<MemoryEntry["category"], number>>(() => {
    const counts: Record<MemoryEntry["category"], number> = {
      fact: 0,
      preference: 0,
      decision: 0,
      procedure: 0,
      episode: 0,
    };
    for (const item of entries()) {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    }
    return counts;
  });

  const hotTokenTone = computed<"neutral" | "warning" | "danger">(() => {
    const status = budget().status;
    if (status === "over_hard" || status === "over_soft") return "danger";
    if (status === "warning") return "warning";
    return "neutral";
  });

  const recallHitById = computed<ReadonlyMap<string, MemoryRecallHit>>(() => {
    const map = new Map<string, MemoryRecallHit>();
    const res = recallResult();
    if (!res) return map;
    for (const hit of res.hits) {
      map.set(hit.entry.id, hit);
    }
    return map;
  });

  const recallScoreById = computed<ReadonlyMap<string, number>>(() => {
    const map = new Map<string, number>();
    const res = recallResult();
    if (!res) return map;
    for (const hit of res.hits) {
      map.set(hit.entry.id, hit.score);
    }
    return map;
  });

  const visibleEntries = computed<MemoryEntry[]>(() => {
    const recall = recallResult();
    const sourceList = recall ? recall.entries : entries();
    const filtered = filterAndSortMemories(sourceList, {
      tier: tierFilter(),
      category: categoryFilter(),
      topicFilter: topicFilter(),
      pinnedOnly: pinnedOnly(),
      query: searchCommitted(),
      isRecallMode: Boolean(recall),
      scoreById: recallScoreById(),
      sortBy: sortBy(),
    });
    if (staleFilter() === "stale_only") {
      return filtered.filter((item) => Boolean(item.stale));
    }
    return filtered;
  });

  const selectedEntry = computed<MemoryEntry | null>(() => {
    const id = selectedEntryId();
    if (!id) return null;
    const fromEntries = entries().find((item) => item.id === id);
    if (fromEntries) return fromEntries;
    const recall = recallResult();
    return recall?.entries.find((item) => item.id === id) ?? null;
  });

  const hasActiveFilters = computed<boolean>(() =>
    Boolean(
      tierFilter() !== "all" ||
        staleFilter() !== "all" ||
        pinnedOnly() ||
        categoryFilter() !== "all" ||
        topicFilter() !== null ||
        searchCommitted().trim() !== "" ||
        recallResult() !== null,
    ),
  );

  // Data loading
  const loadMemories = async (spaceId: string) => {
    loading.set(true);
    recallResult.set(null);
    if (sortBy() === "recall_score") {
      sortBy.set("pinned_updated");
    }
    try {
      const nativeDriverPromise =
        typeof nativeBridge.memoryDriverStatus === "function"
          ? nativeBridge.memoryDriverStatus({ spaceId }).catch(() => null)
          : Promise.resolve(null);
      const [listRes, cfgRes, govRes, dreamRes, metricsRes, nativeDriver] = await Promise.all([
        apiClient.listMemory(spaceId).catch(() => ({ entries: [] as MemoryEntry[] })),
        apiClient.getMemoryConfig(spaceId).catch(() => null),
        apiClient.getMemoryGovernance(spaceId).catch(() => null),
        apiClient.listDreamRuns(spaceId).catch(() => ({ runs: [] as MemoryDreamRun[] })),
        apiClient.getMemoryMetrics(spaceId).catch(() => null),
        nativeDriverPromise,
      ]);
      entries.set(listRes.entries ?? []);
      config.set(normalizeMemoryConfig(cfgRes, spaceId));
      if (govRes) {
        const baseDriver = govRes.driver ?? null;
        if (baseDriver && nativeDriver) {
          driverStatus.set({
            ...baseDriver,
            mode: nativeDriver.mode ?? baseDriver.mode,
            degraded: nativeDriver.degraded ?? baseDriver.degraded,
            provider: nativeDriver.provider ?? baseDriver.provider,
            detail: nativeDriver.detail ?? baseDriver.detail,
          });
        } else if (baseDriver) {
          driverStatus.set(baseDriver);
        } else if (nativeDriver) {
          driverStatus.set(nativeDriver);
        }
        activeStrategySlug.set(govRes.strategy_slug || "memory-default-personal");
        if (Array.isArray(govRes.strategies) && govRes.strategies.length > 0) {
          strategies.set(govRes.strategies);
        }
        personalOptIn.set(Boolean(govRes.personal_preference_opt_in));
      } else if (nativeDriver) {
        driverStatus.set(nativeDriver);
      }
      dreamRuns.set(dreamRes.runs ?? []);
      serverMetrics.set(metricsRes);
    } finally {
      loading.set(false);
    }
  };

  const activeHotTokenCap = computed<number>(() => {
    const active = strategies().find((s) => s.slug === activeStrategySlug());
    return active?.policy.hot_token_cap ?? config().hot_token_cap;
  });

  const effectiveMetrics = computed<MemoryMetricsSummary>(() => {
    const srv = serverMetrics();
    if (srv) return srv;
    return computeFallbackMemoryMetrics(entries(), dreamRuns(), activeHotTokenCap());
  });

  const handleSwitchDriver = async (nextDriver: MemoryDriverKind) => {
    if (nextDriver === driverStatus().driver) return;
    switchingDriver.set(true);
    const spaceId = activeSpaceId();
    const nativeSwitchPromise =
      typeof nativeBridge.memoryDriverSwitch === "function"
        ? nativeBridge.memoryDriverSwitch({ driver: nextDriver, spaceId }).catch(() => null)
        : Promise.resolve(null);
    try {
      const [updated, nativeDriver] = await Promise.all([
        apiClient.updateMemoryDriver(spaceId, nextDriver),
        nativeSwitchPromise,
      ]);
      driverStatus.set(
        nativeDriver
          ? {
              ...updated,
              mode: nativeDriver.mode ?? updated.mode,
              degraded: nativeDriver.degraded ?? updated.degraded,
              provider: nativeDriver.provider ?? updated.provider,
              detail: nativeDriver.detail ?? updated.detail,
            }
          : updated,
      );
    } catch {
      const nativeDriver = await nativeSwitchPromise;
      driverStatus.set(nativeDriver ?? createDefaultDriverStatus(nextDriver));
    } finally {
      switchingDriver.set(false);
    }
  };

  const handleSelectStrategy = async (slug: string) => {
    if (slug === activeStrategySlug()) return;
    switchingStrategy.set(true);
    try {
      await apiClient.updateMemoryStrategy(activeSpaceId(), slug);
    } catch {
      // Allow local preview switch when backend endpoint is not yet provisioned
    } finally {
      activeStrategySlug.set(slug);
      switchingStrategy.set(false);
    }
  };

  const handleTogglePersonalOptIn = async (enabled: boolean) => {
    updatingOptIn.set(true);
    const prev = personalOptIn();
    personalOptIn.set(enabled);
    try {
      const res = await apiClient.updatePersonalPreferenceOptIn(enabled);
      personalOptIn.set(Boolean(res.personal_preference_opt_in));
    } catch {
      if (prev === enabled) personalOptIn.set(prev);
    } finally {
      updatingOptIn.set(false);
    }
  };

  const handleUndoDreamRun = async (runId: string) => {
    undoingRunId.set(runId);
    try {
      const updated = await apiClient.undoDreamRun(activeSpaceId(), runId);
      dreamRuns.update((list) => list.map((r) => (r.id === runId ? updated : r)));
      pushToast({ title: t("memory.gov.dreamUndoneToast"), severity: "success" });
      await loadMemories(activeSpaceId());
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    } finally {
      undoingRunId.set(null);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadMemories(spaceId));
  });

  // Helpers
  const clearRecallState = () => {
    recallResult.set(null);
    if (sortBy() === "recall_score") {
      sortBy.set("pinned_updated");
    }
  };

  const resetFilters = () => {
    animateLayout(160);
    tierFilter.set("all");
    staleFilter.set("all");
    pinnedOnly.set(false);
    categoryFilter.set("all");
    topicFilter.set(null);
    searchRaw.set("");
    searchCommitted.set("");
    clearRecallState();
  };

  const openCreateDialog = (forcedTier?: MemoryTier) => {
    editingEntry.set(null);
    editorDefaultTier.set(forcedTier ?? (tierFilter() === "hot_index" ? "hot_index" : "cold_note"));
    formError.set(null);
    editorOpen.set(true);
  };

  const openEditDialog = (entry: MemoryEntry) => {
    editingEntry.set(entry);
    editorDefaultTier.set(entry.tier ?? "cold_note");
    formError.set(null);
    editorOpen.set(true);
  };

  const replaceEntryInState = (updated: MemoryEntry) => {
    entries.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
    if (recallResult()) {
      recallResult.update((prev) => {
        if (!prev) return null;
        return {
          ...prev,
          entries: prev.entries.map((item) => (item.id === updated.id ? updated : item)),
          hits: prev.hits.map((hit) =>
            hit.entry.id === updated.id ? { ...hit, entry: updated } : hit,
          ),
        };
      });
    }
  };

  const removeEntriesFromState = (ids: ReadonlySet<string>) => {
    entries.update((list) => list.filter((item) => !ids.has(item.id)));
    if (recallResult()) {
      recallResult.update((prev) => {
        if (!prev) return null;
        return {
          ...prev,
          entries: prev.entries.filter((item) => !ids.has(item.id)),
          hits: prev.hits.filter((hit) => !ids.has(hit.entry.id)),
        };
      });
    }
    const selId = selectedEntryId();
    if (selId && ids.has(selId)) {
      selectedEntryId.set(null);
    }
    selectedIds.update((list) => list.filter((id) => !ids.has(id)));
  };

  // Global new-item trigger & keyboard shortcuts
  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "memory") {
        void Promise.resolve().then(() => openCreateDialog());
      }
    }
  });

  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (searchOpen() || recallResult()) {
        animateLayout(180);
        searchOpen.set(false);
        searchRaw.set("");
        searchCommitted.set("");
        clearRecallState();
        return;
      }
      if (bulkMode()) {
        animateLayout(160);
        bulkMode.set(false);
        selectedIds.set([]);
        return;
      }
      if (selectedEntryId()) {
        animateLayout(160);
        selectedEntryId.set(null);
      }
    },
    { when: "always" },
  );

  const openSearchShortcut = () => {
    animateLayout(180);
    searchOpen.set(true);
  };

  const openNewShortcut = () => {
    openCreateDialog();
  };

  const unbindCmdF = keymap.bind("cmd+f", openSearchShortcut, { when: "always" });
  const unbindCtrlF = keymap.bind("ctrl+f", openSearchShortcut, { when: "always" });
  const unbindCmdN = keymap.bind("cmd+n", openNewShortcut, { when: "always" });
  const unbindCtrlN = keymap.bind("ctrl+n", openNewShortcut, { when: "always" });

  cleanup(() => {
    unbindEscape();
    unbindCmdF();
    unbindCtrlF();
    unbindCmdN();
    unbindCtrlN();
    for (const timer of pendingDeleteTimers.values()) {
      clearTimeout(timer);
    }
    pendingDeleteTimers.clear();
  });

  // Actions
  const handleCopyText = async (text: string) => {
    try {
      await writeClipboardText(text);
      pushToast({ title: t("memory.copy.copiedToast"), severity: "success", timeout: 2200 });
    } catch {
      pushToast({ title: t("common.updateFailed"), severity: "danger" });
    }
  };

  const handleOpenSourceUri = (uri: string) => {
    const target = resolveFdbUriNavigation(uri, (raw) => nativeBridge.validateDeepLink(raw));
    if (target === "manual") {
      pushToast({ title: t("memory.manualSourceNotice"), severity: "neutral", timeout: 2200 });
      return;
    }
    if (!target) {
      pushToast({ title: t("deeplink.blocked"), description: uri, severity: "warning" });
      return;
    }
    navigate(target.route, target.params);
  };

  const runRecall = async (query: string) => {
    const q = query.trim();
    if (!q) {
      clearRecallState();
      return;
    }
    try {
      const res = await apiClient.recallMemory(activeSpaceId(), q, 30);
      recallResult.set(res);
      sortBy.set("recall_score");
    } catch {
      clearRecallState();
    }
  };

  const handleSaveEntry = async (payload: MemoryEditorPayload) => {
    if (!payload.content) {
      formError.set(t("memory.enterContent"));
      return;
    }
    saving.set(true);
    formError.set(null);
    const editTarget = editingEntry();
    const spaceId = activeSpaceId();

    try {
      if (editTarget) {
        const cleanTags = payload.tags.filter((tag) => tag.toLowerCase() !== "pinned");
        const nextTags = editTarget.pinned ? [...cleanTags, "pinned"] : cleanTags;
        const updated = await apiClient.updateMemory(spaceId, editTarget.id, {
          content: payload.content,
          summary_line: payload.summary_line,
          category: payload.category,
          tier: payload.tier,
          topic_path: payload.topic_path,
          tags: nextTags,
          ...(editTarget.version_rev !== undefined ? { expected_rev: editTarget.version_rev } : {}),
        });
        replaceEntryInState(updated);
      } else {
        const rawSource = payload.source;
        const hasValidScheme = /^(fdb|mcp|https|http|external):\/\//i.test(rawSource);
        const created = await apiClient.createMemory(spaceId, {
          content: payload.content,
          ...(payload.summary_line ? { summary_line: payload.summary_line } : {}),
          category: payload.category,
          tier: payload.tier,
          ...(payload.topic_path ? { topic_path: payload.topic_path } : {}),
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          source_uri: hasValidScheme ? rawSource : `fdb://${spaceId}/manual/${Date.now()}`,
          source_label: rawSource && !hasValidScheme ? rawSource : undefined,
        });
        animateLayout(160);
        entries.update((list) => [created, ...list]);
        clearRecallState();
      }
      editorOpen.set(false);
    } catch (err) {
      if (editTarget && err instanceof MemoryConflictError) {
        const cleanTags = payload.tags.filter((tag) => tag.toLowerCase() !== "pinned");
        const nextTags = editTarget.pinned ? [...cleanTags, "pinned"] : cleanTags;
        editorOpen.set(false);
        conflictState.set({
          entryId: editTarget.id,
          conflict: err.conflict,
          myContent: payload.content,
          mySummaryLine: payload.summary_line,
          myCategory: payload.category,
          myTier: payload.tier,
          myTopicPath: payload.topic_path,
          myTags: nextTags,
        });
        return;
      }
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      formError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  const handleUseServerVersion = () => {
    const state = conflictState();
    if (!state) return;
    replaceEntryInState(state.conflict.latest);
    conflictState.set(null);
    pushToast({ title: t("memory.conflict.usedServerToast"), severity: "neutral" });
  };

  const handleOverwriteWithMine = async () => {
    const state = conflictState();
    if (!state) return;
    resolvingConflict.set(true);
    try {
      const updated = await apiClient.updateMemory(activeSpaceId(), state.entryId, {
        content: state.myContent,
        summary_line: state.mySummaryLine,
        category: state.myCategory,
        tier: state.myTier,
        topic_path: state.myTopicPath,
        tags: state.myTags,
        expected_rev: state.conflict.current_rev,
      });
      replaceEntryInState(updated);
      conflictState.set(null);
      pushToast({ title: t("memory.conflict.overwrittenToast"), severity: "success" });
    } catch (err) {
      if (err instanceof MemoryConflictError) {
        conflictState.set({ ...state, conflict: err.conflict });
      } else {
        pushToast({
          title: err instanceof Error ? err.message : t("common.saveFailed"),
          severity: "danger",
        });
      }
    } finally {
      resolvingConflict.set(false);
    }
  };

  const handleToggleTier = async (entry: MemoryEntry, forcedTier?: MemoryTier) => {
    const currentTier: MemoryTier = entry.tier ?? "cold_note";
    const nextTier: MemoryTier =
      forcedTier ?? (currentTier === "hot_index" ? "cold_note" : "hot_index");
    if (nextTier === currentTier) return;

    busyTierId.set(entry.id);
    try {
      const updated = await apiClient.updateMemory(activeSpaceId(), entry.id, {
        tier: nextTier,
        ...(entry.version_rev !== undefined ? { expected_rev: entry.version_rev } : {}),
      });
      animateLayout(160);
      replaceEntryInState(updated);
      pushToast({
        title:
          nextTier === "hot_index"
            ? t("memory.tier.promotedToast")
            : t("memory.tier.demotedToast"),
        severity: "success",
      });
    } catch (err) {
      if (err instanceof MemoryConflictError) {
        conflictState.set({
          entryId: entry.id,
          conflict: err.conflict,
          myContent: entry.content,
          mySummaryLine: entry.summary_line ?? "",
          myCategory: entry.category,
          myTier: nextTier,
          myTopicPath: entry.topic_path ?? "",
          myTags: entry.tags ?? [],
        });
        return;
      }
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    } finally {
      busyTierId.set(null);
    }
  };

  const handleTogglePin = async (entry: MemoryEntry) => {
    const nextPinned = !entry.pinned;
    const applyPin = (list: MemoryEntry[], value: boolean) =>
      list.map((item) => (item.id === entry.id ? { ...item, pinned: value } : item));
    animateLayout(160);
    entries.update((list) => applyPin(list, nextPinned));
    if (recallResult()) {
      recallResult.update((prev) =>
        prev
          ? {
              ...prev,
              entries: applyPin(prev.entries, nextPinned),
              hits: prev.hits.map((hit) =>
                hit.entry.id === entry.id
                  ? { ...hit, entry: { ...hit.entry, pinned: nextPinned } }
                  : hit,
              ),
            }
          : null,
      );
    }
    try {
      const updated = await apiClient.updateMemory(activeSpaceId(), entry.id, {
        pinned: nextPinned,
        tags: entry.tags,
      });
      const resolvedPinned = updated.pinned ?? nextPinned;
      replaceEntryInState({ ...entry, ...updated, pinned: resolvedPinned });
    } catch (err) {
      animateLayout(160);
      entries.update((list) => applyPin(list, !nextPinned));
      if (recallResult()) {
        recallResult.update((prev) =>
          prev
            ? {
                ...prev,
                entries: applyPin(prev.entries, !nextPinned),
                hits: prev.hits.map((hit) =>
                  hit.entry.id === entry.id
                    ? { ...hit, entry: { ...hit.entry, pinned: !nextPinned } }
                    : hit,
                ),
              }
            : null,
        );
      }
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    }
  };

  const handleDeleteWithUndo = (entry: MemoryEntry) => {
    const snapshot = { ...entry };
    const prevIndex = entries().findIndex((item) => item.id === entry.id);
    animateLayout(160);
    removeEntriesFromState(new Set([entry.id]));

    const spaceId = activeSpaceId();
    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteMemory(spaceId, snapshot.id).catch(() => {});
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    const shortDesc =
      snapshot.content.length > 18 ? `${snapshot.content.slice(0, 18)}…` : snapshot.content;

    toastUndo(
      t("memory.deletedToast"),
      () => {
        const pending = pendingDeleteTimers.get(snapshot.id);
        if (pending) {
          clearTimeout(pending);
          pendingDeleteTimers.delete(snapshot.id);
        }
        animateLayout(160);
        entries.update((list) => {
          if (list.some((item) => item.id === snapshot.id)) return list;
          const next = [...list];
          const idx = prevIndex >= 0 && prevIndex <= next.length ? prevIndex : 0;
          next.splice(idx, 0, snapshot);
          return next;
        });
      },
      shortDesc,
    );
  };

  const handleSaveConfig = async (req: UpdateMemoryProviderConfigRequest) => {
    savingConfig.set(true);
    const spaceId = activeSpaceId();
    try {
      const updated = await apiClient.updateMemoryConfig(spaceId, req);
      config.set(normalizeMemoryConfig(updated, spaceId));
      configOpen.set(false);
      pushToast({ title: t("memory.config.savedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("memory.config.saveFailed"),
        severity: "danger",
      });
    } finally {
      savingConfig.set(false);
    }
  };

  // Bulk handlers
  const handleToggleCheck = (entryId: string) => {
    selectedIds.update((list) =>
      list.includes(entryId) ? list.filter((id) => id !== entryId) : [...list, entryId],
    );
  };

  const handleBulkSelectAll = () => {
    selectedIds.set(visibleEntries().map((item) => item.id));
  };

  const handleBulkTier = async (targetTier: MemoryTier) => {
    const idSet = new Set(selectedIds());
    const targets = entries().filter(
      (item) => idSet.has(item.id) && (item.tier ?? "cold_note") !== targetTier,
    );
    if (targets.length === 0) {
      selectedIds.set([]);
      return;
    }
    bulkBusy.set(true);
    const spaceId = activeSpaceId();
    let updatedCount = 0;
    try {
      for (const item of targets) {
        try {
          const updated = await apiClient.updateMemory(spaceId, item.id, {
            tier: targetTier,
            ...(item.version_rev !== undefined ? { expected_rev: item.version_rev } : {}),
          });
          replaceEntryInState(updated);
          updatedCount += 1;
        } catch {
          // continue processing remaining selected entries
        }
      }
      selectedIds.set([]);
      if (updatedCount > 0) {
        pushToast({
          title: t("memory.select.batchDone", { count: String(updatedCount) }),
          severity: "success",
        });
      }
    } finally {
      bulkBusy.set(false);
    }
  };

  const handleBulkCopy = () => {
    const idSet = new Set(selectedIds());
    const selected = visibleEntries().filter((item) => idSet.has(item.id));
    if (selected.length === 0) return;
    void handleCopyText(renderEntriesMarkdown(selected));
  };

  const handleBulkDeleteWithUndo = () => {
    const idSet = new Set(selectedIds());
    const currentEntries = entries();
    const snapshots = currentEntries
      .map((item, idx) => ({ entry: { ...item }, idx }))
      .filter(({ entry }) => idSet.has(entry.id));
    if (snapshots.length === 0) return;

    animateLayout(160);
    removeEntriesFromState(idSet);

    const spaceId = activeSpaceId();
    for (const { entry } of snapshots) {
      const timer = setTimeout(() => {
        pendingDeleteTimers.delete(entry.id);
        void apiClient.deleteMemory(spaceId, entry.id).catch(() => {});
      }, 6200);
      pendingDeleteTimers.set(entry.id, timer);
    }

    toastUndo(t("memory.select.batchDeleted", { count: String(snapshots.length) }), () => {
      for (const { entry } of snapshots) {
        const pending = pendingDeleteTimers.get(entry.id);
        if (pending) {
          clearTimeout(pending);
          pendingDeleteTimers.delete(entry.id);
        }
      }
      animateLayout(160);
      entries.update((list) => {
        const next = [...list];
        const existing = new Set(next.map((item) => item.id));
        for (const { entry, idx } of snapshots) {
          if (existing.has(entry.id)) continue;
          const insertAt = Math.min(Math.max(0, idx), next.length);
          next.splice(insertAt, 0, entry);
          existing.add(entry.id);
        }
        return next;
      });
    });
  };

  return (
    <View class="flex-1 bg-background flex-col overflow-hidden" testID="memory-view">
      {/* Single-row 54px Header */}
      <View class="h-[54px] shrink-0 flex-row items-center justify-between px-4 border-b border-border gap-3">
        <View class="flex-row items-center gap-2 min-w-0">
          <Button
            testID="memory-rail-toggle"
            accessibilityLabel={t("memory.rail.toggle")}
            tooltip={<ToneTooltip label={t("memory.rail.toggle")} placement="bottom" />}
            style={MOTION.press}
            class={`h-8 w-8 rounded-[8px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
              railOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => {
              animateLayout(180);
              railOpen.set(!railOpen());
            }}
          >
            <ToneIcon name="panel-left" size={15} />
          </Button>

          <Text class="text-xl font-semibold text-foreground">{t("memory.title")}</Text>

          <View
            testID="memory-hot-tokens"
            accessibilityLabel={t("memory.hotTokensA11y", {
              used: String(budget().hotUsed),
              cap: String(budget().hotCap),
            })}
          >
            <ToneBadge
              label={t("memory.hotTokensUsage", {
                used: String(budget().hotUsed),
                cap: String(budget().hotCap),
              })}
              tone={hotTokenTone()}
            />
          </View>

          <Button
            testID="memory-harness-isolation-badge"
            accessibilityLabel={t("memory.harnessIsolationTooltip")}
            tooltip={
              <ToneTooltip label={t("memory.harnessIsolationTooltip")} placement="bottom" />
            }
            style={MOTION.press}
            class="rounded-full focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => configOpen.set(true)}
          >
            <ToneBadge label={t("memory.harnessIsolationBadge")} tone="neutral" />
          </Button>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneSegmented
            items={viewModeSegments()}
            value={viewMode}
            accessibilityLabel={t("memory.viewModeA11y")}
            onChange={(nextMode) => {
              animateLayout(160);
              viewMode.set(nextMode);
            }}
          />

          <ToneButton
            label={bulkMode() ? t("memory.select.exit") : t("memory.select.enter")}
            variant="ghost"
            size="sm"
            selected={bulkMode()}
            testID="memory-bulk-toggle"
            onPress={() => {
              animateLayout(160);
              const next = !bulkMode();
              bulkMode.set(next);
              if (!next) selectedIds.set([]);
            }}
          />

          <ToneButton
            label={t("memory.gov.toggle")}
            variant="ghost"
            size="sm"
            selected={governanceOpen()}
            testID="memory-governance-toggle"
            onPress={() => {
              animateLayout(180);
              governanceOpen.update((v) => !v);
            }}
          />

          <ToneButton
            label={t("memory.import.button")}
            variant="ghost"
            size="sm"
            testID="memory-import-open-btn"
            onPress={() => importModalOpen.set(true)}
          />

          <Button
            testID="memory-config-btn"
            accessibilityLabel={t("memory.config.open")}
            tooltip={<ToneTooltip label={t("memory.config.open")} placement="bottom" />}
            style={MOTION.press}
            class={`h-8 w-8 rounded-[8px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
              configOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => configOpen.set(true)}
          >
            <ToneIcon name="settings" size={14} />
          </Button>

          <Button
            testID="memory-search-toggle"
            accessibilityLabel={t("memory.search")}
            tooltip={<ToneTooltip label={t("memory.search")} placement="bottom" />}
            style={MOTION.press}
            class={`h-8 w-8 rounded-[8px] items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${
              searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => {
              animateLayout(180);
              const next = !searchOpen();
              searchOpen.set(next);
              if (!next) {
                searchRaw.set("");
                searchCommitted.set("");
                clearRecallState();
              }
            }}
          >
            <ToneIcon name="search" size={14} />
          </Button>

          <ToneButton
            label={t("memory.add")}
            variant="primary"
            size="sm"
            testID="memory-create-btn"
            onPress={() => openCreateDialog()}
          />
        </View>
      </View>

      {/* Collapsible M5 + E7 Governance Panel */}
      <If when={governanceOpen()}>
        <MemoryGovernancePanel
          driver={driverStatus()}
          switchingDriver={switchingDriver()}
          onSwitchDriver={(driver) => void handleSwitchDriver(driver)}
          strategies={strategies()}
          activeStrategySlug={activeStrategySlug()}
          switchingStrategy={switchingStrategy()}
          onSelectStrategy={(slug) => void handleSelectStrategy(slug)}
          personalOptIn={personalOptIn()}
          updatingOptIn={updatingOptIn()}
          onTogglePersonalOptIn={(enabled) => void handleTogglePersonalOptIn(enabled)}
          dreamRuns={dreamRuns()}
          undoingRunId={undoingRunId()}
          onUndoDreamRun={(runId) => void handleUndoDreamRun(runId)}
          metrics={effectiveMetrics()}
        />
      </If>

      {/* Filter & Sort Toolbar */}
      <View class="px-4 py-2 shrink-0 border-b border-border bg-surface flex-row items-center justify-between gap-2.5 flex-wrap">
        <View class="flex-row items-center gap-2 flex-wrap">
          <ToneSegmented
            items={tierSegments()}
            value={tierFilter}
            accessibilityLabel={t("memory.tierFilterA11y")}
            onChange={(tier) => {
              animateLayout(160);
              pinnedOnly.set(false);
              tierFilter.set(tier);
            }}
          />
          <Button
            selected={staleFilter() === "stale_only"}
            testID={staleFilter() === "stale_only" ? "memory-stale-all" : "memory-stale-only"}
            accessibilityLabel={
              staleFilter() === "stale_only"
                ? t("memory.stale.filterAll")
                : t("memory.stale.filterOnly")
            }
            style={MOTION.press}
            onPress={() => {
              animateLayout(160);
              staleFilter.update((prev) => (prev === "stale_only" ? "all" : "stale_only"));
            }}
            class={`min-h-8 py-1 px-2.5 rounded-full border flex-row items-center gap-1.5 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
              staleFilter() === "stale_only"
                ? "border-warning/50 bg-warning/12"
                : "border-border bg-background hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-base ${
                staleFilter() === "stale_only" ? "font-medium text-warning" : "text-ink-secondary"
              }`}
            >
              {t("memory.stale.filterOnly")}
            </Text>
            <If when={staleCount() > 0}>
              <Text
                class={`text-xs font-mono tabular-nums px-1.5 py-0.5 rounded-full ${
                  staleFilter() === "stale_only"
                    ? "bg-warning/20 text-warning font-semibold"
                    : "bg-tint-strong text-ink-secondary"
                }`}
              >
                {String(staleCount())}
              </Text>
            </If>
          </Button>
          <ToneSegmented
            items={categorySegments()}
            value={categoryFilter}
            accessibilityLabel={t("memory.filterA11y")}
            onChange={(cat) => {
              animateLayout(160);
              categoryFilter.set(cat);
            }}
          />
        </View>

        <View class="flex-row items-center gap-2">
          <View class="w-[152px]">
            <StyledSelect
              items={sortSelectItems(Boolean(recallResult()))}
              value={sortBy()}
              accessibilityLabel={t("memory.sort.label")}
              onChange={(val) => {
                if (val) sortBy.set(val as MemorySortMode);
              }}
            />
          </View>
        </View>
      </View>

      {/* Collapsible Dual-Mode Search Bar */}
      <If when={searchOpen()}>
        <View class="px-4 py-2 shrink-0 border-b border-border bg-surface flex-row items-center gap-2">
          <ToneInput
            class="flex-1 max-w-[520px]"
            value={searchRaw()}
            placeholder={t("memory.searchPlaceholder")}
            autoFocus={true}
            testID="memory-search-input"
            onChange={(v) => searchRaw.set(v)}
            onCommittedChange={(v) => searchCommitted.set(v)}
            onSubmit={(v) => {
              searchRaw.set(v);
              searchCommitted.set(v);
              void runRecall(v);
            }}
          />
          <If when={Boolean(searchRaw() || recallResult())}>
            <ToneButton
              label={t("common.clear")}
              variant="ghost"
              size="sm"
              testID="memory-search-clear"
              onPress={() => {
                searchRaw.set("");
                searchCommitted.set("");
                clearRecallState();
              }}
            />
          </If>
        </View>
      </If>

      {/* Recall Status Banner */}
      <If when={Boolean(recallResult())}>
        <View
          testID="memory-recall-banner"
          class="px-4 py-2 shrink-0 border-b border-border bg-tint-field/70 flex-row items-center justify-between gap-2 flex-wrap"
        >
          <View class="flex-row items-center gap-2 flex-wrap flex-1 min-w-0">
            <ToneIcon name="sparkles" size={13} class="tint-cobalt shrink-0" />
            <Text class="text-sm font-medium text-foreground tabular-nums">
              {t("memory.recall.banner", {
                count: String(recallResult()?.entries.length ?? 0),
              })}
            </Text>
            <ToneBadge
              label={t("memory.recall.driver", {
                driver: recallResult()?.active_driver ?? config().active_driver,
              })}
              tone="neutral"
            />
            <If when={Boolean(recallResult()?.external_fallback_notice)}>
              <ToneBadge
                label={recallResult()?.external_fallback_notice ?? ""}
                tone="warning"
              />
            </If>
          </View>
          <ToneButton
            label={t("common.clear")}
            variant="ghost"
            size="sm"
            testID="memory-recall-clear"
            onPress={() => {
              searchRaw.set("");
              searchCommitted.set("");
              clearRecallState();
            }}
          />
        </View>
      </If>

      {/* Three-Column Adaptive Workbench Body */}
      <View class="flex-1 flex-row overflow-hidden min-h-0">
        {/* Left Rail */}
        <If when={railOpen()}>
          <MemorySidebarRail
            tierFilter={tierFilter()}
            pinnedOnly={pinnedOnly()}
            categoryFilter={categoryFilter()}
            topicFilter={topicFilter()}
            budget={budget()}
            topicTree={topicTree()}
            categoryCounts={categoryCounts()}
            activeDriver={config().active_driver}
            strategySlug={config().strategy_skill_slug}
            onSelectScope={({ tier, pinnedOnly: nextPinnedOnly }) => {
              animateLayout(160);
              tierFilter.set(tier);
              pinnedOnly.set(nextPinnedOnly);
            }}
            onSelectTopic={(topic) => {
              animateLayout(160);
              topicFilter.set(topic);
            }}
            onSelectCategory={(cat) => {
              animateLayout(160);
              categoryFilter.set(cat);
            }}
            onOpenConfig={() => configOpen.set(true)}
          />
        </If>

        {/* Center Main Stage */}
        <View class="flex-1 min-w-0 flex-col overflow-hidden">
          <If
            when={viewMode() === "hot_doc"}
            else={
              <View class="flex-1 min-h-0 flex-col overflow-hidden">
                <Scroll
                  class="flex-1"
                  contentClass="px-6 py-5 gap-2.5 max-w-[860px] w-full self-center"
                >
                  <If
                    when={!loading() || entries().length > 0}
                    else={
                      <View class="gap-2.5">
                        <View style={G2} class="h-[84px] rounded-[14px] bg-surface" />
                        <View style={G2} class="h-[84px] rounded-[14px] bg-surface" />
                      </View>
                    }
                  >
                    <If
                      when={visibleEntries().length > 0}
                      else={
                        <If
                          when={entries().length > 0 && hasActiveFilters()}
                          else={
                            <ToneEmpty
                              title={t("memory.empty")}
                              actionLabel={t("memory.add")}
                              onAction={() => openCreateDialog()}
                            />
                          }
                        >
                          <View
                            style={G2}
                            class="rounded-[16px] border border-border bg-surface px-6 py-10 items-center gap-3"
                          >
                            <Text class="text-base font-medium text-ink-secondary">
                              {t("memory.emptyFiltered")}
                            </Text>
                            <ToneButton
                              label={t("memory.resetFilters")}
                              variant="secondary"
                              size="sm"
                              testID="memory-reset-filters"
                              onPress={resetFilters}
                            />
                          </View>
                        </If>
                      }
                    >
                      <Each of={visibleEntries()} key={(item) => item.id}>
                        {(item) => (
                          <MemoryEntryCard
                            entry={item()}
                            selected={selectedEntryId() === item().id}
                            bulkMode={bulkMode()}
                            checked={selectedIds().includes(item().id)}
                            recallHit={recallHitById().get(item().id)}
                            busyTier={busyTierId() === item().id}
                            onSelect={(entry) => {
                              animateLayout(160);
                              selectedEntryId.set(entry.id);
                            }}
                            onToggleCheck={handleToggleCheck}
                            onToggleTier={(entry) => void handleToggleTier(entry)}
                            onTogglePin={(entry) => void handleTogglePin(entry)}
                            onOpenHistory={(entry) => versionModalEntry.set(entry)}
                            onEdit={openEditDialog}
                            onDelete={handleDeleteWithUndo}
                            onOpenSourceUri={handleOpenSourceUri}
                          />
                        )}
                      </Each>
                    </If>
                  </If>
                </Scroll>

                {/* Bulk Action Floating Bar */}
                <If when={bulkMode() && selectedIds().length > 0}>
                  <View
                    testID="memory-bulk-bar"
                    style={G2}
                    class="shrink-0 self-start mx-6 mb-4 px-4 py-2.5 rounded-[14px] border border-border bg-surface flex-row items-center gap-3 flex-wrap"
                  >
                    <View class="flex-row items-center gap-2">
                      <Text class="text-base font-semibold text-foreground tabular-nums">
                        {t("memory.select.count", { count: String(selectedIds().length) })}
                      </Text>
                      <ToneButton
                        label={t("memory.select.selectAll")}
                        variant="ghost"
                        size="sm"
                        testID="memory-bulk-select-all"
                        onPress={handleBulkSelectAll}
                      />
                      <ToneButton
                        label={t("memory.select.clear")}
                        variant="ghost"
                        size="sm"
                        testID="memory-bulk-clear"
                        onPress={() => selectedIds.set([])}
                      />
                    </View>
                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      <ToneButton
                        label={t("memory.select.batchPromote")}
                        variant="secondary"
                        size="sm"
                        busy={bulkBusy()}
                        testID="memory-bulk-promote"
                        onPress={() => void handleBulkTier("hot_index")}
                      />
                      <ToneButton
                        label={t("memory.select.batchDemote")}
                        variant="secondary"
                        size="sm"
                        busy={bulkBusy()}
                        testID="memory-bulk-demote"
                        onPress={() => void handleBulkTier("cold_note")}
                      />
                      <ToneButton
                        label={t("memory.select.batchCopy")}
                        variant="secondary"
                        size="sm"
                        testID="memory-bulk-copy"
                        onPress={handleBulkCopy}
                      />
                      <ToneButton
                        label={t("memory.select.batchDelete")}
                        variant="danger"
                        size="sm"
                        testID="memory-bulk-delete"
                        onPress={handleBulkDeleteWithUndo}
                      />
                    </View>
                  </View>
                </If>
              </View>
            }
          >
            <MemoryHotDocView
              entries={entries()}
              hotCap={config().hot_token_cap}
              strategySlug={config().strategy_skill_slug}
              busyTierId={busyTierId()}
              onCopyMarkdown={(md) => void handleCopyText(md)}
              onSelectEntry={(entry) => {
                animateLayout(160);
                selectedEntryId.set(entry.id);
              }}
              onEditEntry={openEditDialog}
              onDemoteEntry={(entry) => void handleToggleTier(entry, "cold_note")}
              onCreateHot={() => openCreateDialog("hot_index")}
            />
          </If>
        </View>

        {/* Right Detail Inspector */}
        <If when={Boolean(selectedEntry())}>
          <MemoryDetailInspector
            entry={selectedEntry()}
            hotCap={config().hot_token_cap}
            recallHit={selectedEntry() ? recallHitById().get(selectedEntry()!.id) : undefined}
            busyTier={selectedEntry() ? busyTierId() === selectedEntry()!.id : false}
            onClose={() => {
              animateLayout(160);
              selectedEntryId.set(null);
            }}
            onToggleTier={(entry) => void handleToggleTier(entry)}
            onTogglePin={(entry) => void handleTogglePin(entry)}
            onEdit={openEditDialog}
            onOpenHistory={(entry) => versionModalEntry.set(entry)}
            onDelete={handleDeleteWithUndo}
            onCopyText={(text) => void handleCopyText(text)}
            onOpenSourceUri={handleOpenSourceUri}
          />
        </If>
      </View>

      {/* Create / Edit Memory Dialog */}
      <MemoryEditorDialog
        open={editorOpen()}
        editingEntry={editingEntry()}
        defaultTier={editorDefaultTier()}
        existingTopicPaths={topicTree().allPaths}
        currentHotTokens={budget().hotUsed}
        hotTokenCap={config().hot_token_cap}
        saving={saving()}
        formError={formError()}
        onClearError={() => formError.set(null)}
        onClose={() => editorOpen.set(false)}
        onSubmit={(payload) => void handleSaveEntry(payload)}
      />

      {/* Optimistic CAS 409 Conflict Resolution Dialog */}
      <MemoryConflictDialog
        conflictState={conflictState()}
        resolving={resolvingConflict()}
        onClose={() => conflictState.set(null)}
        onUseServer={handleUseServerVersion}
        onOverwrite={() => void handleOverwriteWithMine()}
      />

      {/* Provider & Strategy Config Sheet */}
      <MemoryConfigSheet
        open={configOpen()}
        config={config()}
        budget={budget()}
        saving={savingConfig()}
        busyDemoteId={busyTierId()}
        onClose={() => configOpen.set(false)}
        onSave={(req) => void handleSaveConfig(req)}
        onDemoteEntry={(entry) => void handleToggleTier(entry, "cold_note")}
      />

      {/* 30-day Version History & Line Diff Modal */}
      <MemoryVersionModal
        open={Boolean(versionModalEntry())}
        spaceId={activeSpaceId()}
        entry={versionModalEntry()}
        onClose={() => versionModalEntry.set(null)}
        onRestored={(restored) => {
          replaceEntryInState(restored);
        }}
      />

      {/* M7 External Memory Migration Wizard */}
      <MemoryImportModal
        open={importModalOpen()}
        spaceId={activeSpaceId()}
        existingEntries={entries()}
        onClose={() => importModalOpen.set(false)}
        onImported={() => void loadMemories(activeSpaceId())}
      />
    </View>
  );
}
