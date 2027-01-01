/**
 * PluginsSettingsPane — ZCode-aligned Plugin Marketplace & Management view for FDBase NSH Desktop.
 *
 * Mounted both as the first-level `PluginsView` (`⌘7`) and inside Settings → Plugins.
 * Combines:
 * - 16 built-in Core modules (live per-space toggle via `/api/v1/plugins` + sidebar sync)
 * - 10 official Registry entries (3 pure-Rust Sidecars, 4 zero-code Templates, 3 Tone Themes)
 * - Live MCP Servers (`/api/v1/mcp/servers`) & Space AI Skills (`/api/v1/skills`)
 * - FitOut Template Deployments (`/api/v1/fitout/installs`) & Starter Bundles
 * - Local CLI Agent Harnesses detected via `nativeBridge.harnessRegistry()`
 */
import { Clipboard, computed, effect, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  mergePluginStoreCatalog,
  PLUGIN_MARKET_GROUP_LABEL_KEY,
  PLUGIN_MARKET_GROUP_ORDER,
  type PluginMarketGroup,
  type StorePluginCategory,
  type StorePluginItem,
} from "../../lib/pluginCatalog";
import {
  type AiStarterBundle,
  buildTemplateFitoutManifest,
  pickPresetText,
} from "../../lib/pluginPresets";
import {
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
import {
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  TonePopover,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { McpServerSheet } from "./McpServerSheet";
import { PluginDetailView } from "./PluginDetailView";
import { PluginStoreCard } from "./PluginStoreCard";
import { SkillEditorSheet } from "./SkillEditorSheet";
import { StarterBundlesStrip } from "./StarterBundlesStrip";

interface CardPairRow {
  key: string;
  left: StorePluginItem;
  right: StorePluginItem | null;
}

interface FilterTabItem {
  value: StorePluginCategory;
  label: string;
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

  const category = signal<StorePluginCategory>("all");
  const manageMode = signal(false);
  const searchDraft = signal("");
  const searchQuery = signal("");
  const selectedPluginId = signal<string | null>(null);
  const loading = signal(false);
  const hotReloading = signal(false);
  const hotReloadStatus = signal("");
  const pendingPermissionItem = signal<StorePluginItem | null>(null);
  const sourcePopoverOpen = signal(false);
  const addPopoverOpen = signal(false);
  const isZh = () => resolvedLocale() === "zh-CN";

  const busyIds = signal<Record<string, boolean>>({});
  const applyingBundleId = signal<string | null>(null);
  const bundlesCollapsed = signal(false);
  const mcpSheetOpen = signal(false);
  const editingMcp = signal<McpServerSummary | null>(null);
  const skillSheetOpen = signal(false);
  const editingSkill = signal<SkillSummary | null>(null);

  const isBusy = (id: string): boolean => Boolean(busyIds()[id]);
  const setBusy = (id: string, busy: boolean): void => {
    busyIds.update((prev) => {
      if (busy) {
        return { ...prev, [id]: true };
      }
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

  const totalCoreCount = computed(
    () => allStoreItems().filter((i) => i.kind === "core").length,
  );
  const enabledCoreCount = computed(
    () => allStoreItems().filter((i) => i.kind === "core" && i.enabled).length,
  );
  const connectedCount = computed(
    () =>
      allStoreItems().filter(
        (i) => i.kind !== "core" && (i.status === "connected" || i.status === "installed"),
      ).length,
  );
  const deployedTemplateCount = computed(
    () => allStoreItems().filter((i) => i.kind === "template" && i.status === "installed").length,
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
      tabs.push({ value: "core", label: t("settings.plugins.tab.core") });
    }
    if (items.some((i) => i.kind === "mcp")) {
      tabs.push({ value: "mcp", label: t("settings.plugins.tab.mcp") });
    }
    if (items.some((i) => i.kind === "skill")) {
      tabs.push({ value: "skill", label: t("settings.plugins.tab.skill") });
    }
    if (items.some((i) => i.kind === "plugin")) {
      tabs.push({ value: "plugin", label: t("settings.plugins.tab.plugin") });
    }
    if (items.some((i) => i.kind === "template")) {
      tabs.push({ value: "template", label: t("settings.plugins.tab.template") });
    }
    if (items.some((i) => i.kind === "theme")) {
      tabs.push({ value: "theme", label: t("settings.plugins.tab.theme") });
    }
    if (items.some((i) => i.kind === "harness")) {
      tabs.push({ value: "harness", label: t("settings.plugins.tab.harness") });
    }
    return tabs;
  });

  const filteredItems = computed<StorePluginItem[]>(() => {
    const cat = category();
    const q = searchQuery().trim().toLowerCase();
    return activeScopeItems().filter((item) => {
      if (cat !== "all" && item.kind !== cat) {
        return false;
      }
      if (q.length > 0 && !item.searchHaystack.includes(q)) return false;
      return true;
    });
  });

  const groupedSections = computed<GroupedPluginSection[]>(() => {
    const items = filteredItems();
    const sections: GroupedPluginSection[] = [];
    for (const group of PLUGIN_MARKET_GROUP_ORDER) {
      const groupItems = items.filter((item) => item.marketGroup === group);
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

  const showStarterBundles = computed(
    () => !manageMode() && category() === "all" && searchQuery().trim().length === 0,
  );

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
    hotReloadStatus.set(isZh() ? "热重载中…" : "Reloading…");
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
        const updated = await apiClient.togglePlugin(targetId, enabled, spaceId);
        backendPlugins.update((list) => {
          const hit = list.some((p) => p.id === updated.id || p.id === targetId);
          if (!hit) return [...list, updated];
          return list.map((p) => (p.id === updated.id || p.id === targetId ? updated : p));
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
    pushToast({
      title: t("settings.plugins.toast.themeApplied", { name: item.title }),
      severity: "success",
    });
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
    // Built-in core switches toggle immediately; enabling external/non-core plugins requires ManifestV2 permission review.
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
              busy={isBusy(row().left.id)}
              onSelect={openDetail}
              onToggle={(item, enabled) => void handleToggle(item, enabled)}
              onOpenRoute={handleOpenRoute}
              onDeployTemplate={(item) => void handleDeployTemplate(item)}
              onApplyTheme={handleApplyTheme}
            />
            <If when={row().right !== null} else={<View class="flex-1 min-w-0" />}>
              <PluginStoreCard
                item={row().right!}
                busy={isBusy(row().right!.id)}
                onSelect={openDetail}
                onToggle={(item, enabled) => void handleToggle(item, enabled)}
                onOpenRoute={handleOpenRoute}
                onDeployTemplate={(item) => void handleDeployTemplate(item)}
                onApplyTheme={handleApplyTheme}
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
          <View class="gap-5">
            {/* Row 1: Title + Right Action Toolbar (ZCode 1:1) */}
            <View class="flex-row items-center justify-between gap-4">
              <Text class="text-2xl font-semibold text-foreground">
                {t("settings.plugins.storeTitle")}
              </Text>

              <View class="flex-row items-center gap-2 shrink-0">
                <If when={hotReloadStatus().length > 0}>
                  <Text
                    testID="plugins-hot-reload-status"
                    class="text-xs font-mono text-ink-tertiary"
                  >
                    {hotReloadStatus()}
                  </Text>
                </If>

                {/* Local Dev Plugin Hot-Reload Button */}
                <ToneButton
                  variant="secondary"
                  size="sm"
                  testID="plugins-hot-reload-btn"
                  disabled={hotReloading()}
                  label={
                    hotReloading()
                      ? isZh()
                        ? "热重载中…"
                        : "Reloading…"
                      : isZh()
                        ? "热重载"
                        : "Hot Reload"
                  }
                  onPress={() => void handleHotReload()}
                />

                {/* Refresh Button (32x32) */}
                <Button
                  testID="plugins-refresh-btn"
                  accessibilityLabel={t("common.refresh")}
                  disabled={loading()}
                  style={MOTION.press}
                  onPress={() => void loadAll()}
                  class="h-8 w-8 items-center justify-center rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
                >
                  <ToneIcon name="refresh-cw" size={15} class="tint-foreground" />
                </Button>

                {/* Registry Source Popover Button (32x32) */}
                <TonePopover
                  open={sourcePopoverOpen()}
                  placement="bottom"
                  align="end"
                  offset={6}
                  popupClass="w-[280px] p-3 gap-2"
                  onOpenChange={({ open }) => sourcePopoverOpen.set(open)}
                  trigger={
                    <Button
                      testID="plugins-source-btn"
                      accessibilityLabel={t("settings.plugins.sourceTitle")}
                      style={MOTION.press}
                      class="h-8 w-8 items-center justify-center rounded-sm bg-tint-field hover:bg-tint-strong active:scale-[0.96]"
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
                      <Text
                        testID="plugins-source-core-count"
                        class="text-xs font-mono text-foreground tabular-nums"
                      >
                        {`${enabledCoreCount()} / ${totalCoreCount()}`}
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
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceMcpCount")}
                      </Text>
                      <Text class="text-xs font-mono text-foreground tabular-nums">
                        {mcpServers().length}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceSkillCount")}
                      </Text>
                      <Text class="text-xs font-mono text-foreground tabular-nums">
                        {skills().length}
                      </Text>
                    </View>
                    <View class="flex-row items-center justify-between">
                      <Text class="text-xs text-ink-secondary">
                        {t("settings.plugins.sourceTemplateCount")}
                      </Text>
                      <Text class="text-xs font-mono text-foreground tabular-nums">
                        {deployedTemplateCount()}
                      </Text>
                    </View>
                  </View>
                </TonePopover>

                {/* Add ▾ Dropdown Button */}
                <TonePopover
                  open={addPopoverOpen()}
                  placement="bottom"
                  align="end"
                  offset={6}
                  popupClass="w-[264px] p-1.5 gap-1"
                  onOpenChange={({ open }) => addPopoverOpen.set(open)}
                  trigger={
                    <Button
                      testID="plugins-add-btn"
                      accessibilityLabel={t("common.add")}
                      style={MOTION.press}
                      class="h-8 px-3 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 active:scale-[0.98]"
                    >
                      <Text class="text-xs font-medium text-foreground">{t("common.add")}</Text>
                      <ToneIcon name="chevron-down" size={13} class="tint-ink-secondary" />
                    </Button>
                  }
                >
                  <Button
                    testID="plugins-add-mcp"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      editingMcp.set(null);
                      mcpSheetOpen.set(true);
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-medium text-foreground truncate">
                      {t("settings.plugins.addMenu.addMcp")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-skill"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      editingSkill.set(null);
                      skillSheetOpen.set(true);
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="sparkles" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-medium text-foreground truncate">
                      {t("settings.plugins.addMenu.addSkill")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-browse-templates"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      manageMode.set(false);
                      category.set("template");
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-medium text-foreground truncate">
                      {t("settings.plugins.addMenu.browseTemplates")}
                    </Text>
                  </Button>

                  <View class="h-[1px] bg-border my-0.5" />

                  <Button
                    testID="plugins-add-go-mcp"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      navigate("settings", { settingsSection: "mcp" });
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.nav.mcp")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-go-skills"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      navigate("settings", { settingsSection: "skills" });
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="sparkles" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.nav.skills")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-go-harness"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      navigate("settings", { settingsSection: "harness" });
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="laptop" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.nav.harness")}
                    </Text>
                  </Button>

                  <View class="h-[1px] bg-border my-0.5" />
                  <Text class="text-xs text-ink-tertiary px-2.5 py-0.5">
                    {t("settings.plugins.addMenu.cliDivider")}
                  </Text>

                  <Button
                    testID="plugins-add-cli-plugin"
                    style={MOTION.hover}
                    onPress={() => void copyCliSnippet("fdbase plugin install <slug>")}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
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
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="table-2" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.plugins.addMenu.installTemplate")}
                    </Text>
                  </Button>
                  <Button
                    testID="plugins-add-go-agent"
                    style={MOTION.hover}
                    onPress={() => {
                      addPopoverOpen.set(false);
                      navigate("agent");
                    }}
                    class="w-full flex-row items-center gap-2 rounded-sm px-2.5 py-2 hover:bg-tint-field"
                  >
                    <ToneIcon name="terminal" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs text-foreground truncate">
                      {t("settings.plugins.addMenu.localEngines")}
                    </Text>
                  </Button>
                </TonePopover>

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
                  placeholder={t("settings.plugins.searchPlaceholderEnhanced")}
                  class="rounded-md border border-border bg-transparent"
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

            {/* Direct Configuration Links to MCP / Skills / Harness Settings */}
            <View
              testID="plugins-quick-settings-links"
              class="flex-row items-center gap-2 flex-wrap"
            >
              <ToneButton
                variant="secondary"
                size="sm"
                testID="plugins-link-mcp"
                label={t("settings.nav.mcp")}
                onPress={() => navigate("settings", { settingsSection: "mcp" })}
              />
              <ToneButton
                variant="secondary"
                size="sm"
                testID="plugins-link-skills"
                label={t("settings.nav.skills")}
                onPress={() => navigate("settings", { settingsSection: "skills" })}
              />
              <ToneButton
                variant="secondary"
                size="sm"
                testID="plugins-link-harness"
                label={t("settings.nav.harness")}
                onPress={() => navigate("settings", { settingsSection: "harness" })}
              />
            </View>

            {/* Starter Bundles Strip (Marketplace Home only) */}
            <If when={showStarterBundles()}>
              <StarterBundlesStrip
                items={allStoreItems()}
                applyingBundleId={applyingBundleId()}
                collapsed={bundlesCollapsed()}
                onToggleCollapse={() => bundlesCollapsed.set(!bundlesCollapsed())}
                onApplyBundle={(bundle) => void handleApplyBundle(bundle)}
              />
            </If>

            {/* Unified Grouped Marketplace List (preserves business groups across tabs, search & manage mode) */}
            <If
              when={groupedSections().length > 0}
              else={
                <ToneEmpty
                  title={t("settings.plugins.emptyFiltered")}
                  description={t("settings.plugins.emptyFilteredDesc")}
                  actionLabel={t("settings.plugins.clearFilters")}
                  onAction={clearFilters}
                />
              }
            >
              <View class="gap-7 pt-1">
                <Each of={groupedSections()} key={(section) => section.group}>
                  {(section) => (
                    <View testID={`plugins-section-${section().group}`} class="gap-1">
                      <View class="flex-row items-baseline gap-2 pb-2.5 border-b border-border mb-2">
                        <Text class="text-sm font-medium text-ink-secondary">
                          {t(section().titleKey)}
                        </Text>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {section().items.length}
                        </Text>
                      </View>
                      {renderCardGrid(() => section().items)}
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* P2-3: External Authenticated Browser & IM Channel External Plugin Guide */}
            <View
              testID="plugins-external-guide"
              class="rounded-[14px] border border-border bg-surface p-4 gap-3"
            >
              <View class="flex-row items-center justify-between gap-3">
                <View class="gap-0.5 flex-1 min-w-0">
                  <Text class="text-sm font-semibold text-foreground">
                    {isZh()
                      ? "外部插件接入指南 · 已登录浏览器与 IM 渠道"
                      : "External Plugin Guide · Authenticated Browser & IM Channels"}
                  </Text>
                  <Text class="text-xs text-ink-secondary">
                    {isZh()
                      ? "核心端保持零侵入架构：已登录浏览器自动化与飞书 / 企微 / Slack 等 IM 渠道均通过隔离 MCP / Sidecar 外部插件接入，并受 ManifestV2 权限审查约束。"
                      : "Zero-intrusion core architecture: authenticated browser automation and Feishu / WeCom / Slack IM channels connect via isolated MCP / Sidecar plugins governed by ManifestV2 permissions."}
                  </Text>
                </View>
                <ToneBadge
                  label={isZh() ? "ManifestV2 沙箱" : "ManifestV2 Sandbox"}
                  tone="neutral"
                />
              </View>

              <View class="flex-row gap-3">
                <View class="flex-1 min-w-0 rounded-[12px] border border-border bg-background p-3 gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="globe" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-semibold text-foreground">
                      {isZh()
                        ? "外部已登录浏览器 (MCP / CDP)"
                        : "Authenticated Local Browser (MCP / CDP)"}
                    </Text>
                  </View>
                  <Text class="text-xs text-ink-secondary">
                    {isZh()
                      ? "复用本地已登录 Chrome / Edge 会话执行受控只读采集或需审批写操作，凭证不出本机。"
                      : "Reuse your local signed-in Chrome / Edge session for scoped read-only capture or HITL-gated writes; credentials stay on-device."}
                  </Text>
                  <View class="flex-row items-center justify-between gap-2 rounded-[8px] bg-tint-field px-2.5 py-1.5">
                    <Text class="flex-1 text-xs font-mono text-foreground truncate">
                      fdbase mcp add browser-cdp -- npx @playwright/mcp
                    </Text>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      testID="plugins-guide-copy-browser"
                      label={isZh() ? "复制" : "Copy"}
                      onPress={() =>
                        void copyCliSnippet("fdbase mcp add browser-cdp -- npx @playwright/mcp")
                      }
                    />
                  </View>
                </View>

                <View class="flex-1 min-w-0 rounded-[12px] border border-border bg-background p-3 gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <ToneIcon name="message-square" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-semibold text-foreground">
                      {isZh()
                        ? "IM 渠道桥接与本地热重载开发"
                        : "IM Channel Bridge & Local Hot-Reload Dev"}
                    </Text>
                  </View>
                  <Text class="text-xs text-ink-secondary">
                    {isZh()
                      ? "通过外部 Sidecar 接入企微 / 飞书 / Slack 审批与消息，并用 watch 模式本地热重载调试。"
                      : "Connect WeCom / Feishu / Slack approvals and messages via an external Sidecar, and iterate locally with watch hot-reload."}
                  </Text>
                  <View class="flex-row items-center justify-between gap-2 rounded-[8px] bg-tint-field px-2.5 py-1.5">
                    <Text class="flex-1 text-xs font-mono text-foreground truncate">
                      fdbase plugin dev --watch ./ext-im-bridge
                    </Text>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      testID="plugins-guide-copy-im"
                      label={isZh() ? "复制" : "Copy"}
                      onPress={() =>
                        void copyCliSnippet("fdbase plugin dev --watch ./ext-im-bridge")
                      }
                    />
                  </View>
                </View>
              </View>
            </View>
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

      {/* Conditionally Mounted Native Drawers (NSH overlay convention) */}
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
      {/* ManifestV2 Permission Confirmation Modal for enabling external/non-core plugins */}
      <ToneDialog
        open={pendingPermissionItem() !== null}
        testID="plugin-permission-dialog"
        title={
          pendingPermissionItem()
            ? isZh()
              ? `ManifestV2 权限确认 · ${pendingPermissionItem()!.title}`
              : `ManifestV2 Permission Review · ${pendingPermissionItem()!.title}`
            : isZh()
              ? "ManifestV2 权限确认"
              : "ManifestV2 Permission Review"
        }
        description={
          isZh()
            ? "启用外部插件前请核对其网络出站策略、文件范围与声明工具；写操作将在审批中心触发 HITL 确认。"
            : "Review outbound network policy, file scopes, and declared tools before enabling this external plugin; write actions require HITL approval."
        }
        onClose={() => pendingPermissionItem.set(null)}
        footer={
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              testID="plugin-permission-cancel-btn"
              label={isZh() ? "取消" : "Cancel"}
              onPress={() => pendingPermissionItem.set(null)}
            />
            <ToneButton
              variant="primary"
              size="sm"
              testID="plugin-permission-confirm-btn"
              label={isZh() ? "确认授权并启用" : "Approve & Enable"}
              onPress={() => {
                const target = pendingPermissionItem();
                pendingPermissionItem.set(null);
                if (target) {
                  void executeToggle(target, true);
                }
              }}
            />
          </View>
        }
      >
        <If when={pendingPermissionItem() !== null}>
          <View class="gap-2.5">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "运行时与安全等级" : "Runtime & Security Tier"}
              </Text>
              <Text class="text-xs font-mono text-foreground">
                {pendingPermissionItem()!.runtimeLabel} · {pendingPermissionItem()!.securityLabel}
              </Text>
            </View>
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "空间与文件权限" : "Space & File Scopes"}
              </Text>
              <Text class="text-xs font-mono text-foreground">
                {pendingPermissionItem()!.scopes && pendingPermissionItem()!.scopes!.length > 0
                  ? pendingPermissionItem()!.scopes!.join(", ")
                  : isZh()
                    ? "仅当前 Space 隔离沙箱"
                    : "Current Space Isolated Sandbox"}
              </Text>
            </View>
            <View class="flex-row items-center justify-between">
              <Text class="text-xs text-ink-tertiary">
                {isZh() ? "UI 声明式插槽" : "Declarative UI Slots"}
              </Text>
              <Text class="text-xs font-mono text-foreground">
                {pendingPermissionItem()!.uiSlots && pendingPermissionItem()!.uiSlots!.length > 0
                  ? pendingPermissionItem()!.uiSlots!.join(", ")
                  : isZh()
                    ? "无 UI 插槽声明"
                    : "No UI slots declared"}
              </Text>
            </View>
          </View>
        </If>
      </ToneDialog>
    </View>
  );
}
