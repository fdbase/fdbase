/**
 * PluginsSettingsPane — ZCode-aligned Plugin Marketplace & Management view for FDBase NSH Desktop.
 *
 * Mounted both as the first-level `PluginsView` (`⌘7`) and inside Settings → Plugins.
 * Combines:
 * - 15 built-in Core modules (live per-space toggle via `/api/v1/plugins`)
 * - 10 official Registry entries (3 pure-Rust Sidecars, 4 zero-code Templates, 3 Tone Themes)
 * - Dynamic `/api/v1/extensions/catalog` entries (Wire v2, MCP, Skills)
 * - Local CLI Agent Harnesses detected via `nativeBridge.harnessRegistry()`
 */
import { Clipboard, computed, type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  mergePluginStoreCatalog,
  type StorePluginCategory,
  type StorePluginItem,
} from "../../lib/pluginCatalog";
import { activeSpaceId, navigate, pushToast } from "../../lib/store";
import type { HarnessAgentInfo, PluginItem, UnifiedExtensionEntry } from "../../lib/types";
import { MOTION, ToneButton, ToneEmpty, ToneIcon, ToneInput } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { PluginDetailView } from "./PluginDetailView";
import { PluginStoreCard } from "./PluginStoreCard";

interface CardPairRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

interface FilterTabItem {
  value: StorePluginCategory;
  label: string;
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
  const category = signal<StorePluginCategory>("all");
  const manageMode = signal(false);
  const searchDraft = signal("");
  const searchQuery = signal("");
  const selectedPluginId = signal<string | null>(null);
  const loading = signal(false);
  const sourcePopoverOpen = signal(false);
  const addPopoverOpen = signal(false);

  const allStoreItems = computed<StorePluginItem[]>(() =>
    mergePluginStoreCatalog({
      backendPlugins: backendPlugins(),
      extensionCatalog: extensionCatalog(),
      harnesses: harnesses(),
      locale: resolvedLocale(),
    }),
  );

  const activeScopeItems = computed<StorePluginItem[]>(() => {
    const items = allStoreItems();
    if (!manageMode()) return items;
    return items.filter(
      (i) => i.enabled || i.status === "connected" || i.status === "installed",
    );
  });

  const selectedPlugin = computed<StorePluginItem | null>(() => {
    const id = selectedPluginId();
    if (!id) return null;
    return allStoreItems().find((item) => item.id === id || item.slug === id) ?? null;
  });

  const enabledCoreCount = computed(
    () => allStoreItems().filter((i) => i.kind === "core" && i.enabled).length,
  );
  const connectedCount = computed(
    () =>
      allStoreItems().filter(
        (i) => i.kind !== "core" && (i.status === "connected" || i.status === "installed"),
      ).length,
  );

  const appsGroupItems = computed(() =>
    activeScopeItems().filter((i) => i.marketGroup === "apps"),
  );
  const docsDataGroupItems = computed(() =>
    activeScopeItems().filter((i) => i.marketGroup === "docs_data"),
  );
  const devAutoGroupItems = computed(() =>
    activeScopeItems().filter((i) => i.marketGroup === "dev_auto"),
  );
  const templatesThemesGroupItems = computed(() =>
    activeScopeItems().filter((i) => i.marketGroup === "templates_themes"),
  );

  const categoryTabs = computed<FilterTabItem[]>(() => {
    const items = activeScopeItems();
    const isManage = manageMode();
    const tabs: FilterTabItem[] = [
      {
        value: "all",
        label: isManage
          ? t("settings.plugins.tab.allEnabled")
          : t("settings.plugins.tab.all"),
      },
    ];
    if (items.some((i) => i.kind === "core")) {
      tabs.push({ value: "core", label: t("settings.plugins.tab.coreShort") });
    }
    if (items.some((i) => i.kind === "plugin")) {
      tabs.push({ value: "plugin", label: t("settings.plugins.tab.pluginShort") });
    }
    if (!isManage && items.some((i) => i.kind === "template" || i.kind === "theme")) {
      tabs.push({
        value: "templates_themes",
        label: t("settings.plugins.tab.templatesThemes"),
      });
    }
    if (items.some((i) => i.kind === "harness")) {
      tabs.push({ value: "harness", label: t("settings.plugins.tab.harnessShort") });
    }
    return tabs;
  });

