/**
 * MemoryView — Clean, real MemoryHub wired to `/api/v1/spaces/{space_id}/memory/*` (ADR-0006 P1/P2).
 * Includes M5 governance (PG17/MCP Driver switcher + health, Space SKILL.md strategy & 6-param preview,
 * Dream run logs + one-click undo, stale filter, personal cross-space preference opt-in, E7 5 North Star
 * metrics), M7 external memory migration wizard (`MemoryImportModal`), CAS 409 conflict resolution,
 * 30-day version history modal, `fdb://` jump, pin toggle, and reversible 6.2s Undo delete.
 */
import { cleanup, computed, effect, type JSX, keymap, Scroll, signal, Text, View } from "nsh";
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
  MemoryConflictBody,
  MemoryDriverKind,
  MemoryDriverStatus,
  MemoryDreamRun,
  MemoryEntry,
  MemoryMetricsSummary,
  MemoryStrategyPreset,
  MemoryTier,
  RouteParams,
  WorkbenchRoute,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { MemoryImportModal } from "./MemoryImportModal";
import { MemoryGovernancePanel } from "./memory/MemoryGovernancePanel";
import {
  BUILTIN_STRATEGY_PRESETS,
  computeFallbackMemoryMetrics,
  createDefaultDriverStatus,
  DEFAULT_DRIVER_STATUS,
} from "./memory/memoryGovernance";
import { MemoryVersionModal } from "./memory/MemoryVersionModal";
import { StyledSelect } from "./workspace/StyledSelect";
import { formatShortDateTime } from "./workspace/workspaceData";

type MemoryCategoryFilter = "all" | MemoryEntry["category"];
type MemoryTierFilter = "all" | MemoryTier;
type MemoryStaleFilter = "all" | "stale_only";

interface ConflictResolutionState {
  entryId: string;
  conflict: MemoryConflictBody;
  myContent: string;
  myCategory: MemoryEntry["category"];
  myTier: MemoryTier;
  myTopicPath: string;
}

const CATEGORY_SPECS: ReadonlyArray<{ value: MemoryEntry["category"]; labelKey: MessageKey }> = [
  { value: "fact", labelKey: "memory.cat.fact" },
  { value: "preference", labelKey: "memory.cat.preference" },
  { value: "decision", labelKey: "memory.cat.decision" },
  { value: "procedure", labelKey: "memory.cat.procedure" },
  { value: "episode", labelKey: "memory.cat.episode" },
];

const CATEGORY_LABEL_KEYS: Record<MemoryEntry["category"], MessageKey> = {
  fact: "memory.cat.fact",
  preference: "memory.cat.preference",
  decision: "memory.cat.decision",
  procedure: "memory.cat.procedure",
  episode: "memory.cat.episode",
};

function memoryCategoryLabel(category: MemoryEntry["category"] | undefined): string {
  const key = category ? CATEGORY_LABEL_KEYS[category] : undefined;
  return key ? t(key) : (category ?? t("memory.cat.fact"));
}

function memoryTierLabel(tier: MemoryTier | undefined): string {
  return tier === "hot_index" ? t("memory.tier.hot_index") : t("memory.tier.cold_note");
}

function estimateEntryTokens(entry: MemoryEntry): number {
  if (typeof entry.token_estimate === "number" && entry.token_estimate >= 0) {
    return entry.token_estimate;
  }
  const len = entry.content.trim().length;
  return len === 0 ? 0 : Math.max(1, Math.ceil(len / 2));
}

const tierSegments = (): readonly ToneSegmentedItem<MemoryTierFilter>[] => [
  { value: "all", label: t("common.all"), testID: "memory-tier-all" },
  { value: "hot_index", label: t("memory.tier.hot_index"), testID: "memory-tier-hot_index" },
  { value: "cold_note", label: t("memory.tier.cold_note"), testID: "memory-tier-cold_note" },
];

const staleSegments = (): readonly ToneSegmentedItem<MemoryStaleFilter>[] => [
  { value: "all", label: t("memory.stale.filterAll"), testID: "memory-stale-all" },
  { value: "stale_only", label: t("memory.stale.filterOnly"), testID: "memory-stale-only" },
];

