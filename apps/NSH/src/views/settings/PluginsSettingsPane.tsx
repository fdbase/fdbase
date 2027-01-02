/**
 * PluginsSettingsPane — Unified VS Code-inspired Plugin Marketplace for FDBase NSH.
 *
 * Mounted both as the top-level `PluginsView` (`⌘7`) and inside Settings → Plugins.
 * Enforces ONE consistent mental model across every category tab:
 * - Only installable/uninstallable plugins belong here (`core`, `plugin`, `theme`, `locale`).
 * - Every tab (`Recommended`, `Core Modules`, `Extensions`, `Themes`, `Language Packs`, `Installed`)
 *   and search results render the EXACT same 2-column `PluginStoreCard` grid.
 * - Clicking any plugin (parent, child, extension, theme, language pack) opens the same
 *   `PluginDetailView`; parent plugins recursively list their child plugins using the same
 *   `PluginStoreCard`, and every plugin configures inside its own detail view.
 */
import { computed, effect, type JSX, linkedSignal, signal, Text, View } from "nsh";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../lib/api";
import {
  installedLocaleIds,
  installedLocalePacks,
  reloadLocalePacksFromDisk,
  resolvedLocale,
  t,
} from "../../lib/i18n";
import {
  mergePluginStoreCatalog,
  resolveChildPlugins,
  type StorePluginItem,
} from "../../lib/pluginCatalog";
import {
  isParentContainerPlugin,
  isSamePluginId,
  resolvePluginParentId,
} from "../../lib/pluginHierarchy";
import { createLocalePackActions } from "../../lib/pluginLocaleCatalog";
import {
  activeRouteParams,
  activeSpaceId,
  activeThemePreset,
  applyStoreTheme,
  buildExtensionSlotContributions,
  installedThemePacks,
  installThemePack,
  navigate,
  pushToast,
  setExtensionSlotContributions,
  type StoreThemeSlug,
  syncSpacePluginEnabled,
  uninstallThemePack,
} from "../../lib/store";
import type { PluginItem, UnifiedExtensionEntry } from "../../lib/types";
import { ToneEmpty } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { PluginDetailView } from "./PluginDetailView";
import { PluginPermissionDialog } from "./PluginPermissionDialog";
import { PluginStoreCard } from "./PluginStoreCard";
import { PluginStoreHeader, type PluginStoreTab } from "./PluginStoreHeader";

const RECOMMENDED_THEME_SLUGS: readonly StoreThemeSlug[] = [
  "tone-obsidian-dark",
  "tone-slate-pro",
];
const RECOMMENDED_EXTENSION_CAP = 4;

/**
 * Curates the default "Recommended" tab feed:
 * - All top-level Core suites (`core.chat`, `core.workspace`)
 * - Up to 4 featured third-party `plugin` extensions
 * - Featured official themes (`tone-obsidian-dark`, `tone-slate-pro`) for visual variety
 * Excludes `locale` packs so users explore language packs in their dedicated tab.
 */
export function selectRecommendedPlugins(
  topLevel: readonly StorePluginItem[],
): StorePluginItem[] {
  const cores = topLevel.filter((item) => item.kind === "core");
  const extensions = topLevel
    .filter((item) => item.kind === "plugin")
    .slice(0, RECOMMENDED_EXTENSION_CAP);
  const themes: StorePluginItem[] = [];
  for (const slug of RECOMMENDED_THEME_SLUGS) {
    const match = topLevel.find(
      (item) => item.kind === "theme" && (item.slug === slug || item.id === `fdbase.theme.${slug}`),
    );
    if (match) themes.push(match);
  }
  return [...cores, ...extensions, ...themes];
}

export interface PluginsSettingsPaneProps {
  /** True when mounted edge-to-edge in top-level `PluginsView`; false when embedded inside Settings. */
  fullBleed?: boolean;
}