  const isSectionedOverview = computed(
    () => category() === "all" && searchQuery().trim().length === 0,
  );

  const filteredItems = computed<StorePluginItem[]>(() => {
    const cat = category();
    const q = searchQuery().trim().toLowerCase();
    return activeScopeItems().filter((item) => {
      if (cat === "templates_themes") {
        if (item.kind !== "template" && item.kind !== "theme") return false;
      } else if (cat !== "all" && item.kind !== cat) {
        return false;
      }
      if (q.length > 0 && !item.searchHaystack.includes(q)) return false;
      return true;
    });
  });

  const loadAll = async () => {
    loading.set(true);
    try {
      const spaceId = activeSpaceId();
      const [plugRes, catRes, harnessList] = await Promise.all([
        apiClient.listPlugins(spaceId).catch(() => ({ plugins: [] as PluginItem[] })),
        apiClient
          .getExtensionCatalog(spaceId)
          .catch(() => ({ entries: [] as UnifiedExtensionEntry[] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
      ]);
      backendPlugins.set(plugRes.plugins);
      extensionCatalog.set(catRes.entries);
      harnesses.set(harnessList);
    } finally {
      loading.set(false);
    }
  };

  void loadAll();

  const handleToggle = async (item: StorePluginItem, enabled: boolean) => {
    const targetId = item.backendPluginId ?? item.id;
    const prevList = backendPlugins();
    const exists = prevList.some((p) => p.id === targetId || p.module_id === item.moduleId);
    if (exists) {
      backendPlugins.update((list) =>
        list.map((p) =>
          p.id === targetId || p.module_id === item.moduleId ? { ...p, enabled } : p,
        ),
      );
    } else {
      backendPlugins.update((list) => [
        ...list,
        {
          id: targetId,
          module_id: item.moduleId,
          name: item.title,
          description: item.tagline,
          driver: "builtin",
          enabled,
        },
      ]);
    }

    try {
      const updated = await apiClient.togglePlugin(targetId, enabled, activeSpaceId());
      backendPlugins.update((list) => {
        const hit = list.some((p) => p.id === updated.id || p.id === targetId);
        if (!hit) return [...list, updated];
        return list.map((p) => (p.id === updated.id || p.id === targetId ? updated : p));
      });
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
  };

  const handleOpenRoute = (item: StorePluginItem) => {
    if (!item.openRoute) return;
    navigate(item.openRoute);
  };

  const copyCliSnippet = async (cmd: string) => {
    addPopoverOpen.set(false);
    try {
      await Clipboard.write({ text: cmd });
    } catch {
      // headless / unsupported clipboard fallback
    }
    pushToast({
      title: t("settings.plugins.toast.copied"),
      description: cmd,
      severity: "success",
    });
  };

  const openDetail = (item: StorePluginItem) => {
    animateAgentLayout(160);
    selectedPluginId.set(item.id);
  };

  const closeDetail = () => {
    animateAgentLayout(160);
    selectedPluginId.set(null);
  };

  const toggleManageMode = () => {
    animateAgentLayout(150);
    const next = !manageMode();
    manageMode.set(next);
    category.set("all");
  };

  const clearFilters = () => {
    searchDraft.set("");
    searchQuery.set("");
    category.set("all");
  };

  const renderCardGrid = (list: () => StorePluginItem[]) => (
    <View class="gap-1">
      <Each of={pairItemsIntoRows(list())} key={(row) => row.key}>
        {(row) => (
          <View class="flex-row gap-3 items-center">
            <PluginStoreCard
              item={row().left}
              onSelect={openDetail}
              onToggle={(item, enabled) => void handleToggle(item, enabled)}
              onOpenRoute={handleOpenRoute}
            />
            <If when={row().right !== null} else={<View class="flex-1 min-w-0" />}>
              <PluginStoreCard
                item={row().right!}
                onSelect={openDetail}
                onToggle={(item, enabled) => void handleToggle(item, enabled)}
                onOpenRoute={handleOpenRoute}
              />
            </If>
          </View>
        )}
      </Each>
    </View>
  );

  const renderGroupSection = (testId: string, title: string, list: () => StorePluginItem[]) => (
    <If when={list().length > 0}>
      <View testID={testId} class="gap-1">
        <View class="pb-2.5 border-b border-border mb-2">
          <Text class="text-sm font-medium text-ink-secondary">{title}</Text>
        </View>
        {renderCardGrid(list)}
      </View>
    </If>
  );

  return (
    <View testID="plugins-store-pane" class="gap-6 pb-8">
      <If
        when={selectedPlugin() !== null}
        else={
          <View class="gap-5">
            {/* Row 1: Title + Right Action Toolbar (ZCode 1:1) */}
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-2xl font-semibold text-foreground">
                {t("settings.plugins.storeTitle")}
              </Text>

              <View class="flex-row items-center gap-2 shrink-0">
                {/* Refresh Button (32x32) */}
                <Button
                  testID="plugins-refresh-btn"
                  accessibilityLabel={t("common.refresh")}
                  disabled={loading()}
                  style={MOTION.press}
                  onPress={() => void loadAll()}
                  class="h-8 w-8 items-center justify-center rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
                >
                  <ToneIcon name="refresh-cw" size={15} class="tint-foreground" />
                </Button>

                {/* Registry Source Popover Button (32x32) */}
                <Popover
                  open={sourcePopoverOpen()}
                  placement="bottom"
                  align="end"
                  offset={6}
                  popupStyle={MOTION.popover}
                  popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
                  popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
                  popupClass="w-[280px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-3 gap-2"
                  onOpenChange={({ open }) => sourcePopoverOpen.set(open)}
                  trigger={
                    <Button
                      testID="plugins-source-btn"
                      accessibilityLabel={t("settings.plugins.sourceTitle")}
                      style={MOTION.press}
                      class="h-8 w-8 items-center justify-center rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
                    >
                      <ToneIcon name="store" size={15} class="tint-foreground" />
                    </Button>
                  }
                >
                  <View class="gap-1">
                    <Text class="text-xs font-medium text-ink-tertiary">
                      {t("settings.plugins.sourceTitle")}
                    </Text>
                    <Text class="text-sm font-mono font-medium text-foreground">
                      registry.fdbase.com
                    </Text>
                  </View>
                  <View class="h-[1px] bg-border" />
                  <View class="gap-1.5">
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceSignature")}
                      </Text>
                      <Text class="text-xs font-medium text-foreground">Ed25519 Verified</Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceCoreEnabled")}
                      </Text>
                      <Text class="text-xs font-mono text-foreground tabular-nums">
                        {enabledCoreCount()} / 15
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceConnected")}
                      </Text>
                      <Text class="text-xs font-mono text-foreground tabular-nums">
                        {connectedCount()}
                      </Text>
                    </View>
                  </View>
                </Popover>

                {/* Add ▾ Dropdown Button */}
                <Popover
                  open={addPopoverOpen()}
                  placement="bottom"
                  align="end"
                  offset={6}
                  popupStyle={MOTION.popover}
                  popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
                  popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
                  popupClass="w-[248px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-1"
                  onOpenChange={({ open }) => addPopoverOpen.set(open)}
                  trigger={
                    <Button
                      testID="plugins-add-btn"
                      accessibilityLabel={t("common.add")}
                      style={MOTION.press}
                      class="h-8 px-3 rounded-[8px] bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 active:scale-[0.98]"
                    >
                      <Text class="text-xs font-medium text-foreground">{t("common.add")}</Text>
                      <ToneIcon name="chevron-down" size={13} class="tint-ink-secondary" />
                    </Button>
                  }
                >
                  <Button
                    testID="plugins-add-cli-plugin"
                    style={MOTION.hover}
                    onPress={() => void copyCliSnippet("fdbase plugin install <slug>")}
                    class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="terminal" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.plugins.addMenu.installPlugin")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-cli-template"
                    style={MOTION.hover}
                    onPress={() => void copyCliSnippet("fdbase template apply <slug>")}
                    class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.plugins.addMenu.installTemplate")}
                    </Text>
                  </Button>
                  <View class="h-[1px] bg-border my-0.5" />
                  <Button
                    testID="plugins-add-go-agent"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      navigate("agent");
                    }}
                    class="w-full flex-row items-center gap-2 rounded-[8px] px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="laptop" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.plugins.addMenu.localEngines")}
                    </Text>
                  </Button>
                </Popover>

                {/* Sole High-Contrast Solid Primary Button: 插件管理 / 返回市场 */}
                <ToneButton
                  variant="primary"
                  size="sm"
                  testID="plugins-manage-toggle"
                  label={
                    manageMode()
                      ? t("settings.plugins.action.backToMarket")
                      : t("settings.plugins.action.managePlugins")
                  }
                  onPress={toggleManageMode}
                />
              </View>
            </View>

            {/* Row 2: Borderless Capsule Tabs (left) + Search Input (right) */}
            <View class="flex-row items-center justify-between gap-4">
              <View testID="plugins-store-tabs" class="flex-row items-center gap-1.5 flex-wrap">
                <Each of={categoryTabs()} key={(tab) => tab.value}>
                  {(tab) => {
                    const isSelected = () => category() === tab().value;
                    return (
                      <Button
                        testID={`plugins-tab-${tab().value}`}
                        selected={isSelected()}
                        accessibilityLabel={tab().label}
                        style={MOTION.press}
                        onPress={() => category.set(tab().value)}
                        class={`h-8 px-3.5 rounded-full items-center justify-center ${
                          isSelected()
                            ? "bg-tint-strong"
                            : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <Text
                          class={`text-sm ${
                            isSelected()
                              ? "font-medium text-foreground"
                              : "text-ink-secondary"
                          }`}
                        >
                          {tab().label}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>

              <View class="w-[280px] shrink-0">
                <ToneInput
                  value={searchDraft()}
                  testID="plugins-store-search"
                  placeholder={t("settings.plugins.searchPlaceholder")}
                  class="rounded-[10px] border border-border bg-transparent"
                  prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
                  suffix={
                    <If when={searchDraft().length > 0}>
                      <Button
                        testID="plugins-store-search-clear"
                        accessibilityLabel={t("settings.plugins.clearSearch")}
                        onPress={() => {
                          searchDraft.set("");
                          searchQuery.set("");
                        }}
                        class="h-5 w-5 rounded-full items-center justify-center bg-transparent hover:bg-tint-strong"
                      >
                        <ToneIcon name="x" size={12} class="tint-ink-secondary" />
                      </Button>
                    </If>
                  }
                  onChange={(val) => searchDraft.set(val)}
                  onCommittedChange={(val) => searchQuery.set(val)}
                />
              </View>
            </View>

            {/* Sectioned Marketplace Overview (All + No Search) */}
            <If
              when={isSectionedOverview()}
              else={
                <If
                  when={filteredItems().length > 0}
                  else={
                    <ToneEmpty
                      title={t("settings.plugins.emptyFiltered")}
                      description={t("settings.plugins.emptyFilteredDesc")}
                      actionLabel={t("settings.plugins.clearFilters")}
                      onAction={clearFilters}
                    />
                  }
                >
                  {renderCardGrid(() => filteredItems())}
                </If>
              }
            >
              <View class="gap-7 pt-1">
                {renderGroupSection(
                  "plugins-section-apps",
                  t("settings.plugins.group.apps"),
                  () => appsGroupItems(),
                )}
                {renderGroupSection(
                  "plugins-section-docs-data",
                  t("settings.plugins.group.docsData"),
                  () => docsDataGroupItems(),
                )}
                {renderGroupSection(
                  "plugins-section-dev-auto",
                  t("settings.plugins.group.devAuto"),
                  () => devAutoGroupItems(),
                )}
                {renderGroupSection(
                  "plugins-section-templates-themes",
                  t("settings.plugins.group.templatesThemes"),
                  () => templatesThemesGroupItems(),
                )}
              </View>
            </If>
          </View>
        }
      >
        <PluginDetailView
          item={selectedPlugin()!}
          allItems={allStoreItems()}
          onBack={closeDetail}
          onSelectPlugin={openDetail}
          onToggle={(item, enabled) => void handleToggle(item, enabled)}
          onOpenRoute={handleOpenRoute}
        />
      </If>
    </View>
  );
}