const draftTierSegments = (): readonly ToneSegmentedItem<MemoryTier>[] => [
  { value: "hot_index", label: t("memory.tier.hot_index"), testID: "memory-draft-tier-hot_index" },
  { value: "cold_note", label: t("memory.tier.cold_note"), testID: "memory-draft-tier-cold_note" },
];

const categorySegments = (): readonly ToneSegmentedItem<MemoryCategoryFilter>[] => [
  { value: "all", label: t("common.all"), testID: "memory-cat-all" },
  ...CATEGORY_SPECS.map((opt) => ({
    value: opt.value as MemoryCategoryFilter,
    label: t(opt.labelKey),
    testID: `memory-cat-${opt.value}`,
  })),
];

const categorySelectItems = (): SelectItem[] =>
  CATEGORY_SPECS.map((opt) => ({
    value: opt.value,
    title: t(opt.labelKey),
  }));

export function MemoryView(): JSX.Element {
  const entries = signal<MemoryEntry[]>([]);
  const recallResults = signal<MemoryEntry[] | null>(null);
  const loading = signal<boolean>(true);
  const searchOpen = signal<boolean>(false);
  const governanceOpen = signal<boolean>(false);
  const importModalOpen = signal<boolean>(false);

  // Per-field controlled signals (#7538)
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const tierFilter = signal<MemoryTierFilter>("all");
  const categoryFilter = signal<MemoryCategoryFilter>("all");
  const staleFilter = signal<MemoryStaleFilter>("all");

  // M5 + E7 Governance state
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

  // Create / Edit dialog signals
  const editorOpen = signal<boolean>(false);
  const editingEntryId = signal<string | null>(null);
  const editingExpectedRev = signal<number | undefined>(undefined);
  const draftContent = signal<string>("");
  const draftCategory = signal<MemoryEntry["category"]>("fact");
  const draftTier = signal<MemoryTier>("cold_note");
  const draftTopicPath = signal<string>("");
  const draftSource = signal<string>("");
  const saving = signal<boolean>(false);
  const formError = signal<string | null>(null);

  // Optimistic CAS 409 conflict resolution dialog
  const conflictState = signal<ConflictResolutionState | null>(null);
  const resolvingConflict = signal<boolean>(false);

  // 30-day Version History modal
  const versionModalEntry = signal<MemoryEntry | null>(null);

  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const unbindEscape = keymap.bind(
    "escape",
    () => {
      if (searchOpen() || recallResults()) {
        animateLayout(180);
        searchOpen.set(false);
        searchRaw.set("");
        searchCommitted.set("");
        recallResults.set(null);
      }
    },
    { when: "always" },
  );

  cleanup(() => {
    unbindEscape();
    for (const timer of pendingDeleteTimers.values()) {
      clearTimeout(timer);
    }
    pendingDeleteTimers.clear();
  });

  const loadMemories = async (spaceId: string) => {
    loading.set(true);
    recallResults.set(null);
    try {
      const nativeDriverPromise =
        typeof nativeBridge.memoryDriverStatus === "function"
          ? nativeBridge.memoryDriverStatus({ spaceId }).catch(() => null)
          : Promise.resolve(null);
      const [memRes, govRes, dreamRes, metricsRes, nativeDriver] = await Promise.all([
        apiClient.listMemory(spaceId).catch(() => ({ entries: [] as MemoryEntry[] })),
        apiClient.getMemoryGovernance(spaceId).catch(() => null),
        apiClient.listDreamRuns(spaceId).catch(() => ({ runs: [] as MemoryDreamRun[] })),
        apiClient.getMemoryMetrics(spaceId).catch(() => null),
        nativeDriverPromise,
      ]);
      entries.set(memRes.entries ?? []);
      if (govRes) {
        const baseDriver = govRes.driver ?? null;
        if (baseDriver && nativeDriver) {
          driverStatus.set({
            ...baseDriver,
            mode: nativeDriver.mode ?? baseDriver.mode,
            degraded: nativeDriver.degraded ?? baseDriver.degraded,
            provider: nativeDriver.provider ?? baseDriver.provider,
            detail: baseDriver.detail ?? nativeDriver.detail,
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

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadMemories(spaceId));
  });

  const activeHotTokenCap = computed<number>(() => {
    const active = strategies().find((s) => s.slug === activeStrategySlug());
    return active?.policy.hot_token_cap ?? 1200;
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
              detail: updated.detail ?? nativeDriver.detail,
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
      // Keep toggled state in offline/mocked environments unless explicitly rejected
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

  const openCreateDialog = () => {
    editingEntryId.set(null);
    editingExpectedRev.set(undefined);
    draftContent.set("");
    draftCategory.set("fact");
    draftTier.set(tierFilter() === "hot_index" ? "hot_index" : "cold_note");
    draftTopicPath.set("");
    draftSource.set("");
    formError.set(null);
    editorOpen.set(true);
  };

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

  const resolveFdbUriNavigation = (
    rawUri: string,
  ): { route: WorkbenchRoute; params: RouteParams } | "manual" | null => {
    const trimmed = rawUri.trim();
    if (!trimmed.startsWith("fdb://")) return null;
    if (/[\x00-\x20\x7f-\x9f\\<>"';`]/.test(trimmed)) return null;
    const lower = trimmed.toLowerCase();
    if (
      lower.includes("%2e") ||
      lower.includes("%2f") ||
      lower.includes("%5c") ||
      lower.includes("..")
    ) {
      return null;
    }

    const mapResource = (
      provider: string,
      kind: string,
      id: string,
      anchor?: string,
    ): { route: WorkbenchRoute; params: RouteParams } | "manual" | null => {
      const p = provider.toLowerCase();
      const k = kind.toLowerCase();
      const cleanId = id.replace(/^\/+|\/+$/g, "");
      if (!cleanId) return null;
      if (p === "manual" || k === "manual") return "manual";
      if (p === "tables" || p === "table" || k === "table" || k === "record") {
        const tableId = cleanId.split("/")[0];
        return { route: "tables", params: { tableId, ...(anchor ? { anchor } : {}) } };
      }
      if (p === "files" || p === "file" || k === "file") {
        return { route: "files", params: { fileId: cleanId } };
      }
      if (
        p === "conversations" ||
        p === "conversation" ||
        p === "agent" ||
        k === "conversation" ||
        k === "chat"
      ) {
        return { route: "agent", params: { conversationId: cleanId } };
      }
      if (p === "memory" || k === "memory") {
        return { route: "memory", params: {} };
      }
      if (
        p === "pages" ||
        p === "kb" ||
        p === "docs" ||
        p === "doc" ||
        k === "doc" ||
        k === "page" ||
        k === "document"
      ) {
        return { route: "pages", params: { pageId: cleanId, ...(anchor ? { anchor } : {}) } };
      }
      return null;
    };

    try {
      const verdict = nativeBridge.validateDeepLink(trimmed) as {
        valid: boolean;
        kind?: string;
        route?: string;
        parsed?: {
          resource?: { provider?: string; kind?: string; id?: string; anchor?: string };
        };
      };
      if (verdict.valid) {
        if (verdict.kind === "pair") {
          return { route: "settings", params: { settingsSection: "servers" } };
        }
        const res = verdict.parsed?.resource;
        if (res?.provider && res?.kind && res?.id) {
          const mapped = mapResource(res.provider, res.kind, res.id, res.anchor);
          if (mapped) return mapped;
        }
      }
    } catch {
      // Fallback to structural fdb:// resource parsing
    }

    const withoutScheme = trimmed.slice("fdb://".length);
    const [pathPart, anchorPart] = withoutScheme.split("#", 2);
    const segs = pathPart.split("/").filter(Boolean);
    if (segs.length === 0) return null;
    if (segs[0].toLowerCase() === "pair") {
      return { route: "settings", params: { settingsSection: "servers" } };
    }
    if (segs.length >= 4) {
      return mapResource(segs[1], segs[2], segs.slice(3).join("/"), anchorPart);
    }
    if (segs.length === 3) {
      return mapResource(segs[1], segs[1], segs[2], anchorPart);
    }
    return null;
  };

  const handleOpenSourceUri = (uri: string) => {
    const target = resolveFdbUriNavigation(uri);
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
      recallResults.set(null);
      return;
    }
    try {
      const res = await apiClient.recallMemory(activeSpaceId(), q, 30);
      recallResults.set(res.entries ?? []);
    } catch {
      recallResults.set(null);
    }
  };

  const hotTokensUsed = computed<number>(() =>
    entries().reduce(
      (sum, item) => ((item.tier ?? "cold_note") === "hot_index" ? sum + estimateEntryTokens(item) : sum),
      0,
    ),
  );

  const hotTokenTone = computed<"neutral" | "warning" | "danger">(() => {
    const used = hotTokensUsed();
    const cap = activeHotTokenCap();
    if (used > cap) return "danger";
    if (used >= Math.floor(cap * 0.9)) return "warning";
    return "neutral";
  });

  const visibleEntries = computed<MemoryEntry[]>(() => {
    const sourceList = recallResults() ?? entries();
    const q = searchCommitted().trim().toLowerCase();
    const tier = tierFilter();
    const cat = categoryFilter();
    const staleMode = staleFilter();
    return sourceList
      .filter((item) => {
        const entryTier: MemoryTier = item.tier ?? "cold_note";
        if (tier !== "all" && entryTier !== tier) return false;
        if (cat !== "all" && item.category !== cat) return false;
        if (staleMode === "stale_only" && !item.stale) return false;
        if (!recallResults() && q) {
          const hay = `${item.content} ${item.topic_path ?? ""} ${item.source ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return b.updated_at.localeCompare(a.updated_at);
      });
  });

  const replaceEntryInState = (updated: MemoryEntry) => {
    entries.update((list) => list.map((item) => (item.id === updated.id ? updated : item)));
    if (recallResults()) {
      recallResults.update((list) =>
        list ? list.map((item) => (item.id === updated.id ? updated : item)) : null,
      );
    }
  };

  const openEditDialog = (entry: MemoryEntry) => {
    editingEntryId.set(entry.id);
    editingExpectedRev.set(entry.version_rev);
    draftContent.set(entry.content);
    draftCategory.set(entry.category);
    draftTier.set(entry.tier ?? "cold_note");
    draftTopicPath.set(entry.topic_path ?? "");
    draftSource.set(entry.source_uri ?? entry.source ?? "");
    formError.set(null);
    editorOpen.set(true);
  };

  const handleSaveEntry = async () => {
    const content = draftContent().trim();
    if (!content) {
      formError.set(t("memory.enterContent"));
      return;
    }
    saving.set(true);
    formError.set(null);
    const editId = editingEntryId();
    const spaceId = activeSpaceId();
    const nextTier = draftTier();
    const nextTopicPath = draftTopicPath().trim();

    try {
      if (editId) {
        const updated = await apiClient.updateMemory(spaceId, editId, {
          content,
          category: draftCategory(),
          tier: nextTier,
          topic_path: nextTopicPath,
          ...(editingExpectedRev() !== undefined ? { expected_rev: editingExpectedRev() } : {}),
        });
        replaceEntryInState(updated);
      } else {
        const rawSource = draftSource().trim();
        const hasValidScheme = /^(fdb|mcp|https|http|external):\/\//i.test(rawSource);
        const created = await apiClient.createMemory(spaceId, {
          content,
          category: draftCategory(),
          tier: nextTier,
          ...(nextTopicPath ? { topic_path: nextTopicPath } : {}),
          source_uri: hasValidScheme ? rawSource : `fdb://${spaceId}/manual/${Date.now()}`,
          source_label: rawSource && !hasValidScheme ? rawSource : undefined,
        });
        animateLayout(160);
        entries.update((list) => [created, ...list]);
        recallResults.set(null);
      }
      editorOpen.set(false);
    } catch (err) {
      if (editId && err instanceof MemoryConflictError) {
        editorOpen.set(false);
        conflictState.set({
          entryId: editId,
          conflict: err.conflict,
          myContent: content,
          myCategory: draftCategory(),
          myTier: nextTier,
          myTopicPath: nextTopicPath,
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
        category: state.myCategory,
        tier: state.myTier,
        topic_path: state.myTopicPath,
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

  const handleTogglePin = async (entry: MemoryEntry) => {
    const nextPinned = !entry.pinned;
    const applyPin = (list: MemoryEntry[], value: boolean) =>
      list.map((item) => (item.id === entry.id ? { ...item, pinned: value } : item));
    animateLayout(160);
    entries.update((list) => applyPin(list, nextPinned));
    if (recallResults()) {
      recallResults.update((list) => (list ? applyPin(list, nextPinned) : null));
    }
    try {
      const updated = await apiClient.updateMemory(activeSpaceId(), entry.id, {
        pinned: nextPinned,
        tags: entry.tags,
      });
      const resolvedPinned = updated.pinned ?? nextPinned;
      const merged: MemoryEntry = { ...entry, ...updated, pinned: resolvedPinned };
      replaceEntryInState(merged);
    } catch (err) {
      animateLayout(160);
      entries.update((list) => applyPin(list, !nextPinned));
      if (recallResults()) {
        recallResults.update((list) => (list ? applyPin(list, !nextPinned) : null));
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
    entries.update((list) => list.filter((item) => item.id !== entry.id));
    if (recallResults()) {
      recallResults.update((list) => (list ? list.filter((item) => item.id !== entry.id) : null));
    }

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

  return (
    <View class="flex-1 bg-background flex-col overflow-hidden" testID="memory-view">
      {/* Single-row 54px Header */}
      <View class="h-[54px] flex-row items-center justify-between px-6 border-b border-border gap-3">
        <View class="flex-row items-center gap-2.5">
          <Text class="text-base font-semibold text-foreground">{t("memory.title")}</Text>
          <View
            testID="memory-hot-tokens"
            accessibilityLabel={t("memory.hotTokensA11y", {
              used: String(hotTokensUsed()),
              cap: String(activeHotTokenCap()),
            })}
          >
            <ToneBadge
              label={t("memory.hotTokensUsage", {
                used: String(hotTokensUsed()),
                cap: String(activeHotTokenCap()),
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
            onPress={() => {
              pushToast({
                title: t("memory.harnessIsolationBadge"),
                description: t("memory.harnessIsolationTooltip"),
                severity: "neutral",
                timeout: 4000,
              });
            }}
          >
            <ToneBadge label={t("memory.harnessIsolationBadge")} tone="neutral" />
          </Button>
        </View>

        <View class="flex-row items-center gap-2">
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
            variant="secondary"
            size="sm"
            testID="memory-import-open-btn"
            onPress={() => importModalOpen.set(true)}
          />
          <Button
            testID="memory-search-toggle"
            accessibilityLabel={t("memory.search")}
            tooltip={<ToneTooltip label={t("memory.search")} />}
            style={MOTION.press}
            class={`h-8 w-8 rounded-full border border-border items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
            onPress={() => {
              animateLayout(180);
              const next = !searchOpen();
              searchOpen.set(next);
              if (!next) {
                searchRaw.set("");
                searchCommitted.set("");
                recallResults.set(null);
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
            onPress={openCreateDialog}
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

      {/* Tier + Stale + Category Filter Toolbar */}
      <View class="px-6 py-2 border-b border-border bg-surface flex-row items-center justify-between gap-3 flex-wrap">
        <View class="flex-row items-center gap-2 flex-wrap">
          <ToneSegmented
            items={tierSegments()}
            value={tierFilter}
            accessibilityLabel={t("memory.tierFilterA11y")}
            onChange={(tier) => {
              animateLayout(160);
              tierFilter.set(tier);
            }}
          />
          <ToneSegmented
            items={staleSegments()}
            value={staleFilter}
            accessibilityLabel={t("memory.stale.filterOnly")}
            onChange={(mode) => {
              animateLayout(160);
              staleFilter.set(mode);
            }}
          />
        </View>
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

      {/* Collapsible Search Bar */}
      <If when={searchOpen()}>
        <View class="px-6 py-2.5 border-b border-border bg-surface flex-row items-center gap-2">
          <ToneInput
            class="flex-1 max-w-[480px]"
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
          <If when={Boolean(searchRaw() || recallResults())}>
            <ToneButton
              label={t("common.clear")}
              variant="ghost"
              size="sm"
              testID="memory-search-clear"
              onPress={() => {
                searchRaw.set("");
                searchCommitted.set("");
                recallResults.set(null);
              }}
            />
          </If>
        </View>
      </If>

      {/* Entries List */}
      <Scroll class="flex-1" contentClass="px-8 py-6 gap-2.5 max-w-[820px] w-full self-center">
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
              <ToneEmpty
                title={t("memory.empty")}
                actionLabel={t("memory.add")}
                onAction={openCreateDialog}
              />
            }
          >
            <Each of={visibleEntries()} key={(item) => item.id}>
              {(item) => (
                <View
                  style={G2}
                  class="rounded-[14px] bg-surface px-4 py-3.5 gap-2"
                  testID={`memory-entry-${item().id}`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1.5 flex-wrap flex-1">
                      <ToneBadge
                        label={memoryTierLabel(item().tier)}
                        tone={item().tier === "hot_index" ? "accent" : "neutral"}
                      />
                      <ToneBadge label={memoryCategoryLabel(item().category)} tone="neutral" />
                      <If when={Boolean(item().stale)}>
                        <View testID={`memory-stale-badge-${item().id}`}>
                          <ToneBadge label={t("memory.stale.badge")} tone="warning" />
                        </View>
                      </If>
                      <If when={Boolean(item().topic_path)}>
                        <Text
                          testID={`memory-topic-${item().id}`}
                          class="text-xs font-mono text-ink-secondary truncate max-w-[200px]"
                        >
                          {item().topic_path ?? ""}
                        </Text>
                      </If>
                      <Text
                        testID={`memory-rev-${item().id}`}
                        class="text-xs font-mono text-ink-tertiary tabular-nums"
                      >
                        {`v${item().version_rev ?? 1}`}
                      </Text>
                      <If when={Boolean(item().pinned)}>
                        <View class="h-1.5 w-1.5 rounded-full bg-cobalt" />
                      </If>
                      <If
                        when={Boolean(
                          item().source_uri?.startsWith("fdb://") ||
                            item().source?.startsWith("fdb://"),
                        )}
                      >
                        <Button
                          testID={`memory-source-${item().id}`}
                          accessibilityLabel={t("memory.openSourceA11y", {
                            source: item().source_label || item().source || item().source_uri || "",
                          })}
                          style={MOTION.press}
                          class="px-1.5 py-0.5 rounded-[6px] hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                          onPress={() => {
                            const uri = item().source_uri?.startsWith("fdb://")
                              ? item().source_uri!
                              : item().source!;
                            handleOpenSourceUri(uri);
                          }}
                        >
                          <Text class="text-xs text-cobalt font-mono truncate max-w-[280px]">
                            {item().source_label || item().source || item().source_uri || ""}
                          </Text>
                        </Button>
                      </If>
                      <If
                        when={
                          Boolean(item().source) &&
                          !item().source_uri?.startsWith("fdb://") &&
                          !item().source?.startsWith("fdb://")
                        }
                      >
                        <Text class="text-xs text-ink-tertiary font-mono truncate max-w-[280px]">
                          {item().source ?? ""}
                        </Text>
                      </If>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <Text class="text-xs text-ink-tertiary tabular-nums mr-1">
                        {formatShortDateTime(item().updated_at)}
                      </Text>
                      <ToneButton
                        label={item().pinned ? t("memory.unpin") : t("memory.pin")}
                        variant="ghost"
                        size="sm"
                        selected={Boolean(item().pinned)}
                        testID={`memory-pin-${item().id}`}
                        onPress={() => void handleTogglePin(item())}
                      />
                      <ToneButton
                        label={t("memory.history")}
                        variant="ghost"
                        size="sm"
                        testID={`memory-history-${item().id}`}
                        onPress={() => versionModalEntry.set(item())}
                      />
                      <ToneButton
                        label={t("common.edit")}
                        variant="ghost"
                        size="sm"
                        testID={`memory-edit-${item().id}`}
                        onPress={() => openEditDialog(item())}
                      />
                      <ToneButton
                        label={t("common.delete")}
                        variant="ghost"
                        size="sm"
                        testID={`memory-delete-${item().id}`}
                        onPress={() => handleDeleteWithUndo(item())}
                      />
                    </View>
                  </View>
                  <Text class="text-sm text-foreground">{item().content}</Text>
                  <If when={Boolean(item().stale && item().stale_reason)}>
                    <Text class="text-xs text-attention">{item().stale_reason ?? ""}</Text>
                  </If>
                </View>
              )}
            </Each>
          </If>
        </If>
      </Scroll>

      {/* Create / Edit Memory Dialog */}
      <ToneDialog
        open={editorOpen()}
        title={editingEntryId() ? t("memory.edit") : t("memory.add")}
        testID="memory-editor-dialog"
        onClose={() => editorOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => editorOpen.set(false)}
            />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={saving()}
              testID="memory-save-btn"
              onPress={() => void handleSaveEntry()}
            />
          </View>
        }
      >
        <View class="flex-row items-end gap-3">
          <View class="gap-1 flex-1">
            <Text class="text-xs font-medium text-ink-secondary">{t("memory.typeLabel")}</Text>
            <StyledSelect
              items={categorySelectItems()}
              value={draftCategory()}
              accessibilityLabel={t("memory.typeA11y")}
              onChange={(value) => {
                if (value) draftCategory.set(value as MemoryEntry["category"]);
              }}
            />
          </View>
          <View class="gap-1">
            <Text class="text-xs font-medium text-ink-secondary">{t("memory.tierLabel")}</Text>
            <ToneSegmented
              items={draftTierSegments()}
              value={draftTier}
              accessibilityLabel={t("memory.tierA11y")}
              onChange={(value) => draftTier.set(value)}
            />
          </View>
        </View>

        <ToneInput
          label={t("memory.topicPathLabel")}
          value={draftTopicPath()}
          placeholder={t("memory.topicPathPlaceholder")}
          testID="memory-topic-input"
          onChange={(v) => draftTopicPath.set(v)}
        />

        <ToneInput
          label={t("memory.contentLabel")}
          value={draftContent()}
          placeholder={t("memory.contentPlaceholder")}
          multiline={true}
          error={formError()}
          autoFocus={true}
          testID="memory-content-input"
          inputClass="min-h-[84px]"
          onChange={(v) => {
            draftContent.set(v);
            if (formError()) formError.set(null);
          }}
        />

        <If when={!editingEntryId()}>
          <ToneInput
            label={t("memory.sourceOptional")}
            value={draftSource()}
            placeholder="fdb://…"
            testID="memory-source-input"
            onChange={(v) => draftSource.set(v)}
          />
        </If>
      </ToneDialog>

      {/* Optimistic CAS 409 Conflict Resolution Dialog */}
      <ToneDialog
        open={Boolean(conflictState())}
        role="alertdialog"
        widthClass="w-[520px]"
        title={t("memory.conflict.title")}
        description={
          conflictState()
            ? t("memory.conflict.desc", {
                expected: String(conflictState()!.conflict.expected_rev),
                current: String(conflictState()!.conflict.current_rev),
              })
            : undefined
        }
        testID="memory-conflict-dialog"
        onClose={() => conflictState.set(null)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("memory.conflict.useServer")}
              variant="ghost"
              disabled={resolvingConflict()}
              testID="memory-conflict-use-server"
              onPress={handleUseServerVersion}
            />
            <ToneButton
              label={t("memory.conflict.overwrite")}
              variant="primary"
              busy={resolvingConflict()}
              testID="memory-conflict-overwrite"
              onPress={() => void handleOverwriteWithMine()}
            />
          </View>
        }
      >
        <If when={Boolean(conflictState())}>
          <View class="gap-2.5">
            <View style={G2} class="rounded-[12px] bg-tint-field px-3.5 py-2.5 gap-1">
              <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                {t("memory.conflict.serverLabel", {
                  rev: String(conflictState()!.conflict.current_rev),
                })}
              </Text>
              <Text class="text-sm text-foreground">
                {conflictState()!.conflict.latest.content}
              </Text>
            </View>
            <View style={G2} class="rounded-[12px] bg-surface border border-border px-3.5 py-2.5 gap-1">
              <Text class="text-xs font-medium text-ink-secondary">
                {t("memory.conflict.mineLabel")}
              </Text>
              <Text class="text-sm text-foreground">{conflictState()!.myContent}</Text>
            </View>
          </View>
        </If>
      </ToneDialog>

      {/* 30-day Version History Modal */}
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
