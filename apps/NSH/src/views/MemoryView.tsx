/**
 * MemoryView — Clean, real MemoryHub wired to `/api/v1/spaces/{space_id}/memory/*`.
 * Native sliding `Tabs` category switcher (`全部 / 事实 / 偏好 / 决策 / 流程 / 事件`),
 * CJK IME-guarded recall search (`Enter` recalls, `Esc` clears), inline edit, pin toggle,
 * and reversible delete with Undo toast.
 */
import { cleanup, computed, effect, type JSX, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../lib/api";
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
import type { MemoryEntry, RouteParams, WorkbenchRoute } from "../lib/types";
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
import { StyledSelect } from "./workspace/StyledSelect";
import { formatShortDateTime } from "./workspace/workspaceData";

type MemoryCategoryFilter = "all" | MemoryEntry["category"];

const CATEGORY_SPECS: ReadonlyArray<{ value: MemoryEntry["category"]; labelKey: MessageKey }> = [
  { value: "fact", labelKey: "memory.cat.fact" },
  { value: "preference", labelKey: "memory.cat.preference" },
  { value: "decision", labelKey: "memory.cat.decision" },
  { value: "procedure", labelKey: "memory.cat.procedure" },
  { value: "context", labelKey: "memory.cat.context" },
];

const CATEGORY_LABEL_KEYS: Record<MemoryEntry["category"], MessageKey> = {
  fact: "memory.cat.fact",
  preference: "memory.cat.preference",
  decision: "memory.cat.decision",
  procedure: "memory.cat.procedure",
  context: "memory.cat.context",
};

function memoryCategoryLabel(category: MemoryEntry["category"] | undefined): string {
  const key = category ? CATEGORY_LABEL_KEYS[category] : undefined;
  return key ? t(key) : (category ?? t("memory.cat.fact"));
}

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

  // Per-field controlled signals (#7538)
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const categoryFilter = signal<MemoryCategoryFilter>("all");

  // Create / Edit dialog signals
  const editorOpen = signal<boolean>(false);
  const editingEntryId = signal<string | null>(null);
  const draftContent = signal<string>("");
  const draftCategory = signal<MemoryEntry["category"]>("fact");
  const draftSource = signal<string>("");
  const saving = signal<boolean>(false);
  const formError = signal<string | null>(null);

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
      const res = await apiClient.listMemory(spaceId);
      entries.set(res.entries ?? []);
    } catch {
      entries.set([]);
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadMemories(spaceId));
  });

  const openCreateDialog = () => {
    editingEntryId.set(null);
    draftContent.set("");
    draftCategory.set("fact");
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
      // Fallback to structural fdb:// resource parsing when validator is unavailable or 3-segment legacy URI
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

  const visibleEntries = computed<MemoryEntry[]>(() => {
    const sourceList = recallResults() ?? entries();
    const q = searchCommitted().trim().toLowerCase();
    const cat = categoryFilter();
    return sourceList
      .filter((item) => {
        if (cat !== "all" && item.category !== cat) return false;
        if (!recallResults() && q) {
          const hay = `${item.content} ${item.source ?? ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return b.updated_at.localeCompare(a.updated_at);
      });
  });

  const openEditDialog = (entry: MemoryEntry) => {
    editingEntryId.set(entry.id);
    draftContent.set(entry.content);
    draftCategory.set(entry.category);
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

    try {
      if (editId) {
        const updated = await apiClient.updateMemory(spaceId, editId, {
          content,
          category: draftCategory(),
        });
        entries.update((list) => list.map((item) => (item.id === editId ? updated : item)));
      } else {
        const rawSource = draftSource().trim();
        const hasValidScheme = /^(fdb|mcp|https|http|external):\/\//i.test(rawSource);
        const created = await apiClient.createMemory(spaceId, {
          content,
          category: draftCategory(),
          source_uri: hasValidScheme ? rawSource : `fdb://${spaceId}/manual/${Date.now()}`,
          source_label: rawSource && !hasValidScheme ? rawSource : undefined,
        });
        animateLayout(160);
        entries.update((list) => [created, ...list]);
        recallResults.set(null);
      }
      editorOpen.set(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("common.saveFailed");
      formError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      saving.set(false);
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
      entries.update((list) => list.map((item) => (item.id === entry.id ? merged : item)));
      if (recallResults()) {
        recallResults.update((list) =>
          list ? list.map((item) => (item.id === entry.id ? merged : item)) : null,
        );
      }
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
      {/* Single-row 54px Header with Native Sliding Category Tabs */}
      <View class="h-[54px] flex-row items-center justify-between px-6 border-b border-border gap-3">
        <View class="flex-row items-center gap-3">
          <Text class="text-base font-semibold text-foreground">{t("memory.title")}</Text>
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
                    <View class="flex-row items-center gap-2">
                      <ToneBadge
                        label={memoryCategoryLabel(item().category)}
                        tone="neutral"
                      />
                      <If when={Boolean(item().pinned)}>
                        <View class="h-1.5 w-1.5 rounded-full bg-cobalt" />
                      </If>
                      <If when={Boolean(item().source_uri?.startsWith("fdb://") || item().source?.startsWith("fdb://"))}>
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
                          <Text class="text-xs text-cobalt font-mono truncate max-w-[320px]">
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
                        <Text class="text-xs text-ink-tertiary font-mono truncate max-w-[320px]">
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
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => editorOpen.set(false)} />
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
        <View class="gap-1">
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
    </View>
  );
}
