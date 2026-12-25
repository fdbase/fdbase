import { FileCode2, Package, Search } from "lucide-react";
import {
  type ChangeEvent,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { api, extensionsControlApi, isAbortError } from "@/api";
import { refreshShellUIManifest, type BuiltinModuleItem } from "@/api/extensions-control";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiWorkflowsStudio, type ExtensionScaffoldResponse } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import type {
  ExtensionCatalogItem,
  ExtensionsCatalogResponse,
  SpaceSummary,
  ValidateExtensionManifestResponse,
} from "@/types";

import { BuiltinModulesSection } from "./BuiltinModulesSection";
import {
  buildInitialSchemaValues,
  collectSchemaStringValues,
  type SchemaFormValues,
} from "./ConfigSchemaForm";
import { resolveBuiltinModuleLabel } from "./extension-module-labels";
import {
  type CategoryFilter,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  SAMPLE_CHANNEL_MANIFEST,
} from "./plugin-center-helpers";
import { PluginCatalogCard } from "./PluginCatalogCard";
import { PluginCenterDialogs } from "./PluginCenterDialogs";

const LazyPluginPresetsSection = lazy(() =>
  import("./PluginPresetsSection").then((mod) => ({ default: mod.PluginPresetsSection })),
);

export type PluginCenterSection = "presets" | "all";

export interface PluginCenterTabProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  refreshTick: number;
  onOpenSkillsMcp: () => void;
  onOpenSqpkg: () => void;
  onWorkspaceChanged?: () => void;
  initialSection?: PluginCenterSection;
}