export function PluginsSettingsPane(props: PluginsSettingsPaneProps): JSX.Element {
  const backendPlugins = signal<PluginItem[]>([]);
  const extensionCatalog = signal<UnifiedExtensionEntry[]>([]);

  const activeTab = linkedSignal<PluginStoreTab>(() => {
    const anchor = activeRouteParams().anchor;
    if (anchor === "theme") return "theme";
    if (anchor === "locale") return "locale";
    return "recommended";
  });
  const searchDraft = signal("");
  const searchQuery = signal("");
  const detailStack = signal<string[]>([]);
  const loading = signal(false);
  const hotReloading = signal(false);
  const hotReloadStatus = signal("");
  const pendingPermissionItem = signal<StorePluginItem | null>(null);
  const morePopoverOpen = signal(false);
  const busyIds = signal<Record<string, boolean>>({});
  const importingLocale = signal(false);

  const isZh = () => resolvedLocale() === "zh-CN";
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
      locale: resolvedLocale(),
      activeThemeSlug: activeThemePreset(),
      installedThemes: installedThemePacks(),
      installedLocales: installedLocaleIds(),
      installedPacks: installedLocalePacks(),
      activeLocale: resolvedLocale(),
    }),
  );

  // Top-level catalog items (parent plugins appear once here; child plugins live inside
  // their parent's detail view and are also directly discoverable via Search).
  const topLevelItems = computed<StorePluginItem[]>(() =>
    allStoreItems().filter((item) => !item.parentId),
  );

  const installedTopLevelItems = computed<StorePluginItem[]>(() =>
    topLevelItems().filter((item) => item.installed),
  );

  const selectedPluginId = computed<string | null>(() => {
    const stack = detailStack();
    return stack.length > 0 ? stack[stack.length - 1] : null;
  });

  const selectedPlugin = computed<StorePluginItem | null>(() => {
    const id = selectedPluginId();
    return id
      ? (allStoreItems().find((item) => item.id === id || item.slug === id) ?? null)
      : null;
  });

  const isSearching = computed(() => searchQuery().trim().length > 0);

  const recommendedItems = computed<StorePluginItem[]>(() =>
    selectRecommendedPlugins(topLevelItems()),
  );

  const visibleItems = computed<StorePluginItem[]>(() => {
    const q = searchQuery().trim().toLowerCase();
    if (q) {
      return allStoreItems().filter((item) => item.searchHaystack.includes(q));
    }
    const tab = activeTab();
    if (tab === "recommended") return recommendedItems();
    if (tab === "installed") return installedTopLevelItems();
    return topLevelItems().filter((item) => item.kind === tab);
  });

  let loadSeq = 0;

  const loadAll = async (targetSpaceId?: string) => {
    const seq = ++loadSeq;
    const spaceId = targetSpaceId ?? activeSpaceId();
    loading.set(true);
    try {
      const [plugRes, catRes] = await Promise.all([
        apiClient.listPlugins(spaceId).catch(() => ({ plugins: [] as PluginItem[] })),
        apiClient
          .getExtensionCatalog(spaceId)
          .catch(() => ({ entries: [] as UnifiedExtensionEntry[] })),
      ]);
      if (seq !== loadSeq) return;
      backendPlugins.set(plugRes.plugins);
      extensionCatalog.set(catRes.entries);
      setExtensionSlotContributions(buildExtensionSlotContributions(catRes.entries));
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
      await reloadLocalePacksFromDisk().catch(() => undefined);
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

  const executeSpacePluginInstall = async (item: StorePluginItem, install: boolean) => {
    if (isBusy(item.id)) return;
    setBusy(item.id, true);

    try {
      const spaceId = activeSpaceId();
      const targetId = item.backendPluginId ?? item.id;
      const prevList = backendPlugins();
      const togglingParent = isParentContainerPlugin(targetId);

      const applyOptimistic = (list: PluginItem[]): PluginItem[] => {
        const exists = list.some(
          (p) => isSamePluginId(p.id, targetId) || (item.moduleId && p.module_id === item.moduleId),
        );
        const nextList = exists
          ? list.map((p) =>
              isSamePluginId(p.id, targetId) || (item.moduleId && p.module_id === item.moduleId)
                ? { ...p, enabled: install, self_enabled: install, effective_enabled: install }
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
                enabled: install,
                self_enabled: install,
                effective_enabled: install,
                parent_id: item.parentId ?? null,
              },
            ];
        if (!togglingParent) return nextList;
        return nextList.map((p) => {
          const pid = resolvePluginParentId(p.id, p.parent_id);
          if (!pid || !isSamePluginId(pid, targetId)) return p;
          const childSelf = typeof p.self_enabled === "boolean" ? p.self_enabled : p.enabled;
          const childEff = install && childSelf;
          return { ...p, self_enabled: childSelf, effective_enabled: childEff, enabled: childEff };
        });
      };

      backendPlugins.update(applyOptimistic);

      try {
        const updated = await apiClient.togglePlugin(targetId, install, spaceId);
        backendPlugins.update((list) => {
          const hit = list.some(
            (p) => isSamePluginId(p.id, updated.id) || isSamePluginId(p.id, targetId),
          );
          const merged = hit
            ? list.map((p) =>
                isSamePluginId(p.id, updated.id) || isSamePluginId(p.id, targetId)
                  ? { ...p, ...updated }
                  : p,
              )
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
        syncSpacePluginEnabled(spaceId, updated.id || targetId, install);
        pushToast({
          title: install
            ? isZh()
              ? `已安装「${item.title}」`
              : `Installed "${item.title}"`
            : isZh()
              ? `已卸载「${item.title}」`
              : `Uninstalled "${item.title}"`,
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

  const localeActions = createLocalePackActions({
    isZh,
    isBusy,
    setBusy,
    isImporting: () => importingLocale(),
    setImporting: (v) => importingLocale.set(v),
    pickFile: () => FileDialog.openFile(),
    notify: (toast) => pushToast(toast),
    onUninstalledCommunityPack: (itemId) => {
      if (selectedPluginId() === itemId) closeDetail();
    },
  });

  const handleInstall = async (item: StorePluginItem) => {
    if (item.kind === "locale") {
      await localeActions.install(item);
      return;
    }
    if (item.kind === "theme") {
      const slug = item.slug as StoreThemeSlug;
      if (installThemePack(slug)) {
        pushToast({
          title: isZh() ? `已安装主题「${item.title}」` : `Installed theme "${item.title}"`,
          severity: "success",
        });
      }
      return;
    }
    if (item.kind === "plugin") {
      pendingPermissionItem.set(item);
      return;
    }
    await executeSpacePluginInstall(item, true);
  };

  const handleUninstall = async (item: StorePluginItem) => {
    if (item.kind === "locale") {
      await localeActions.uninstall(item);
      return;
    }
    if (item.kind === "theme") {
      const slug = item.slug as StoreThemeSlug;
      if (uninstallThemePack(slug)) {
        pushToast({
          title: isZh() ? `已卸载主题「${item.title}」` : `Uninstalled theme "${item.title}"`,
          severity: "success",
        });
      }
      return;
    }
    await executeSpacePluginInstall(item, false);
  };

  const handleApplyTheme = (item: StorePluginItem) => {
    applyStoreTheme(item.slug as StoreThemeSlug);
    pushToast({
      title: t("settings.plugins.toast.themeApplied", { name: item.title }),
      severity: "success",
    });
  };

  const handleOpenRoute = (item: StorePluginItem) => {
    if (!item.openRoute) return;
    navigate(item.openRoute);
  };

  const openDetail = (item: StorePluginItem) => {
    animateAgentLayout(160);
    detailStack.update((stack) => {
      const idx = stack.indexOf(item.id);
      if (idx >= 0) return stack.slice(0, idx + 1);
      return [...stack, item.id];
    });
  };

  const closeDetail = () => {
    animateAgentLayout(160);
    detailStack.update((stack) => (stack.length > 0 ? stack.slice(0, -1) : []));
  };

  const closeAllDetails = () => {
    animateAgentLayout(160);
    detailStack.set([]);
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

  const childStatsFor = (item: StorePluginItem): { total: number; installed: number } => {
    const children = resolveChildPlugins(item, allStoreItems());
    return {
      total: children.length,
      installed: children.filter((c) => c.installed).length,
    };
  };

  return (
    <View
      testID="plugins-store-pane"
      class={props.fullBleed ? "w-full" : "gap-6 pb-8"}
    >
      <If
        when={selectedPlugin() !== null}
        else={
          <View class={props.fullBleed ? "w-full px-10 py-8 items-center" : "w-full"}>
            <View class={props.fullBleed ? "w-full max-w-[1000px] gap-5" : "gap-5"}>
              <PluginStoreHeader
                activeTab={activeTab()}
                installedCount={installedTopLevelItems().length}
                searchDraft={searchDraft()}
                searchQuery={searchQuery()}
                loading={loading()}
                hotReloading={hotReloading()}
                hotReloadStatus={hotReloadStatus()}
                importingLocale={importingLocale()}
                morePopoverOpen={morePopoverOpen()}
                onSelectTab={selectTab}
                onSearchDraftChange={(val) => searchDraft.set(val)}
                onSearchCommit={(val) => searchQuery.set(val)}
                onClearSearch={clearSearch}
                onMorePopoverChange={(open) => morePopoverOpen.set(open)}
                onRefresh={() => void loadAll()}
                onHotReload={() => void handleHotReload()}
                onImportLocale={() => void localeActions.importFromFile()}
              />

              {/* Search Results Heading (only shown while searching) + Single 2-Column Card Grid */}
              <View
                testID={isSearching() ? "plugins-search-results" : `plugins-channel-${activeTab()}`}
                class="gap-3"
              >
                <If when={isSearching()}>
                  <View
                    testID="plugins-search-heading"
                    class="flex-row items-baseline justify-between gap-2"
                  >
                    <View class="flex-row items-baseline gap-2">
                      <Text class="text-base font-medium text-foreground">
                        {isZh() ? "搜索结果" : "Search Results"}
                      </Text>
                      <Text class="text-sm text-ink-tertiary tabular-nums">
                        {visibleItems().length}
                      </Text>
                    </View>
                  </View>
                </If>

                <If
                  when={visibleItems().length > 0}
                  else={
                    <ToneEmpty
                      title={
                        isSearching()
                          ? t("settings.plugins.emptyFiltered")
                          : t("settings.plugins.empty")
                      }
                      description={
                        isSearching()
                          ? t("settings.plugins.emptyFilteredDesc")
                          : isZh()
                            ? "该分类下暂无可安装插件。"
                            : "No plugins available in this category yet."
                      }
                      actionLabel={
                        isSearching()
                          ? t("settings.plugins.clearFilters")
                          : activeTab() !== "recommended"
                            ? t("settings.plugins.tab.recommended")
                            : undefined
                      }
                      onAction={
                        isSearching()
                          ? clearSearch
                          : activeTab() !== "recommended"
                            ? () => selectTab("recommended")
                            : undefined
                      }
                    />
                  }
                >
                  <View
                    testID="plugins-unified-grid"
                    style={G2}
                    class="rounded-[12px] border border-border bg-surface overflow-hidden"
                  >
                    <Each of={visibleItems()} key={(item) => item.id}>
                      {(item, idx) => {
                        const stats = () => childStatsFor(item());
                        return (
                          <PluginStoreCard
                            item={item()}
                            childCount={stats().total}
                            installedChildCount={stats().installed}
                            isLast={idx() === visibleItems().length - 1}
                            busy={isBusy(item().id)}
                            onSelect={openDetail}
                            onInstall={(target) => void handleInstall(target)}
                            onUninstall={(target) => void handleUninstall(target)}
                          />
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
            </View>
          </View>
        }
      >
        <PluginDetailView
          item={selectedPlugin()!}
          allItems={allStoreItems()}
          fullBleed={Boolean(props.fullBleed)}
          busy={isBusy(selectedPlugin()!.id)}
          isBusy={isBusy}
          onBack={closeDetail}
          onBackToRoot={closeAllDetails}
          onSelectPlugin={openDetail}
          onInstall={(item) => void handleInstall(item)}
          onUninstall={(item) => void handleUninstall(item)}
          onOpenRoute={handleOpenRoute}
          onHotReload={() => void handleHotReload()}
          hotReloading={hotReloading()}
          hotReloadStatus={hotReloadStatus()}
          onApplyTheme={handleApplyTheme}
          onApplyLocale={(item) => void localeActions.apply(item)}
        />
      </If>

      <PluginPermissionDialog
        item={pendingPermissionItem()}
        onClose={() => pendingPermissionItem.set(null)}
        onConfirm={(target) => void executeSpacePluginInstall(target, true)}
      />
    </View>
  );
}
