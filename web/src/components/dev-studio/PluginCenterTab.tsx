import {
  Blocks,
  CheckCircle2,
  Database,
  FileCode2,
  Layers,
  Lock,
  Package,
  Palette,
  Plug,
  Search,
  ShieldAlert,
  ShieldCheck,
  Upload,
} from "lucide-react";
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { hasBuiltinLogo, ProviderLogo } from "@/components/ProviderLogo";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { apiWorkflowsStudio, type ExtensionScaffoldResponse } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type {
  ExtensionCatalogItem,
  ExtensionsCatalogResponse,
  SpaceSummary,
  ValidateExtensionManifestResponse,
} from "@/types";

import {
  buildInitialSchemaValues,
  collectSchemaStringValues,
  ConfigSchemaForm,
  type SchemaFormValues,
} from "./ConfigSchemaForm";
import {
  formatArtifactTargets,
  humanizeSlot,
  humanizeTier,
  localizedDesc,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  type PluginCenterCategoryFilter,
  resolveCatalogStatusKind,
  resolvePluginLogoKey,
  SAMPLE_CHANNEL_MANIFEST,
  SAMPLE_PACK_MANIFEST,
} from "./plugin-center-utils";

export interface PluginCenterTabProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  refreshTick: number;
  onOpenSkillsMcp: () => void;
  onOpenSqpkg: () => void;
  onWorkspaceChanged?: () => void;
}

type CategoryFilter = PluginCenterCategoryFilter;

function categoryIcon(category: string) {
  switch (category) {
    case "channel":
      return Plug;
    case "connector":
    case "sidecar":
      return Database;
    case "theme":
      return Palette;
    case "skill":
      return ShieldCheck;
    case "mcp":
      return Layers;
    case "pack":
      return Package;
    default:
      return Blocks;
  }
}

function getWsEndpoint(slug: string): string {
  if (typeof window === "undefined") {
    return `ws://127.0.0.1:8080/api/v1/channels/plugins/${slug}/ws`;
  }
  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${wsProto}//${window.location.host}/api/v1/channels/plugins/${slug}/ws`;
}

