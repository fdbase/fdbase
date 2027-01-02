/**
 * PluginsSettingsPane — macOS App Store-inspired Plugin Marketplace & Management view for FDBase NSH.
 *
 * Mounted both as the top-level `PluginsView` (`⌘7`) and inside Settings → Plugins.
 * Information architecture:
 * - Restrained 2-row header (`PluginStoreHeader`) with search, `+ Add ▾`, `···` overflow, and channel rail
 * - Channels (no bloated "All" dump):
 *   - `discover`   : Editorial Nano Banana hero cards + curated shelves with `See All ›`
 *   - `core`       : Two-layer parent-child core modules (deduplicated, zero jargon)
 *   - `extensions` : MCP Servers, AI Skills, and Sidecar extensions with dedicated empty states
 *   - `template`   : Zero-code Fit-Out business templates
 *   - `theme`      : Tone UI miniature window swatch preview cards
 *   - `harness`    : Local CLI agent harnesses with one-click re-detection
 *   - `installed`  : Quiet right-aligned management view of enabled/installed items
 */
import { computed, effect, type JSX, linkedSignal, signal, Text, View } from "nsh";
import { apiClient } from "../../lib/api";
import {
  canUninstallLocalePack,
  installedLocaleIds,
  installLocalePack,
  type MessageKey,
  resolvedLocale,
  setLocalePreference,
  t,
  uninstallLocalePack,
} from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  mergePluginStoreCatalog,
  PLUGIN_MARKET_GROUP_LABEL_KEY,
  PLUGIN_MARKET_GROUP_ORDER,
  type PluginMarketGroup,
  type StorePluginItem,
} from "../../lib/pluginCatalog";
import {
  isParentContainerPlugin,
  isSamePluginId,
  partitionParentChildCorePlugins,
  resolvePluginParentId,
} from "../../lib/pluginHierarchy";
import {
  type AiStarterBundle,
  buildTemplateFitoutManifest,
  pickPresetText,
} from "../../lib/pluginPresets";
import {
  activeRouteParams,
  activeSpaceId,
  activeThemePreset,
  applyStoreTheme,
  buildExtensionSlotContributions,
  navigate,
  pushToast,
  setExtensionSlotContributions,
  type StoreThemeSlug,
  syncSpacePluginEnabled,
} from "../../lib/store";
import type {
  FitoutInstallSummary,
  HarnessAgentInfo,
  McpServerSummary,
  PluginItem,
  SkillSummary,
  UnifiedExtensionEntry,
} from "../../lib/types";
import { G2, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { McpServerSheet } from "./McpServerSheet";
import { ParentChildPluginGroupCard } from "./ParentChildPluginGroupCard";
import { PluginDetailView } from "./PluginDetailView";
import { PluginPermissionDialog } from "./PluginPermissionDialog";
import { PluginStoreCard } from "./PluginStoreCard";
import { PluginStoreDiscoverView } from "./PluginStoreDiscoverView";
import { PluginStoreHeader, type PluginStoreTab } from "./PluginStoreHeader";
import { SkillEditorSheet } from "./SkillEditorSheet";
import { ThemePreviewCard } from "./ThemePreviewCard";

interface CardPairRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

interface GroupedPluginSection {
  group: PluginMarketGroup;
  testId: string;
  titleKey: MessageKey;
  items: StorePluginItem[];
}

function pairItemsIntoRows(list: StorePluginItem[]): CardPairRow[] {
  const rows: CardPairRow[] = [];
  for (let i = 0; i < list.length; i += 2) {
    const left = list[i];
    const right = list[i + 1] ?? null;
    rows.push({
      key: right ? `${left.id}::${right.id}` : `${left.id}::single`,
      left,
      right,
    });
  }
  return rows;
}

export function PluginsSettingsPane(): JSX.Element {
  const backendPlugins = signal<PluginItem[]>([]);
  const extensionCatalog = signal<UnifiedExtensionEntry[]>([]);
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const mcpServers = signal<McpServerSummary[]>([]);
  const skills = signal<SkillSummary[]>([]);
  const fitoutInstalls = signal<FitoutInstallSummary[]>([]);

  const activeTab = linkedSignal<PluginStoreTab>(() =>
    activeRouteParams().anchor === "theme" ? "theme" : "discover",
  );
  const searchDraft = signal("");
  const searchQuery = signal("");
  const selectedPluginId = signal<string | null>(null);
  const loading = signal(false);
  const hotReloading = signal(false);
  const hotReloadStatus = signal("");
  const pendingPermissionItem = signal<StorePluginItem | null>(null);
  const addPopoverOpen = signal(false);
  const morePopoverOpen = signal(false);
  const isZh = () => resolvedLocale() === "zh-CN";

  const busyIds = signal<Record<string, boolean>>({});
  const applyingBundleId = signal<string | null>(null);
  const mcpSheetOpen = signal(false);
  const editingMcp = signal<McpServerSummary | null>(null);
  const skillSheetOpen = signal(false);
  const editingSkill = signal<SkillSummary | null>(null);

  const isBusy = (id: string): boolean => Boolean(busyIds()[id]);
  const setBusy = (id: string, busy: boolean): void => {
    busyIds.update((prev) => {
      if (busy) return { ...prev, [id]: true };
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const allStoreItems = computed<StorePluginItem[]>(() =>
    mergePluginStoreCatalog({
      backendPlugins: backendPlugins(),
      extensionCatalog: extensionCatalog(),
      harnesses: harnesses(),
      locale: resolvedLocale(),
      mcpServers: mcpServers(),
      skills: skills(),
      fitoutInstalls: fitoutInstalls(),
      activeThemeSlug: activeThemePreset(),
      installedLocales: installedLocaleIds(),
      activeLocale: resolvedLocale(),
    }),
  );

  const installedItems = computed<StorePluginItem[]>(() =>
    allStoreItems().filter((i) => i.enabled || i.status === "connected" || i.status === "installed"),
  );

  const selectedPlugin = computed<StorePluginItem | null>(() => {
    const id = selectedPluginId();
    return id ? (allStoreItems().find((item) => item.id === id || item.slug === id) ?? null) : null;
  });

  const totalCoreCount = computed(() => allStoreItems().filter((i) => i.kind === "core").length);
  const enabledCoreCount = computed(() => allStoreItems().filter((i) => i.kind === "core" && i.enabled).length);
  const connectedCount = computed(
    () => allStoreItems().filter((i) => i.kind !== "core" && (i.status === "connected" || i.status === "installed")).length,
  );
  const deployedTemplateCount = computed(
    () => allStoreItems().filter((i) => i.kind === "template" && i.status === "installed").length,
  );

  const corePartition = computed(() =>
    partitionParentChildCorePlugins(allStoreItems().filter((i) => i.kind === "core")),
  );
  const installedCorePartition = computed(() =>
    partitionParentChildCorePlugins(installedItems().filter((i) => i.kind === "core")),
  );
  const installedNonCoreItems = computed(() => installedItems().filter((i) => i.kind !== "core"));

  const mcpItems = computed(() => allStoreItems().filter((i) => i.kind === "mcp"));
  const skillItems = computed(() => allStoreItems().filter((i) => i.kind === "skill"));
  const sidecarItems = computed(() => allStoreItems().filter((i) => i.kind === "plugin"));
  const templateItems = computed(() => allStoreItems().filter((i) => i.kind === "template"));
  const themeItems = computed(() => allStoreItems().filter((i) => i.kind === "theme"));
  const localeItems = computed(() => allStoreItems().filter((i) => i.kind === "locale"));
  const harnessItems = computed(() => allStoreItems().filter((i) => i.kind === "harness"));

  const isSearching = computed(() => searchQuery().trim().length > 0);

  const searchGroupedSections = computed<GroupedPluginSection[]>(() => {
    const q = searchQuery().trim().toLowerCase();
    if (!q) return [];
    const matched = allStoreItems().filter((item) => item.searchHaystack.includes(q));
    const sections: GroupedPluginSection[] = [];
    for (const group of PLUGIN_MARKET_GROUP_ORDER) {
      const groupItems = matched.filter((item) => item.marketGroup === group);
      if (groupItems.length === 0) continue;
      sections.push({
        group,
        testId: `plugins-section-${group}`,
        titleKey: PLUGIN_MARKET_GROUP_LABEL_KEY[group],
        items: groupItems,
      });
    }
    return sections;
  });

  let loadSeq = 0;

  const loadAll = async (targetSpaceId?: string) => {
    const seq = ++loadSeq;
    const spaceId = targetSpaceId ?? activeSpaceId();
    loading.set(true);
    try {
      const [plugRes, catRes, mcpList, skillList, fitoutList, harnessList] = await Promise.all([
        apiClient.listPlugins(spaceId).catch(() => ({ plugins: [] as PluginItem[] })),
        apiClient
          .getExtensionCatalog(spaceId)
          .catch(() => ({ entries: [] as UnifiedExtensionEntry[] })),
        apiClient.listMcpServers(spaceId).catch(() => [] as McpServerSummary[]),
        apiClient.listSkills(spaceId).catch(() => [] as SkillSummary[]),
        apiClient.listFitoutInstalls(spaceId).catch(() => [] as FitoutInstallSummary[]),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
      ]);
      if (seq !== loadSeq) return;
      backendPlugins.set(plugRes.plugins);
      extensionCatalog.set(catRes.entries);
      setExtensionSlotContributions(buildExtensionSlotContributions(catRes.entries));
      mcpServers.set(mcpList);
      skills.set(skillList);
      fitoutInstalls.set(fitoutList);
      harnesses.set(harnessList);
    } finally {
      if (seq === loadSeq) {
        loading.set(false);
      }
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    queueMicrotask(() => {
      void loadAll(spaceId);
    });
  });

  const upsertMcpServer = (server: McpServerSummary) => {
    mcpServers.update((list) => {
      const exists = list.some((s) => s.id === server.id);
      return exists ? list.map((s) => (s.id === server.id ? server : s)) : [server, ...list];
    });
  };

  const upsertSkill = (skill: SkillSummary) => {
    skills.update((list) => {
      const exists = list.some((s) => s.id === skill.id);
      return exists ? list.map((s) => (s.id === skill.id ? skill : s)) : [skill, ...list];
    });
  };

  const upsertFitoutInstall = (install: FitoutInstallSummary) => {
    fitoutInstalls.update((list) => {
      const exists = list.some((f) => f.id === install.id || f.pack_id === install.pack_id);
      return exists
        ? list.map((f) => (f.id === install.id || f.pack_id === install.pack_id ? install : f))
        : [install, ...list];
    });
  };

  const handleHotReload = async () => {
    if (hotReloading()) return;
    hotReloading.set(true);
    hotReloadStatus.set(t("settings.plugins.hotReloading"));
    try {
      let reloadedCount: number | null = null;
      try {
        const res = await apiClient.reloadExtensions(activeSpaceId(), true);
        if (typeof res?.reloaded === "number") {
          reloadedCount = res.reloaded;
        }
      } catch {
        // Fallback to full catalog reload when dev reload endpoint is unavailable
      }
      await loadAll();
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, "0");
      const mm = String(now.getMinutes()).padStart(2, "0");
      const ss = String(now.getSeconds()).padStart(2, "0");
      hotReloadStatus.set(
        reloadedCount !== null
          ? isZh()
            ? `已热重载 ${reloadedCount} 个插件 · ${hh}:${mm}:${ss}`
            : `Reloaded ${reloadedCount} plugins · ${hh}:${mm}:${ss}`
          : isZh()
            ? `已热重载目录 · ${hh}:${mm}:${ss}`
            : `Catalog reloaded · ${hh}:${mm}:${ss}`,
      );
      pushToast({
        title: isZh() ? "本地开发插件已完成热重载" : "Local dev plugins hot-reloaded",
        severity: "success",
      });
    } finally {
      hotReloading.set(false);
    }
  };

  const executeToggle = async (item: StorePluginItem, enabled: boolean) => {
    if (isBusy(item.id)) return;
    setBusy(item.id, true);

    try {
      if (item.kind === "mcp" && item.mcpServer) {
        const prev = mcpServers();
        const srvId = item.mcpServer.id;
        mcpServers.update((list) =>
          list.map((s) => (s.id === srvId ? { ...s, enabled } : s)),
        );
        try {
          const updated = await apiClient.updateMcpServer(srvId, { enabled });
          upsertMcpServer(updated);
          pushToast({
            title: enabled
              ? t("settings.plugins.toast.enabled", { name: item.title })
              : t("settings.plugins.toast.disabled", { name: item.title }),
            severity: "success",
          });
        } catch {
          mcpServers.set(prev);
          pushToast({
            title: t("settings.plugins.toggleFailed", { name: item.title }),
            severity: "danger",
          });
        }
        return;
      }

      if (item.kind === "skill" && item.skillRecord) {
        const prev = skills();
        const skillId = item.skillRecord.id;
        skills.update((list) =>
          list.map((s) => (s.id === skillId ? { ...s, enabled } : s)),
        );
        try {
          const updated = await apiClient.updateSkill(skillId, { enabled });
          upsertSkill(updated);
          pushToast({
            title: enabled
              ? t("settings.plugins.toast.enabled", { name: item.title })
              : t("settings.plugins.toast.disabled", { name: item.title }),
            severity: "success",
          });
        } catch {
          skills.set(prev);
          pushToast({
            title: t("settings.plugins.toggleFailed", { name: item.title }),
            severity: "danger",
          });
        }
        return;
      }

      const spaceId = activeSpaceId();
      const targetId = item.backendPluginId ?? item.id;
      const prevList = backendPlugins();
      const togglingParent = isParentContainerPlugin(targetId);
      const applyOptimistic = (list: PluginItem[]): PluginItem[] => {
        const exists = list.some((p) => isSamePluginId(p.id, targetId) || p.module_id === item.moduleId);
        const nextList = exists
          ? list.map((p) =>
              isSamePluginId(p.id, targetId) || p.module_id === item.moduleId
                ? { ...p, enabled, self_enabled: enabled, effective_enabled: enabled }
                : p,
            )
          : [
              ...list,
              {
                id: targetId,
                module_id: item.moduleId,
                name: item.title,
                description: item.tagline,
                driver: "builtin" as const,
                enabled,
                self_enabled: enabled,
                effective_enabled: enabled,
                parent_id: item.parentId ?? null,
              },
            ];
        if (!togglingParent) return nextList;
        return nextList.map((p) => {
          const pid = resolvePluginParentId(p.id, p.parent_id);
          if (!pid || !isSamePluginId(pid, targetId)) return p;
          const childSelf = typeof p.self_enabled === "boolean" ? p.self_enabled : p.enabled;
          const childEff = enabled && childSelf;
          return { ...p, self_enabled: childSelf, effective_enabled: childEff, enabled: childEff };
        });
      };
      backendPlugins.update(applyOptimistic);

      try {
        const updated = await apiClient.togglePlugin(targetId, enabled, spaceId);
        backendPlugins.update((list) => {
          const hit = list.some((p) => isSamePluginId(p.id, updated.id) || isSamePluginId(p.id, targetId));
          const merged = hit
            ? list.map((p) => (isSamePluginId(p.id, updated.id) || isSamePluginId(p.id, targetId) ? { ...p, ...updated } : p))
            : [...list, updated];
          if (!togglingParent) return merged;
          const parentEff = updated.effective_enabled ?? updated.enabled;
          return merged.map((p) => {
            const pid = resolvePluginParentId(p.id, p.parent_id);
            if (!pid || !isSamePluginId(pid, targetId)) return p;
            const childSelf = typeof p.self_enabled === "boolean" ? p.self_enabled : p.enabled;
            const childEff = parentEff && childSelf;
            return { ...p, self_enabled: childSelf, effective_enabled: childEff, enabled: childEff };
          });
        });
        syncSpacePluginEnabled(spaceId, updated.id || targetId, enabled);
        pushToast({
          title: enabled
            ? t("settings.plugins.toast.enabled", { name: item.title })
            : t("settings.plugins.toast.disabled", { name: item.title }),
          severity: "success",
        });
      } catch {
        backendPlugins.set(prevList);
        pushToast({
          title: t("settings.plugins.toggleFailed", { name: item.title }),
          severity: "danger",
        });
      }
    } finally {
      setBusy(item.id, false);
    }
  };

  const handleDeployTemplate = async (item: StorePluginItem) => {
    if (isBusy(item.id)) return;
    const manifest = buildTemplateFitoutManifest(item.slug);
    if (!manifest) {
      pushToast({
        title: t("settings.plugins.toast.templateFailed", { name: item.title }),
        severity: "danger",
      });
      return;
    }

    setBusy(item.id, true);
    try {
      const installed = await apiClient.importFitout({
        space_id: activeSpaceId(),
        manifest,
      });
      upsertFitoutInstall(installed);
      pushToast({
        title: t("settings.plugins.toast.templateDeployed", { name: item.title }),
        severity: "success",
      });
    } catch {
      pushToast({
        title: t("settings.plugins.toast.templateFailed", { name: item.title }),
        severity: "danger",
      });
    } finally {
      setBusy(item.id, false);
    }
  };

  const handleApplyTheme = (item: StorePluginItem) => {
    applyStoreTheme(item.slug as StoreThemeSlug);
    pushToast({ title: t("settings.plugins.toast.themeApplied", { name: item.title }), severity: "success" });
  };

  const handleInstallLocale = (item: StorePluginItem) => {
    const loc = item.localePack?.locale;
    if (!loc) return;
    if (installLocalePack(loc)) {
      pushToast({ title: t("settings.plugins.toast.localeInstalled", { name: item.title }), severity: "success" });
    }
  };

  const handleUninstallLocale = (item: StorePluginItem) => {
    const loc = item.localePack?.locale;
    if (!loc) return;
    if (!canUninstallLocalePack(loc)) {
      pushToast({ title: t("settings.plugins.locale.lastLocaleGuard"), severity: "warning" });
      return;
    }
    if (uninstallLocalePack(loc)) {
      pushToast({ title: t("settings.plugins.toast.localeUninstalled", { name: item.title }), severity: "success" });
    }
  };

  const handleApplyLocale = (item: StorePluginItem) => {
    const loc = item.localePack?.locale;
    if (!loc) return;
    if (!item.localePack?.installed) installLocalePack(loc);
    setLocalePreference(loc);
    pushToast({ title: t("settings.plugins.toast.localeApplied", { name: item.title }), severity: "success" });
  };

  const handleApplyBundle = async (bundle: AiStarterBundle) => {
    if (applyingBundleId()) return;
    applyingBundleId.set(bundle.id);

    const spaceId = activeSpaceId();
    const currentItems = allStoreItems();
    const bundleName = pickPresetText(bundle.title, resolvedLocale());
    let enabledCount = 0;
    let deployedCount = 0;
    let hadFailure = false;

    try {
      for (const coreId of bundle.corePlugins) {
        const item = currentItems.find((i) => i.id === coreId);
        if (item?.enabled) continue;
        const targetId = item?.backendPluginId ?? coreId;
        try {
          const updated = await apiClient.togglePlugin(targetId, true, spaceId);
          backendPlugins.update((list) => {
            const hit = list.some((p) => p.id === updated.id || p.id === targetId);
            if (!hit) return [...list, updated];
            return list.map((p) => (p.id === updated.id || p.id === targetId ? updated : p));
          });
          syncSpacePluginEnabled(spaceId, updated.id || targetId, true);
          enabledCount += 1;
        } catch {
          hadFailure = true;
        }
      }

      for (const tplSlug of bundle.templateSlugs) {
        const item = currentItems.find(
          (i) => i.slug === tplSlug || i.id === `fdbase.template.${tplSlug}`,
        );
        if (item?.status === "installed") continue;
        const manifest = buildTemplateFitoutManifest(tplSlug);
        if (!manifest) {
          hadFailure = true;
          continue;
        }
        try {
          const installed = await apiClient.importFitout({
            space_id: spaceId,
            manifest,
          });
          upsertFitoutInstall(installed);
          deployedCount += 1;
        } catch {
          hadFailure = true;
        }
      }

      if (hadFailure) {
        pushToast({
          title: t("settings.plugins.toast.bundleFailed", { name: bundleName }),
          severity: "warning",
        });
      } else {
        pushToast({
          title: t("settings.plugins.toast.bundleApplied", {
            name: bundleName,
            enabled: enabledCount,
            deployed: deployedCount,
          }),
          severity: "success",
        });
      }
    } finally {
      applyingBundleId.set(null);
    }
  };

  const handleRefreshHarnesses = async () => {
    try {
      const list = await nativeBridge.harnessRegistry();
      harnesses.set(list);
      pushToast({
        title: t("settings.plugins.toast.harnessRefreshed", { count: list.length }),
        severity: "success",
      });
    } catch {
      pushToast({
        title: t("settings.plugins.toast.harnessRefreshed", { count: harnesses().length }),
        severity: "warning",
      });
    }
  };

  const handleToggle = async (item: StorePluginItem, enabled: boolean) => {
    if (enabled && item.kind !== "core") {
      pendingPermissionItem.set(item);
      return;
    }
    await executeToggle(item, enabled);
  };

  const handleOpenRoute = (item: StorePluginItem) => {
    if (!item.openRoute) return;
    navigate(item.openRoute);
  };

  const openDetail = (item: StorePluginItem) => {
    animateAgentLayout(160);
    selectedPluginId.set(item.id);
  };

  const closeDetail = () => {
    animateAgentLayout(160);
    selectedPluginId.set(null);
  };

  const selectTab = (tab: PluginStoreTab) => {
    animateAgentLayout(140);
    searchDraft.set("");
    searchQuery.set("");
    activeTab.set(tab);
  };

  const clearSearch = () => {
    searchDraft.set("");
    searchQuery.set("");
  };

  const handleMcpSaved = (server: McpServerSummary) => {
    upsertMcpServer(server);
    mcpSheetOpen.set(false);
    editingMcp.set(null);
  };

  const handleMcpDeleted = (serverId: string) => {
    mcpServers.update((list) => list.filter((s) => s.id !== serverId));
    if (selectedPluginId() === `mcp.${serverId}`) {
      closeDetail();
    }
  };

  const handleSkillSaved = (skill: SkillSummary) => {
    upsertSkill(skill);
    skillSheetOpen.set(false);
    editingSkill.set(null);
  };

  const handleSkillDeleted = (skillId: string) => {
    skills.update((list) => list.filter((s) => s.id !== skillId));
    if (selectedPluginId() === `skill.${skillId}`) {
      closeDetail();
    }
  };

  const renderCardGrid = (list: () => StorePluginItem[], mode: "discover" | "manage" = "discover") => (
    <View class="gap-1">
      <Each of={pairItemsIntoRows(list())} key={(row) => row.key}>
        {(row) => (
          <View class="flex-row gap-3 items-center">
            <PluginStoreCard
              item={row().left}
              mode={mode}
              busy={isBusy(row().left.id)}
              onSelect={openDetail}
              onToggle={(item, enabled) => void handleToggle(item, enabled)}
              onOpenRoute={handleOpenRoute}
              onDeployTemplate={(item) => void handleDeployTemplate(item)}
              onApplyTheme={handleApplyTheme}
              onInstallLocale={handleInstallLocale}
              onUninstallLocale={handleUninstallLocale}
              onApplyLocale={handleApplyLocale}
            />
            <If when={row().right !== null} else={<View class="flex-1 min-w-0" />}>
              <PluginStoreCard
                item={row().right!}
                mode={mode}
                busy={isBusy(row().right!.id)}
                onSelect={openDetail}
                onToggle={(item, enabled) => void handleToggle(item, enabled)}
                onOpenRoute={handleOpenRoute}
                onDeployTemplate={(item) => void handleDeployTemplate(item)}
                onApplyTheme={handleApplyTheme}
                onInstallLocale={handleInstallLocale}
                onUninstallLocale={handleUninstallLocale}
                onApplyLocale={handleApplyLocale}
              />
            </If>
          </View>
        )}
      </Each>
    </View>
  );

  return (
    <View testID="plugins-store-pane" class="gap-6 pb-8">
      <If
        when={selectedPlugin() !== null}
        else={
          <View class="gap-6">
            {/* Restrained 2-row App Store Header */}
            <PluginStoreHeader
              activeTab={activeTab()}
              installedCount={installedItems().length}
              searchDraft={searchDraft()}
              searchQuery={searchQuery()}
              loading={loading()}
              hotReloading={hotReloading()}
              hotReloadStatus={hotReloadStatus()}
              addPopoverOpen={addPopoverOpen()}
              morePopoverOpen={morePopoverOpen()}
              enabledCoreCount={enabledCoreCount()}
              totalCoreCount={totalCoreCount()}
              connectedCount={connectedCount()}
              mcpCount={mcpServers().length}
              skillCount={skills().length}
              deployedTemplateCount={deployedTemplateCount()}
              onSelectTab={selectTab}
              onSearchDraftChange={(val) => searchDraft.set(val)}
              onSearchCommit={(val) => searchQuery.set(val)}
              onClearSearch={clearSearch}
              onAddPopoverChange={(open) => addPopoverOpen.set(open)}
              onMorePopoverChange={(open) => morePopoverOpen.set(open)}
              onAddMcp={() => {
                editingMcp.set(null);
                mcpSheetOpen.set(true);
              }}
              onAddSkill={() => {
                editingSkill.set(null);
                skillSheetOpen.set(true);
              }}
              onBrowseTemplates={() => selectTab("template")}
              onRefresh={() => void loadAll()}
              onHotReload={() => void handleHotReload()}
              onNavigateSettings={(section) => navigate("settings", { settingsSection: section })}
              onNavigateAgent={() => navigate("agent")}
            />

            {/* Global Cross-Channel Search Results */}
            <If when={isSearching()}>
              <If
                when={searchGroupedSections().length > 0}
                else={
                  <ToneEmpty
                    title={t("settings.plugins.emptyFiltered")}
                    description={t("settings.plugins.emptyFilteredDesc")}
                    actionLabel={t("settings.plugins.clearFilters")}
                    onAction={clearSearch}
                  />
                }
              >
                <View testID="plugins-search-results" class="gap-7">
                  <Each of={searchGroupedSections()} key={(section) => section.group}>
                    {(section) => (
                      <View testID={section().testId} class="gap-1">
                        <View class="flex-row items-baseline gap-2 pb-2 border-b border-border mb-2">
                          <Text class="text-lg font-semibold text-foreground">
                            {t(section().titleKey)}
                          </Text>
                          <Text class="text-sm text-ink-tertiary tabular-nums">
                            {section().items.length}
                          </Text>
                        </View>
                        {renderCardGrid(() => section().items, "manage")}
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </If>

            {/* Channel Views (when not searching) */}
            <If when={!isSearching()}>
              {/* 1. Discover (Editorial Home) */}
              <If when={activeTab() === "discover"}>
                <PluginStoreDiscoverView
                  items={allStoreItems()}
                  applyingBundleId={applyingBundleId()}
                  isBusy={isBusy}
                  onSelectTab={selectTab}
                  onSelectPlugin={openDetail}
                  onTogglePlugin={(item, enabled) => void handleToggle(item, enabled)}
                  onOpenRoute={handleOpenRoute}
                  onDeployTemplate={(item) => void handleDeployTemplate(item)}
                  onApplyTheme={handleApplyTheme}
                  onApplyBundle={(bundle) => void handleApplyBundle(bundle)}
                  onAddMcp={() => {
                    editingMcp.set(null);
                    mcpSheetOpen.set(true);
                  }}
                />
              </If>

              {/* 2. Core Modules (Deduplicated Parent-Child Hierarchy, zero jargon) */}
              <If when={activeTab() === "core"}>
                <View testID="plugins-channel-core" class="gap-4">
                  <View class="flex-row items-baseline justify-between gap-2 pb-2 border-b border-border">
                    <Text class="text-lg font-semibold text-foreground">
                      {t("settings.plugins.tab.core")}
                    </Text>
                    <Text class="text-sm text-ink-tertiary tabular-nums">
                      {t("settings.plugins.enabledSummary", {
                        enabled: enabledCoreCount(),
                        total: totalCoreCount(),
                      })}
                    </Text>
                  </View>

                  <View testID="plugins-parent-child-hierarchy" class="gap-3">
                    <Each of={corePartition().groups} key={(g) => g.parent.id}>
                      {(group) => (
                        <ParentChildPluginGroupCard
                          group={group()}
                          isBusy={isBusy}
                          onSelect={openDetail}
                          onToggle={(item, enabled) => void handleToggle(item, enabled)}
                          onOpenRoute={handleOpenRoute}
                        />
                      )}
                    </Each>
                  </View>

                  <If when={corePartition().standalone.length > 0}>
                    {renderCardGrid(() => corePartition().standalone, "manage")}
                  </If>
                </View>
              </If>

              {/* 3. Extensions & Skills (MCP + Skills + Sidecars) */}
              <If when={activeTab() === "extensions"}>
                <View testID="plugins-channel-extensions" class="gap-7">
                  {/* MCP Servers Section */}
                  <View testID="plugins-section-mcp" class="gap-2.5">
                    <View class="flex-row items-center justify-between gap-2 pb-2 border-b border-border">
                      <View class="flex-row items-baseline gap-2">
                        <Text class="text-lg font-semibold text-foreground">
                          {t("settings.plugins.tab.mcp")}
                        </Text>
                        <Text class="text-sm text-ink-tertiary tabular-nums">
                          {mcpItems().length}
                        </Text>
                      </View>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        testID="plugins-ext-add-mcp"
                        label={t("settings.plugins.discover.connectMcp")}
                        onPress={() => {
                          editingMcp.set(null);
                          mcpSheetOpen.set(true);
                        }}
                      />
                    </View>
                    <If
                      when={mcpItems().length > 0}
                      else={
                        <View
                          style={G2}
                          class="rounded-[14px] border border-border bg-surface/60 px-4 py-4 flex-row items-center justify-between gap-4"
                        >
                          <View class="flex-row items-center gap-3 flex-1 min-w-0">
                            <View class="w-9 h-9 rounded-[10px] bg-tint-field items-center justify-center shrink-0">
                              <ToneIcon name="blocks" size={16} class="tint-ink-secondary" />
                            </View>
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-base font-medium text-foreground">
                                {t("settings.plugins.emptyMcpTitle")}
                              </Text>
                              <Text class="text-sm text-ink-secondary truncate">
                                {t("settings.plugins.emptyMcpDesc")}
                              </Text>
                            </View>
                          </View>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            label={t("settings.plugins.discover.connectMcp")}
                            onPress={() => {
                              editingMcp.set(null);
                              mcpSheetOpen.set(true);
                            }}
                          />
                        </View>
                      }
                    >
                      {renderCardGrid(mcpItems, "manage")}
                    </If>
                  </View>

                  {/* AI Skills Section */}
                  <View testID="plugins-section-skills" class="gap-2.5">
                    <View class="flex-row items-center justify-between gap-2 pb-2 border-b border-border">
                      <View class="flex-row items-baseline gap-2">
                        <Text class="text-lg font-semibold text-foreground">
                          {t("settings.plugins.tab.skill")}
                        </Text>
                        <Text class="text-sm text-ink-tertiary tabular-nums">
                          {skillItems().length}
                        </Text>
                      </View>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        testID="plugins-ext-add-skill"
                        label={t("settings.plugins.discover.createSkill")}
                        onPress={() => {
                          editingSkill.set(null);
                          skillSheetOpen.set(true);
                        }}
                      />
                    </View>
                    <If
                      when={skillItems().length > 0}
                      else={
                        <View
                          style={G2}
                          class="rounded-[14px] border border-border bg-surface/60 px-4 py-4 flex-row items-center justify-between gap-4"
                        >
                          <View class="flex-row items-center gap-3 flex-1 min-w-0">
                            <View class="w-9 h-9 rounded-[10px] bg-tint-field items-center justify-center shrink-0">
                              <ToneIcon name="sparkles" size={16} class="tint-ink-secondary" />
                            </View>
                            <View class="flex-1 min-w-0 gap-0.5">
                              <Text class="text-base font-medium text-foreground">
                                {t("settings.plugins.emptySkillTitle")}
                              </Text>
                              <Text class="text-sm text-ink-secondary truncate">
                                {t("settings.plugins.emptySkillDesc")}
                              </Text>
                            </View>
                          </View>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            label={t("settings.plugins.discover.createSkill")}
                            onPress={() => {
                              editingSkill.set(null);
                              skillSheetOpen.set(true);
                            }}
                          />
                        </View>
                      }
                    >
                      {renderCardGrid(skillItems, "manage")}
                    </If>
                  </View>

                  {/* Sidecar / Wire Extensions Section */}
                  <If when={sidecarItems().length > 0}>
                    <View testID="plugins-section-dev_tools" class="gap-2">
                      <View class="flex-row items-baseline gap-2 pb-2 border-b border-border">
                        <Text class="text-lg font-semibold text-foreground">
                          {t("settings.plugins.tab.plugin")}
                        </Text>
                        <Text class="text-sm text-ink-tertiary tabular-nums">
                          {sidecarItems().length}
                        </Text>
                      </View>
                      {renderCardGrid(sidecarItems, "discover")}
                    </View>
                  </If>
                </View>
              </If>

              {/* 4. Solution Templates Channel */}
              <If when={activeTab() === "template"}>
                <View testID="plugins-section-templates" class="gap-2">
                  <View class="flex-row items-baseline gap-2 pb-2 border-b border-border mb-1">
                    <Text class="text-lg font-semibold text-foreground">
                      {t("settings.plugins.group.templates")}
                    </Text>
                    <Text class="text-sm text-ink-tertiary tabular-nums">
                      {templateItems().length}
                    </Text>
                  </View>
                  {renderCardGrid(templateItems, "discover")}
                </View>
              </If>

              {/* 5. Appearance Themes Channel (Miniature Window Swatch Gallery) */}
              <If when={activeTab() === "theme"}>
                <View testID="plugins-section-themes" class="gap-3">
                  <View class="flex-row items-baseline gap-2 pb-2 border-b border-border">
                    <Text class="text-lg font-semibold text-foreground">
                      {t("settings.plugins.group.themes")}
                    </Text>
                    <Text class="text-sm text-ink-tertiary tabular-nums">
                      {themeItems().length}
                    </Text>
                  </View>
                  <View class="flex-row gap-3.5 items-stretch">
                    <Each of={themeItems()} key={(item) => item.id}>
                      {(item) => (
                        <ThemePreviewCard
                          item={item()}
                          onSelect={openDetail}
                          onApplyTheme={handleApplyTheme}
                        />
                      )}
                    </Each>
                  </View>
                </View>
              </If>

              {/* 5.5. Language Packs Channel (Equal G0 Declarative Packs) */}
              <If when={activeTab() === "locale"}>
                <View testID="plugins-section-locales" class="gap-2">
                  <View class="flex-row items-baseline gap-2 pb-2 border-b border-border mb-1">
                    <Text class="text-lg font-semibold text-foreground">
                      {t("settings.plugins.tab.locale")}
                    </Text>
                    <Text class="text-sm text-ink-tertiary tabular-nums">
                      {localeItems().length}
                    </Text>
                  </View>
                  {renderCardGrid(localeItems, "manage")}
                </View>
              </If>

              {/* 6. Local CLI Engines Channel */}
              <If when={activeTab() === "harness"}>
                <View testID="plugins-section-local_engines" class="gap-3">
                  <View class="flex-row items-center justify-between gap-2 pb-2 border-b border-border">
                    <View class="flex-row items-baseline gap-2">
                      <Text class="text-lg font-semibold text-foreground">
                        {t("settings.plugins.group.localEngines")}
                      </Text>
                      <Text class="text-sm text-ink-tertiary tabular-nums">
                        {harnessItems().length}
                      </Text>
                    </View>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      testID="plugins-harness-redetect-btn"
                      label={t("settings.plugins.action.redetect")}
                      onPress={() => void handleRefreshHarnesses()}
                    />
                  </View>
                  <If
                    when={harnessItems().length > 0}
                    else={
                      <ToneEmpty
                        title={t("settings.plugins.empty")}
                        description={t("settings.plugins.emptyHarnessDesc")}
                        actionLabel={t("settings.plugins.action.redetect")}
                        onAction={() => void handleRefreshHarnesses()}
                      />
                    }
                  >
                    {renderCardGrid(harnessItems, "discover")}
                  </If>
                </View>
              </If>

              {/* 7. Installed & Enabled Management View */}
              <If when={activeTab() === "installed"}>
                <View testID="plugins-channel-installed" class="gap-7">
                  <If when={installedCorePartition().groups.length > 0 || installedCorePartition().standalone.length > 0}>
                    <View class="gap-3">
                      <View class="flex-row items-baseline justify-between gap-2 pb-2 border-b border-border">
                        <Text class="text-lg font-semibold text-foreground">
                          {t("settings.plugins.tab.core")}
                        </Text>
                        <Text class="text-sm text-ink-tertiary tabular-nums">
                          {t("settings.plugins.enabledSummary", {
                            enabled: enabledCoreCount(),
                            total: totalCoreCount(),
                          })}
                        </Text>
                      </View>
                      <View class="gap-3">
                        <Each of={installedCorePartition().groups} key={(g) => g.parent.id}>
                          {(group) => (
                            <ParentChildPluginGroupCard
                              group={group()}
                              isBusy={isBusy}
                              onSelect={openDetail}
                              onToggle={(item, enabled) => void handleToggle(item, enabled)}
                              onOpenRoute={handleOpenRoute}
                            />
                          )}
                        </Each>
                      </View>
                      <If when={installedCorePartition().standalone.length > 0}>
                        {renderCardGrid(() => installedCorePartition().standalone, "manage")}
                      </If>
                    </View>
                  </If>

                  <If when={installedNonCoreItems().length > 0}>
                    <View class="gap-2">
                      <View class="flex-row items-baseline gap-2 pb-2 border-b border-border mb-1">
                        <Text class="text-lg font-semibold text-foreground">
                          {t("settings.plugins.installedExtensions")}
                        </Text>
                        <Text class="text-sm text-ink-tertiary tabular-nums">
                          {installedNonCoreItems().length}
                        </Text>
                      </View>
                      {renderCardGrid(installedNonCoreItems, "manage")}
                    </View>
                  </If>

                  <If when={installedItems().length === 0}>
                    <ToneEmpty
                      title={t("settings.plugins.empty")}
                      description={t("settings.plugins.emptyFilteredDesc")}
                      actionLabel={t("settings.plugins.tab.discover")}
                      onAction={() => selectTab("discover")}
                    />
                  </If>
                </View>
              </If>
            </If>
          </View>
        }
      >
        <PluginDetailView
          item={selectedPlugin()!}
          allItems={allStoreItems()}
          spaceId={activeSpaceId()}
          busy={isBusy(selectedPlugin()!.id)}
          onBack={closeDetail}
          onSelectPlugin={openDetail}
          onToggle={(item, enabled) => void handleToggle(item, enabled)}
          onOpenRoute={handleOpenRoute}
          onHotReload={() => void handleHotReload()}
          hotReloading={hotReloading()}
          hotReloadStatus={hotReloadStatus()}
          onDeployTemplate={(item) => void handleDeployTemplate(item)}
          onApplyTheme={handleApplyTheme}
          onInstallLocale={handleInstallLocale}
          onUninstallLocale={handleUninstallLocale}
          onApplyLocale={handleApplyLocale}
          onRefreshHarnesses={() => void handleRefreshHarnesses()}
          onEditMcp={(server) => {
            editingMcp.set(server);
            mcpSheetOpen.set(true);
          }}
          onMcpUpdated={upsertMcpServer}
          onMcpDeleted={handleMcpDeleted}
          onEditSkill={(skill) => {
            editingSkill.set(skill);
            skillSheetOpen.set(true);
          }}
          onSkillDeleted={handleSkillDeleted}
        />
      </If>

      {/* Conditionally Mounted Native Drawers */}
      <If when={mcpSheetOpen()}>
        <McpServerSheet
          open={mcpSheetOpen()}
          spaceId={activeSpaceId()}
          editing={editingMcp()}
          onClose={() => {
            mcpSheetOpen.set(false);
            editingMcp.set(null);
          }}
          onSaved={handleMcpSaved}
        />
      </If>

      <If when={skillSheetOpen()}>
        <SkillEditorSheet
          open={skillSheetOpen()}
          spaceId={activeSpaceId()}
          editing={editingSkill()}
          onClose={() => {
            skillSheetOpen.set(false);
            editingSkill.set(null);
          }}
          onSaved={handleSkillSaved}
        />
      </If>

      <PluginPermissionDialog
        item={pendingPermissionItem()}
        onClose={() => pendingPermissionItem.set(null)}
        onConfirm={(target) => void executeToggle(target, true)}
      />
    </View>
  );
}