export function PluginCenterTab({
  selectedSpaceSlug,
  refreshTick,
  onOpenSkillsMcp,
  onOpenSqpkg,
  onWorkspaceChanged,
  initialSection = "all",
}: PluginCenterTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const shellAuth = useOptionalShellAuth();
  const canManage = shellAuth ? shellAuth.isAdmin : true;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [activeSection, setActiveSection] = useState<PluginCenterSection>(initialSection);
  const [catalog, setCatalog] = useState<ExtensionsCatalogResponse | null>(null);
  const [builtinModules, setBuiltinModules] = useState<BuiltinModuleItem[]>([]);
  const [togglingBuiltinSlug, setTogglingBuiltinSlug] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  const queryKey = `${refreshTick}\0${localTick}`;
  const loading = loadedKey !== queryKey;
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [search, setSearch] = useState("");

  // Inspect schema dialog
  const [inspectItem, setInspectItem] = useState<ExtensionCatalogItem | null>(null);

  // Configure channel plugin dialog
  const [configTarget, setConfigTarget] = useState<ExtensionCatalogItem | null>(null);
  const [configSlug, setConfigSlug] = useState("");
  const [configName, setConfigName] = useState("");
  const [configValues, setConfigValues] = useState<SchemaFormValues>({});
  const [configWebhookSecret, setConfigWebhookSecret] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  // Pack & Registry plugin installation / uninstallation state
  const [installingPackSlug, setInstallingPackSlug] = useState<string | null>(null);
  const [installingPluginSlug, setInstallingPluginSlug] = useState<string | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<ExtensionCatalogItem | null>(null);
  const [uninstallingPluginSlug, setUninstallingPluginSlug] = useState<string | null>(null);

  // Manifest validator & scaffold dialogs
  const [validateOpen, setValidateOpen] = useState(false);
  const [scaffoldOpen, setScaffoldOpen] = useState(false);
  const [scaffoldTemplate, setScaffoldTemplate] = useState<
    "channel_sidecar" | "declarative_pack" | "mcp_bridge"
  >("channel_sidecar");
  const [scaffoldSlug, setScaffoldSlug] = useState("custom-ext");
  const [scaffoldName, setScaffoldName] = useState("Custom Extension");
  const [scaffoldDesc, setScaffoldDesc] = useState("");
  const [scaffoldLoading, setScaffoldLoading] = useState(false);
  const [scaffoldResult, setScaffoldResult] = useState<ExtensionScaffoldResponse | null>(null);
  const [manifestDraft, setManifestDraft] = useState(SAMPLE_CHANNEL_MANIFEST);
  const [validating, setValidating] = useState(false);
  const [validationRes, setValidationRes] = useState<ValidateExtensionManifestResponse | null>(
    null,
  );
  const [validatePreviewValues, setValidatePreviewValues] = useState<SchemaFormValues>({});
  const [registeringCustom, setRegisteringCustom] = useState(false);

  const reloadCatalog = useCallback(() => {
    setLocalTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${refreshTick}\0${localTick}`;

    void Promise.all([
      api.getExtensionsCatalog({ signal: controller.signal }),
      extensionsControlApi.listBuiltinModules({ signal: controller.signal }).catch(() => ({
        items: [] as BuiltinModuleItem[],
        degraded: true,
      })),
    ])
      .then(([catalogRes, builtinRes]) => {
        if (!active) return;
        setCatalog(catalogRes);
        setBuiltinModules(builtinRes.items);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, t).message);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [refreshTick, localTick, t]);

  const sectionOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PluginCenterSection>>>(
    () => [
      { value: "presets", label: t("ext.center.viewPresets") },
      { value: "all", label: t("ext.center.viewAllModules") },
    ],
    [t],
  );

  const items = useMemo(() => catalog?.items ?? [], [catalog]);

  const filteredItems = useMemo(
    () =>
      items.filter(
        (item) => matchesCategoryFilter(item, category) && matchesCatalogSearch(item, search),
      ),
    [category, items, search],
  );

  const filterChips: ReadonlyArray<{ id: CategoryFilter; label: string; count: number }> =
    useMemo(() => {
      const connectorCount = items.filter((i) => matchesCategoryFilter(i, "connector")).length;
      const themeCount = items.filter((i) => i.category === "theme").length;
      const chips: Array<{ id: CategoryFilter; label: string; count: number }> = [
        { id: "all", label: t("ext.center.filterAll"), count: items.length },
        {
          id: "channel",
          label: t("ext.center.filterChannel"),
          count: items.filter((i) => i.category === "channel").length,
        },
        ...(connectorCount > 0
          ? [
              {
                id: "connector" as const,
                label: t("ext.center.filterConnector"),
                count: connectorCount,
              },
            ]
          : []),
        {
          id: "pack",
          label: t("ext.center.filterPack"),
          count: items.filter((i) => i.category === "pack").length,
        },
        ...(themeCount > 0
          ? [
              {
                id: "theme" as const,
                label: t("ext.center.filterTheme"),
                count: themeCount,
              },
            ]
          : []),
        {
          id: "skill",
          label: t("ext.center.filterSkill"),
          count: items.filter((i) => i.category === "skill").length,
        },
        {
          id: "mcp",
          label: t("ext.center.filterMcp"),
          count: items.filter((i) => i.category === "mcp").length,
        },
        {
          id: "module",
          label: t("ext.center.filterModule"),
          count: items.filter((i) => i.category === "module").length,
        },
      ];
      return chips;
    }, [items, t]);

  async function handleToggleBuiltinModule(mod: BuiltinModuleItem, nextEnabled: boolean) {
    if (mod.core_locked || togglingBuiltinSlug || !canManage) return;
    setTogglingBuiltinSlug(mod.slug);
    try {
      await extensionsControlApi.setBuiltinModuleEnabled(mod.slug, nextEnabled);
      setBuiltinModules((prev) =>
        prev.map((m) => (m.slug === mod.slug ? { ...m, enabled: nextEnabled } : m)),
      );
      const label = resolveBuiltinModuleLabel(mod.slug, locale, t, mod);
      toneToast.success(
        t(nextEnabled ? "ext.center.builtinEnabledToast" : "ext.center.builtinDisabledToast", {
          name: label,
        }),
      );
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setTogglingBuiltinSlug(null);
    }
  }

  async function handleInstallRegistryPlugin(item: ExtensionCatalogItem) {
    if (installingPluginSlug || !canManage) return;
    setInstallingPluginSlug(item.slug);
    try {
      await extensionsControlApi.installRegistryPlugin({
        slug: item.slug,
        auto_start: true,
      });
      toneToast.success(
        t("ext.center.pluginInstalledToast", { name: localizedTitle(item, toneLocale) }),
      );
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setInstallingPluginSlug(null);
    }
  }

  async function handleConfirmUninstallPlugin() {
    if (!uninstallTarget || uninstallingPluginSlug) return;
    const target = uninstallTarget;
    setUninstallingPluginSlug(target.slug);
    try {
      await extensionsControlApi.uninstallRegistryPlugin({ slug: target.slug });
      toneToast.success(
        t("ext.center.pluginUninstalledToast", { name: localizedTitle(target, toneLocale) }),
      );
      setUninstallTarget(null);
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setUninstallingPluginSlug(null);
    }
  }

  async function handleGenerateScaffold() {
    setScaffoldLoading(true);
    try {
      const res = await apiWorkflowsStudio.generateExtensionScaffold({
        template: scaffoldTemplate,
        slug: scaffoldSlug.trim() || undefined,
        name: scaffoldName.trim() || undefined,
        description: scaffoldDesc.trim() || undefined,
      });
      setScaffoldResult(res);
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setScaffoldLoading(false);
    }
  }

  function openChannelConfigDialog(item: ExtensionCatalogItem) {
    setConfigTarget(item);
    setConfigSlug(item.slug);
    setConfigName(localizedTitle(item, toneLocale));
    setConfigValues(buildInitialSchemaValues(item.config_schema));
    setConfigWebhookSecret("");
    setConfigError(null);
  }

  async function handleSaveChannelPlugin() {
    if (!configTarget || savingConfig) return;
    const slug = configSlug.trim();
    const name = configName.trim();
    if (!slug || !name) {
      setConfigError(t("settings.channels.dialog.requiredError"));
      return;
    }
    const credentials = collectSchemaStringValues(configTarget.config_schema, configValues);
    const provider =
      typeof configTarget.provider === "string" && configTarget.provider
        ? configTarget.provider
        : configTarget.slug.replace(/^channel-/, "");
    setSavingConfig(true);
    setConfigError(null);
    try {
      await api.createChannel({
        kind: "official_plugin",
        driver: "plugin",
        transport: "reverse_ws",
        slug,
        name,
        manifest_json: {
          plugin_id: configTarget.id || configTarget.slug,
          provider,
          schemaVersion: "fdbase.ext/v1",
          configSchema: configTarget.config_schema,
        },
        ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
        ...(configWebhookSecret.trim() ? { webhook_secret: configWebhookSecret.trim() } : {}),
        risk_level: "official_api",
        risk_ack: false,
        enabled: true,
      });
      await refreshShellUIManifest();
      toneToast.success(t("ext.center.channelRegisteredToast", { name }));
      setConfigTarget(null);
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      setConfigError(formatHumanError(err, t).message);
    } finally {
      setSavingConfig(false);
    }
  }

  async function handleInstallPack(item: ExtensionCatalogItem) {
    const kitSlug =
      (typeof item.install_kit_slug === "string" && item.install_kit_slug) || item.slug;
    if (!selectedSpaceSlug || installingPackSlug) return;
    setInstallingPackSlug(item.slug);
    try {
      await api.installSampleKit(selectedSpaceSlug, kitSlug);
      await refreshShellUIManifest();
      toneToast.success(
        t("ext.center.packInstalledToast", {
          name: localizedTitle(item, toneLocale),
          space: selectedSpaceSlug,
        }),
      );
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setInstallingPackSlug(null);
    }
  }

  async function handleValidateManifest(rawText?: string) {
    const text = (rawText ?? manifestDraft).trim();
    if (!text || validating) return;
    setValidating(true);
    try {
      const res = await api.validateExtensionManifest(text);
      setValidationRes(res);
      if (res.valid) {
        setValidatePreviewValues(buildInitialSchemaValues(res.config_schema));
      }
    } catch (err) {
      setValidationRes({
        valid: false,
        errors: [formatHumanError(err, t, "humanError.validation.generic").message],
      });
    } finally {
      setValidating(false);
    }
  }

  function handleManifestFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === "string" ? reader.result : "";
      setManifestDraft(text);
      setValidationRes(null);
      if (text.trim()) {
        void handleValidateManifest(text);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  }

  async function handleRegisterValidatedChannel() {
    if (!validationRes?.valid || !validationRes.slug || registeringCustom) return;
    const creds = collectSchemaStringValues(validationRes.config_schema, validatePreviewValues);
    const name = validationRes.name || validationRes.slug;
    setRegisteringCustom(true);
    try {
      await api.createChannel({
        kind: "external_plugin",
        driver: "plugin",
        transport: "reverse_ws",
        slug: validationRes.slug,
        name,
        manifest_json: (validationRes.manifest ?? {}) as Record<string, unknown>,
        ...(Object.keys(creds).length > 0 ? { credentials: creds } : {}),
        risk_level: "official_api",
        enabled: true,
      });
      await refreshShellUIManifest();
      toneToast.success(t("ext.center.channelRegisteredToast", { name }));
      setValidateOpen(false);
      reloadCatalog();
      onWorkspaceChanged?.();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRegisteringCustom(false);
    }
  }

  const summary = catalog?.summary;

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {/* Top Dual-View Switch & Developer Manifest Actions */}
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <ToneSegmentedControl<PluginCenterSection>
          size="sm"
          variant="floating"
          locale={toneLocale}
          aria-label={t("ext.center.viewSwitchAria")}
          value={activeSection}
          onChange={setActiveSection}
          options={sectionOptions}
        />

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={() => {
              setScaffoldResult(null);
              setScaffoldOpen(true);
            }}
          >
            <Package className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("devStudio.plugins.scaffoldBtn")}
          </ToneButton>
          <ToneButton
            variant="primary"
            size="sm"
            onClick={() => {
              setValidationRes(null);
              setValidateOpen(true);
            }}
          >
            <FileCode2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("ext.center.importManifestBtn")}
          </ToneButton>
        </div>
      </div>

      {activeSection === "presets" ? (
        <Suspense
          fallback={
            <div className="flex min-h-[160px] items-center justify-center">
              <ToneSpinner size="sm" label={t("ext.center.presetsLoading")} />
            </div>
          }
        >
          <LazyPluginPresetsSection
            refreshTick={refreshTick + localTick}
            canManage={canManage}
            onPresetApplied={() => {
              reloadCatalog();
              onWorkspaceChanged?.();
            }}
          />
        </Suspense>
      ) : (
        <div className="min-w-0 space-y-6">
          {/* Section A: Built-in Core Modules (Hot Runtime Toggle) */}
          <BuiltinModulesSection
            modules={builtinModules}
            canManage={canManage}
            togglingSlug={togglingBuiltinSlug}
            onToggle={(mod, next) => void handleToggleBuiltinModule(mod, next)}
          />

          {/* Section B: Official & Ecosystem Plugins */}
          <section aria-label={t("ext.center.catalogSectionTitle")} className="space-y-4">
            <div className="min-w-0 space-y-1">
              <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("ext.center.catalogSectionTitle")}
              </h2>
              <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("ext.center.subtitle")}
              </p>
              {summary && (
                <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] sm:flex sm:flex-wrap sm:items-center sm:gap-2">
                  <ToneBadge
                    tone="neutral"
                    className="tone-tabular justify-center sm:justify-start"
                  >
                    {t("ext.center.metricModules")}: {summary.modules_count ?? 0}
                  </ToneBadge>
                  <ToneBadge
                    tone="neutral"
                    className="tone-tabular justify-center sm:justify-start"
                  >
                    {t("ext.center.metricChannels")}: {summary.channels_count ?? 0}
                  </ToneBadge>
                  {(summary.connectors_count ?? 0) > 0 && (
                    <ToneBadge
                      tone="neutral"
                      className="tone-tabular justify-center sm:justify-start"
                    >
                      {t("ext.center.metricConnectors")}: {summary.connectors_count}
                    </ToneBadge>
                  )}
                  <ToneBadge
                    tone="neutral"
                    className="tone-tabular justify-center sm:justify-start"
                  >
                    {t("ext.center.metricSkills")}: {summary.skills_count ?? 0}
                  </ToneBadge>
                  <ToneBadge
                    tone="neutral"
                    className="tone-tabular justify-center sm:justify-start"
                  >
                    {t("ext.center.metricMcp")}: {summary.mcp_servers_count ?? 0}
                  </ToneBadge>
                  <ToneBadge
                    tone="neutral"
                    className="tone-tabular justify-center sm:justify-start"
                  >
                    {t("ext.center.metricPacks")}: {summary.packs_count ?? 0}
                  </ToneBadge>
                  {(summary.themes_count ?? 0) > 0 && (
                    <ToneBadge
                      tone="neutral"
                      className="tone-tabular justify-center sm:justify-start"
                    >
                      {t("ext.center.metricThemes")}: {summary.themes_count}
                    </ToneBadge>
                  )}
                </div>
              )}
            </div>

            {/* Category Filter Pills & Search */}
            <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="max-w-full overflow-x-auto pb-0.5">
                <ToneSegmentedControl
                  size="sm"
                  locale={toneLocale}
                  aria-label={t("devStudio.plugins.filterAria")}
                  value={category}
                  onChange={setCategory}
                  options={filterChips.map((chip) => ({
                    value: chip.id,
                    label: (
                      <span className="inline-flex items-center gap-1.5">
                        <span>{chip.label}</span>
                        <span className="tone-tabular text-[var(--tone-ink-muted)]">
                          {chip.count}
                        </span>
                      </span>
                    ),
                  }))}
                  className="w-max"
                />
              </div>

              <div className="relative w-full sm:w-64">
                <ToneInput
                  size="sm"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("ext.center.searchPlaceholder")}
                  aria-label={t("ext.center.searchPlaceholder")}
                  leadingIcon={
                    <Search
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />
              </div>
            </div>

            {error && (
              <ToneAlert
                tone="destructive"
                title={t("devStudio.plugins.loadFailedTitle")}
                dismissible
                onDismiss={() => setError(null)}
                action={
                  <ToneButton
                    size="xs"
                    variant="secondary"
                    onClick={() => setLocalTick((n) => n + 1)}
                  >
                    {t("common.retry")}
                  </ToneButton>
                }
              >
                {error}
              </ToneAlert>
            )}

            {/* Catalog Grid */}
            {loading && !catalog ? (
              <div className="flex min-h-[160px] items-center justify-center">
                <ToneSpinner size="sm" label={t("common.loading")} />
              </div>
            ) : filteredItems.length === 0 ? (
              <ToneEmptyState
                compact
                illustration={<DevstudioBlocksIllustration size="md" animated />}
                title={t("ext.center.emptyFilter")}
              />
            ) : (
              <ToneAnimatedList
                animateOnMount
                disableLayout
                className="grid min-w-0 gap-3 md:grid-cols-2"
              >
                {filteredItems.map((item, idx) => (
                  <ToneAnimatedItem
                    key={`${item.category}-${item.slug}-${item.id ?? ""}`}
                    staggerIndex={idx}
                    className="min-w-0"
                  >
                    <PluginCatalogCard
                      item={item}
                      canManage={canManage}
                      selectedSpaceSlug={selectedSpaceSlug}
                      builtinModule={builtinModules.find((m) => m.slug === item.slug)}
                      togglingBuiltinSlug={togglingBuiltinSlug}
                      installingPackSlug={installingPackSlug}
                      installingPluginSlug={installingPluginSlug}
                      uninstallingPluginSlug={uninstallingPluginSlug}
                      onInspect={setInspectItem}
                      onConfigureChannel={openChannelConfigDialog}
                      onInstallPack={(it) => void handleInstallPack(it)}
                      onInstallRegistryPlugin={(it) => void handleInstallRegistryPlugin(it)}
                      onRequestUninstallPlugin={setUninstallTarget}
                      onToggleBuiltinModule={(mod, next) =>
                        void handleToggleBuiltinModule(mod, next)
                      }
                      onOpenSkillsMcp={onOpenSkillsMcp}
                    />
                  </ToneAnimatedItem>
                ))}
              </ToneAnimatedList>
            )}
          </section>
        </div>
      )}

      {/* Non-Destructive Plugin Uninstall Confirmation Dialog */}
      <ToneConfirmDialog
        open={uninstallTarget !== null}
        onClose={() => {
          if (!uninstallingPluginSlug) setUninstallTarget(null);
        }}
        onConfirm={() => void handleConfirmUninstallPlugin()}
        title={
          uninstallTarget
            ? t("ext.center.uninstallConfirmTitle", {
                name: localizedTitle(uninstallTarget, toneLocale),
              })
            : ""
        }
        message={t("ext.center.uninstallConfirmMessage")}
        confirmLabel={t("ext.center.uninstallConfirmBtn")}
        destructive
        loading={Boolean(uninstallingPluginSlug)}
        locale={toneLocale}
      />

      <PluginCenterDialogs
        inspectItem={inspectItem}
        onCloseInspect={() => setInspectItem(null)}
        onOpenSqpkg={onOpenSqpkg}
        configTarget={configTarget}
        onCloseConfig={() => setConfigTarget(null)}
        configSlug={configSlug}
        onConfigSlugChange={setConfigSlug}
        configName={configName}
        onConfigNameChange={setConfigName}
        configValues={configValues}
        onConfigValueChange={(k, v) => setConfigValues((prev) => ({ ...prev, [k]: v }))}
        configWebhookSecret={configWebhookSecret}
        onConfigWebhookSecretChange={setConfigWebhookSecret}
        savingConfig={savingConfig}
        configError={configError}
        onDismissConfigError={() => setConfigError(null)}
        onSaveChannelPlugin={() => void handleSaveChannelPlugin()}
        validateOpen={validateOpen}
        onCloseValidate={() => setValidateOpen(false)}
        fileInputRef={fileInputRef}
        manifestDraft={manifestDraft}
        onManifestDraftChange={setManifestDraft}
        onManifestFileChange={handleManifestFileChange}
        validating={validating}
        validationRes={validationRes}
        onClearValidation={() => setValidationRes(null)}
        validatePreviewValues={validatePreviewValues}
        onValidatePreviewValueChange={(k, v) =>
          setValidatePreviewValues((prev) => ({ ...prev, [k]: v }))
        }
        registeringCustom={registeringCustom}
        onValidateManifest={() => void handleValidateManifest()}
        onRegisterValidatedChannel={() => void handleRegisterValidatedChannel()}
        scaffoldOpen={scaffoldOpen}
        onCloseScaffold={() => setScaffoldOpen(false)}
        scaffoldTemplate={scaffoldTemplate}
        onScaffoldTemplateChange={setScaffoldTemplate}
        scaffoldSlug={scaffoldSlug}
        onScaffoldSlugChange={setScaffoldSlug}
        scaffoldName={scaffoldName}
        onScaffoldNameChange={setScaffoldName}
        scaffoldDesc={scaffoldDesc}
        onScaffoldDescChange={setScaffoldDesc}
        scaffoldLoading={scaffoldLoading}
        scaffoldResult={scaffoldResult}
        onGenerateScaffold={() => void handleGenerateScaffold()}
      />
    </div>
  );
}