export function PluginCenterTab({
  selectedSpaceSlug,
  refreshTick,
  onOpenSkillsMcp,
  onOpenSqpkg,
  onWorkspaceChanged,
}: PluginCenterTabProps) {
  const { toneLocale, t } = useI18n();
  const tData = useDataT();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [catalog, setCatalog] = useState<ExtensionsCatalogResponse | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localTick, setLocalTick] = useState(0);
  const queryKey = `${refreshTick}\0${localTick}`;
  const loading = loadedKey !== queryKey;
  const [category, setCategory] = useState<CategoryFilter>("all");
  const [search, setSearch] = useState("");

  // Inspect schema dialog
  const [inspectItem, setInspectItem] = useState<ExtensionCatalogItem | null>(null);

  // Configure channel plugin dialog (driven by real configSchema!)
  const [configTarget, setConfigTarget] = useState<ExtensionCatalogItem | null>(null);
  const [configSlug, setConfigSlug] = useState("");
  const [configName, setConfigName] = useState("");
  const [configValues, setConfigValues] = useState<SchemaFormValues>({});
  const [configWebhookSecret, setConfigWebhookSecret] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  // Pack installation state
  const [installingPackSlug, setInstallingPackSlug] = useState<string | null>(null);

  // Manifest validator & importer dialog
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
    api
      .getExtensionsCatalog({ signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setCatalog(res);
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
        { id: "all", label: tData("ext.center.filterAll"), count: items.length },
        {
          id: "channel",
          label: tData("ext.center.filterChannel"),
          count: items.filter((i) => i.category === "channel").length,
        },
        ...(connectorCount > 0
          ? [
              {
                id: "connector" as const,
                label: tData("ext.center.filterConnector"),
                count: connectorCount,
              },
            ]
          : []),
        {
          id: "pack",
          label: tData("ext.center.filterPack"),
          count: items.filter((i) => i.category === "pack").length,
        },
        ...(themeCount > 0
          ? [
              {
                id: "theme" as const,
                label: tData("ext.center.filterTheme"),
                count: themeCount,
              },
            ]
          : []),
        {
          id: "skill",
          label: tData("ext.center.filterSkill"),
          count: items.filter((i) => i.category === "skill").length,
        },
        {
          id: "mcp",
          label: tData("ext.center.filterMcp"),
          count: items.filter((i) => i.category === "mcp").length,
        },
        {
          id: "module",
          label: tData("ext.center.filterModule"),
          count: items.filter((i) => i.category === "module").length,
        },
      ];
      return chips;
    }, [items, tData]);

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
      toneToast.success(tData("ext.center.channelRegisteredToast", { name }));
      setConfigTarget(null);
      reloadCatalog();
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
      toneToast.success(
        tData("ext.center.packInstalledToast", {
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
      toneToast.success(tData("ext.center.channelRegisteredToast", { name }));
      setValidateOpen(false);
      reloadCatalog();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setRegisteringCustom(false);
    }
  }

  const summary = catalog?.summary;

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {/* Summary Strip + Action Bar */}
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tData("ext.center.subtitle")}
          </p>
          {summary && (
            <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] sm:flex sm:flex-wrap sm:items-center sm:gap-2">
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {tData("ext.center.metricModules")}: {summary.modules_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {tData("ext.center.metricChannels")}: {summary.channels_count ?? 0}
              </ToneBadge>
              {(summary.connectors_count ?? 0) > 0 && (
                <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                  {tData("ext.center.metricConnectors")}: {summary.connectors_count}
                </ToneBadge>
              )}
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {tData("ext.center.metricSkills")}: {summary.skills_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {tData("ext.center.metricMcp")}: {summary.mcp_servers_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {tData("ext.center.metricPacks")}: {summary.packs_count ?? 0}
              </ToneBadge>
              {(summary.themes_count ?? 0) > 0 && (
                <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                  {tData("ext.center.metricThemes")}: {summary.themes_count}
                </ToneBadge>
              )}
            </div>
          )}
        </div>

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
            {toneLocale === "zh" ? "生成插件脚手架" : "Manifest Scaffold"}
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
            {tData("ext.center.importManifestBtn")}
          </ToneButton>
        </div>
      </div>

      {/* Category Filter Pills & Search */}
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="max-w-full overflow-x-auto pb-0.5">
          <ToneSegmentedControl
            size="sm"
            locale={toneLocale}
            aria-label={toneLocale === "zh" ? "按扩展类型筛选" : "Filter by extension category"}
            value={category}
            onChange={setCategory}
            options={filterChips.map((chip) => ({
              value: chip.id,
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>{chip.label}</span>
                  <span className="tone-tabular text-[var(--tone-ink-muted)]">{chip.count}</span>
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
            placeholder={tData("ext.center.searchPlaceholder")}
            aria-label={tData("ext.center.searchPlaceholder")}
            leadingIcon={
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
          />
        </div>
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "加载插件中心失败" : "Failed to load extension catalog"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton size="xs" variant="secondary" onClick={() => setLocalTick((n) => n + 1)}>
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
          title={tData("ext.center.emptyFilter")}
        />
      ) : (
        <ToneAnimatedList
          animateOnMount
          disableLayout
          className="grid min-w-0 gap-3 md:grid-cols-2"
        >
          {filteredItems.map((item, idx) => {
            const Icon = categoryIcon(item.category);
            const logoKey = resolvePluginLogoKey(item, hasBuiltinLogo);
            const title = localizedTitle(item, toneLocale);
            const desc = localizedDesc(item, toneLocale);
            const secretCount = item.secret_fields?.length ?? 0;
            const resolvedStatus = resolveCatalogStatusKind(item);
            const statusTone: ToneBadgeTone = resolvedStatus.tone;
            const statusText =
              resolvedStatus.kind === "connected"
                ? tData("ext.center.statusConnected")
                : resolvedStatus.kind === "configured"
                  ? tData("ext.center.statusConfigured", { count: resolvedStatus.configuredCount })
                  : resolvedStatus.kind === "available"
                    ? tData("ext.center.statusAvailable")
                    : resolvedStatus.kind === "healthy"
                      ? tData("ext.center.statusHealthy")
                      : resolvedStatus.kind === "degraded"
                        ? tData("ext.center.statusDegraded")
                        : resolvedStatus.kind === "pack"
                          ? "SQPKG"
                          : resolvedStatus.kind === "theme"
                            ? tData("ext.center.themeBadge")
                            : resolvedStatus.kind === "enabled"
                              ? t("common.enabled")
                              : t("common.disabled");
            const certLabel =
              item.certification === "gold"
                ? tData("ext.center.certGold")
                : item.certification === "silver"
                  ? tData("ext.center.certSilver")
                  : item.certification === "community"
                    ? tData("ext.center.certCommunity")
                    : null;

            return (
              <ToneAnimatedItem
                key={`${item.category}-${item.slug}-${item.id ?? ""}`}
                staggerIndex={idx}
                className="min-w-0"
              >
                <ToneCard className="tone-card-interactive h-full min-w-0">
                  <ToneCardContent className="flex h-full min-w-0 flex-col justify-between gap-3 p-4">
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          {logoKey ? (
                            <ProviderLogo
                              providerKey={logoKey}
                              name={title}
                              size={18}
                              variant="duotone"
                            />
                          ) : (
                            <Icon
                              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                          <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                            {title}
                          </span>
                        </div>
                        <span className="inline-flex shrink-0 items-center">
                          <ToneBadge tone={statusTone}>{statusText}</ToneBadge>
                        </span>
                      </div>

                      {desc && (
                        <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {desc}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5">
                        <ToneBadge tone="neutral" className="font-mono">
                          {item.slug}
                        </ToneBadge>
                        {item.version && (
                          <ToneBadge tone="neutral" className="tone-tabular font-mono">
                            v{item.version}
                          </ToneBadge>
                        )}
                        {item.tier && (
                          <ToneBadge tone="neutral">
                            {humanizeTier(item.tier, toneLocale === "zh")}
                          </ToneBadge>
                        )}
                        {certLabel && (
                          <ToneBadge tone={item.certification === "gold" ? "success" : "neutral"}>
                            {certLabel}
                          </ToneBadge>
                        )}
                        {(item.slots ?? []).slice(0, 3).map((slot) => (
                          <ToneBadge key={slot} tone="neutral">
                            {humanizeSlot(slot, toneLocale === "zh")}
                          </ToneBadge>
                        ))}
                        {secretCount > 0 && (
                          <ToneBadge tone="neutral" className="inline-flex items-center gap-1">
                            <Lock
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {tData("ext.center.secretCount", { count: secretCount })}
                          </ToneBadge>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
                      {(item.config_schema || item.manifest) && (
                        <ToneButton variant="ghost" size="xs" onClick={() => setInspectItem(item)}>
                          {tData("ext.center.inspectBtn")}
                        </ToneButton>
                      )}

                      {item.category === "channel" && (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => openChannelConfigDialog(item)}
                        >
                          {tData("ext.center.configureChannelBtn")}
                        </ToneButton>
                      )}

                      {item.category === "pack" && (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          loading={installingPackSlug === item.slug}
                          disabled={!selectedSpaceSlug || Boolean(installingPackSlug)}
                          onClick={() => void handleInstallPack(item)}
                        >
                          {installingPackSlug === item.slug
                            ? tData("ext.center.installingPack")
                            : tData("ext.center.installPackBtn")}
                        </ToneButton>
                      )}

                      {(item.category === "skill" || item.category === "mcp") && (
                        <ToneButton variant="secondary" size="xs" onClick={onOpenSkillsMcp}>
                          {tData("ext.center.manageInTabBtn")}
                        </ToneButton>
                      )}
                    </div>
                  </ToneCardContent>
                </ToneCard>
              </ToneAnimatedItem>
            );
          })}
        </ToneAnimatedList>
      )}

      {/* Inspect Extension Manifest & Schema Dialog */}
      <ToneDialog
        open={inspectItem !== null}
        onClose={() => setInspectItem(null)}
        title={
          inspectItem
            ? `${localizedTitle(inspectItem, toneLocale)} · ${tData("ext.center.inspectTitle")}`
            : tData("ext.center.inspectTitle")
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            {inspectItem?.category === "pack" && (
              <ToneButton variant="secondary" size="sm" onClick={onOpenSqpkg}>
                SQPKG
              </ToneButton>
            )}
            <ToneButton variant="secondary" size="sm" onClick={() => setInspectItem(null)}>
              {t("common.close")}
            </ToneButton>
          </>
        }
      >
        {inspectItem && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <ToneBadge tone="neutral" className="font-mono">
                {inspectItem.id || inspectItem.slug}
              </ToneBadge>
              {inspectItem.tier && (
                <ToneBadge tone="neutral" className="font-mono">
                  {inspectItem.tier}
                </ToneBadge>
              )}
              {inspectItem.transport && (
                <ToneBadge tone="neutral" className="font-mono">
                  {inspectItem.transport}
                </ToneBadge>
              )}
              {inspectItem.license && (
                <ToneBadge tone="neutral">
                  {tData("ext.center.licenseLabel")}: {inspectItem.license}
                </ToneBadge>
              )}
              {inspectItem.min_host_version && (
                <ToneBadge tone="neutral" className="tone-tabular">
                  {tData("ext.center.minHostLabel")}: v{inspectItem.min_host_version}
                </ToneBadge>
              )}
            </div>

            {inspectItem.egress_domains && inspectItem.egress_domains.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {tData("ext.center.egressDomainsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspectItem.egress_domains.map((domain) => (
                    <ToneBadge key={domain} tone="neutral" className="font-mono">
                      {domain}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            {formatArtifactTargets(inspectItem).length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {tData("ext.center.artifactsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {formatArtifactTargets(inspectItem).map((target) => (
                    <ToneBadge key={target} tone="neutral" className="font-mono">
                      {target}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            {inspectItem.permissions && inspectItem.permissions.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {tData("ext.center.permissionsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspectItem.permissions.map((perm) => (
                    <ToneBadge key={perm} tone="neutral" className="font-mono">
                      {perm}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
              <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                {tData("ext.center.configPreviewTitle")}
              </div>
              <ConfigSchemaForm
                schema={inspectItem.config_schema}
                values={buildInitialSchemaValues(inspectItem.config_schema)}
                onChange={() => {}}
                readOnly
                collapseOptional={false}
                idPrefix="inspect-schema"
              />
            </div>
          </div>
        )}
      </ToneDialog>

      {/* Configure Channel Plugin Dialog (Powered by real configSchema!) */}
      <ToneDialog
        open={configTarget !== null}
        onClose={() => {
          if (!savingConfig) setConfigTarget(null);
        }}
        closeDisabled={savingConfig}
        title={
          configTarget
            ? `${tData("ext.center.configureChannelBtn")} · ${localizedTitle(configTarget, toneLocale)}`
            : tData("ext.center.configureChannelBtn")
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingConfig}
              onClick={() => setConfigTarget(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingConfig}
              onClick={() => void handleSaveChannelPlugin()}
            >
              {tData("ext.center.registerChannelBtn")}
            </ToneButton>
          </>
        }
      >
        {configTarget && (
          <div className="space-y-4">
            {configError && (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "保存扩展配置失败" : "Unable to save configuration"}
                dismissible
                onDismiss={() => setConfigError(null)}
              >
                {configError}
              </ToneAlert>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <ToneField controlId="pc-ch-name" label={t("settings.channels.dialog.name")} required>
                <ToneInput
                  id="pc-ch-name"
                  size="sm"
                  value={configName}
                  onChange={(e) => setConfigName(e.target.value)}
                />
              </ToneField>
              <ToneField controlId="pc-ch-slug" label={t("settings.channels.dialog.slug")} required>
                <ToneInput
                  id="pc-ch-slug"
                  size="sm"
                  value={configSlug}
                  onChange={(e) => setConfigSlug(e.target.value)}
                  className="font-mono"
                />
              </ToneField>
            </div>

            <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
              <ConfigSchemaForm
                schema={configTarget.config_schema}
                values={configValues}
                onChange={(k, v) => setConfigValues((prev) => ({ ...prev, [k]: v }))}
                idPrefix={`pc-${configTarget.slug}`}
              />
            </div>

            <ToneField
              controlId="pc-wh-secret"
              label={t("settings.channels.dialog.webhookSecret")}
              optionalLabel={t("common.optional")}
            >
              <ToneInput
                id="pc-wh-secret"
                size="sm"
                type="password"
                togglePassword
                autoComplete="off"
                value={configWebhookSecret}
                onChange={(e) => setConfigWebhookSecret(e.target.value)}
                className="font-mono"
              />
            </ToneField>

            <div className="flex min-w-0 max-w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                {getWsEndpoint(configSlug.trim() || configTarget.slug)}
              </code>
              <ToneCopyButton
                value={getWsEndpoint(configSlug.trim() || configTarget.slug)}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
                className="shrink-0"
              />
            </div>
          </div>
        )}
      </ToneDialog>

      {/* Import & Validate fdbase-extension.json Manifest Dialog */}
      <ToneDialog
        open={validateOpen}
        onClose={() => {
          if (!validating && !registeringCustom) setValidateOpen(false);
        }}
        closeDisabled={validating || registeringCustom}
        title={tData("ext.center.validateTitle")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={validating || registeringCustom}
              onClick={() => setValidateOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            {validationRes?.valid && validationRes.slots?.includes("channel") && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={registeringCustom}
                onClick={() => void handleRegisterValidatedChannel()}
              >
                {tData("ext.center.registerChannelBtn")}
              </ToneButton>
            )}
            <ToneButton
              variant="primary"
              size="sm"
              loading={validating}
              disabled={!manifestDraft.trim()}
              onClick={() => void handleValidateManifest()}
            >
              {validating ? tData("ext.center.validating") : tData("ext.center.validateBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tData("ext.center.validateDesc")}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              aria-hidden="true"
              tabIndex={-1}
              className="hidden"
              onChange={handleManifestFileChange}
            />
            <ToneButton variant="secondary" size="xs" onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {tData("ext.center.uploadJsonBtn")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                setManifestDraft(SAMPLE_CHANNEL_MANIFEST);
                setValidationRes(null);
              }}
            >
              {tData("ext.center.sampleChannelBtn")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                setManifestDraft(SAMPLE_PACK_MANIFEST);
                setValidationRes(null);
              }}
            >
              {tData("ext.center.samplePackBtn")}
            </ToneButton>
          </div>

          <ToneTextarea
            rows={9}
            value={manifestDraft}
            onChange={(e) => {
              setManifestDraft(e.target.value);
              if (validationRes) setValidationRes(null);
            }}
            aria-label="fdbase-extension.json"
            className="font-mono! sm:text-[length:var(--tone-text-xs)]"
          />

          {validationRes && (
            <div className="space-y-3">
              <ToneCallout
                tone={validationRes.valid ? "success" : "destructive"}
                title={
                  validationRes.valid
                    ? tData("ext.center.validationPass")
                    : tData("ext.center.validationFail")
                }
                locale={toneLocale}
              >
                {validationRes.valid ? (
                  <div className="space-y-2 text-[length:var(--tone-text-xs)]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <CheckCircle2
                        className="h-3.5 w-3.5 text-[var(--tone-success-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="font-mono font-semibold text-[var(--tone-ink)]">
                        {validationRes.slug}
                      </span>
                      {validationRes.version && (
                        <ToneBadge tone="neutral" className="tone-tabular font-mono">
                          v{validationRes.version}
                        </ToneBadge>
                      )}
                      {validationRes.profile && (
                        <ToneBadge tone="neutral" className="font-mono">
                          {validationRes.profile}
                        </ToneBadge>
                      )}
                    </div>

                    {validationRes.slots && validationRes.slots.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {tData("ext.center.slotsLabel")}:
                        </span>
                        {validationRes.slots.map((slot) => (
                          <ToneBadge key={slot} tone="neutral" className="font-mono">
                            {slot}
                          </ToneBadge>
                        ))}
                      </div>
                    )}

                    {validationRes.secret_fields && validationRes.secret_fields.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {tData("ext.center.secretsLabel")}:
                        </span>
                        {validationRes.secret_fields.map((sf) => (
                          <ToneBadge key={sf} tone="warning" className="font-mono">
                            {sf}
                          </ToneBadge>
                        ))}
                      </div>
                    )}

                    {validationRes.permissions && validationRes.permissions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {tData("ext.center.permissionsLabel")}:
                        </span>
                        {validationRes.permissions.map((perm) => (
                          <ToneBadge key={perm} tone="neutral" className="font-mono">
                            {perm}
                          </ToneBadge>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex items-start gap-2 text-[length:var(--tone-text-xs)]">
                    <ShieldAlert
                      className="mt-0.5 h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <ul className="list-disc space-y-1 pl-4">
                      {(validationRes.errors ?? ["Invalid manifest"]).map((errMsg, idx) => (
                        <li key={idx}>{errMsg}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </ToneCallout>

              {validationRes.valid && validationRes.config_schema && (
                <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                    {tData("ext.center.configPreviewTitle")}
                  </div>
                  <ConfigSchemaForm
                    schema={validationRes.config_schema}
                    values={validatePreviewValues}
                    onChange={(k, v) => setValidatePreviewValues((prev) => ({ ...prev, [k]: v }))}
                    collapseOptional={false}
                    idPrefix="val-preview"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </ToneDialog>

      {/* Extension Manifest Scaffold Generator Dialog */}
      <ToneDialog
        open={scaffoldOpen}
        onClose={() => setScaffoldOpen(false)}
        title={
          toneLocale === "zh"
            ? "生成扩展 Manifest 脚手架 (fdbase.ext/v1)"
            : "Extension Manifest Scaffold Generator"
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={() => setScaffoldOpen(false)}>
              {t("common.close")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={scaffoldLoading}
              onClick={() => void handleGenerateScaffold()}
            >
              {toneLocale === "zh" ? "生成并校验脚手架" : "Generate & Validate"}
            </ToneButton>
          </>
        }
      >
        <div className="min-w-0 max-w-full space-y-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            <ToneField
              controlId="scaffold-tpl"
              label={toneLocale === "zh" ? "扩展形态模板" : "Extension Template"}
            >
              <ToneSelect
                id="scaffold-tpl"
                value={scaffoldTemplate}
                onValueChange={(v) =>
                  setScaffoldTemplate(v as "channel_sidecar" | "declarative_pack" | "mcp_bridge")
                }
                options={[
                  {
                    value: "channel_sidecar",
                    label: toneLocale === "zh" ? "消息通道 Sidecar" : "Channel Sidecar",
                  },
                  {
                    value: "declarative_pack",
                    label: toneLocale === "zh" ? "纯声明式业务套件" : "Declarative Pack",
                  },
                  {
                    value: "mcp_bridge",
                    label: toneLocale === "zh" ? "MCP 工具桥接器" : "MCP Bridge",
                  },
                ]}
              />
            </ToneField>
            <ToneField controlId="scaffold-slug" label="Slug">
              <ToneInput
                id="scaffold-slug"
                value={scaffoldSlug}
                onChange={(e) => setScaffoldSlug(e.target.value)}
                className="font-mono sm:text-xs"
              />
            </ToneField>
            <ToneField
              controlId="scaffold-name"
              label={toneLocale === "zh" ? "显示名称" : "Display Name"}
            >
              <ToneInput
                id="scaffold-name"
                value={scaffoldName}
                onChange={(e) => setScaffoldName(e.target.value)}
                className="sm:text-xs"
              />
            </ToneField>
          </div>
          <ToneField
            controlId="scaffold-desc"
            label={toneLocale === "zh" ? "简要说明（可选）" : "Description (Optional)"}
          >
            <ToneInput
              id="scaffold-desc"
              value={scaffoldDesc}
              onChange={(e) => setScaffoldDesc(e.target.value)}
              className="sm:text-xs"
            />
          </ToneField>

          {scaffoldResult && (
            <div className="min-w-0 max-w-full space-y-3 border-t border-[var(--tone-border-subtle)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ToneBadge tone={scaffoldResult.validation.valid ? "success" : "destructive"}>
                    {scaffoldResult.validation.valid
                      ? toneLocale === "zh"
                        ? "校验通过 (fdbase.ext/v1)"
                        : "Valid fdbase.ext/v1"
                      : "Invalid"}
                  </ToneBadge>
                  <span className="font-mono text-xs text-[var(--tone-ink-muted)]">
                    {scaffoldResult.template}
                  </span>
                </div>
              </div>

              <ToneCodeBlock
                title="manifest.json"
                language="json"
                code={scaffoldResult.manifest_json}
                showLineNumbers={false}
                maxHeight={240}
                locale={toneLocale}
                className="min-w-0 max-w-full"
              />

              {scaffoldResult.checklist?.length > 0 && (
                <div className="min-w-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
                  <p className="mb-1.5 font-semibold text-[var(--tone-ink)]">
                    {toneLocale === "zh" ? "合规上线检查清单" : "Conformance Checklist"}
                  </p>
                  <ul className="list-disc space-y-1 break-words pl-4 text-[var(--tone-ink-secondary)]">
                    {scaffoldResult.checklist.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </ToneDialog>
    </div>
  );
}
