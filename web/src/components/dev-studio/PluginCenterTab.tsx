import { FileCode2, Lock, Package, Search } from "lucide-react";
import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ProviderLogo } from "@/components/ProviderLogo";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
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
  type SchemaFormValues,
} from "./ConfigSchemaForm";
import {
  type CategoryFilter,
  categoryIcon,
  humanizeSlot,
  humanizeTier,
  localizedDesc,
  localizedTitle,
  matchesCatalogSearch,
  matchesCategoryFilter,
  resolveCatalogStatusKind,
  resolvePluginLogoKey,
  SAMPLE_CHANNEL_MANIFEST,
} from "./plugin-center-helpers";
import { PluginCenterDialogs } from "./PluginCenterDialogs";

export interface PluginCenterTabProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  refreshTick: number;
  onOpenSkillsMcp: () => void;
  onOpenSqpkg: () => void;
  onWorkspaceChanged?: () => void;
}

export function PluginCenterTab({
  selectedSpaceSlug,
  refreshTick,
  onOpenSkillsMcp,
  onOpenSqpkg,
  onWorkspaceChanged,
}: PluginCenterTabProps) {
  const { toneLocale, t } = useI18n();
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

  // Configure channel plugin dialog
  const [configTarget, setConfigTarget] = useState<ExtensionCatalogItem | null>(null);
  const [configSlug, setConfigSlug] = useState("");
  const [configName, setConfigName] = useState("");
  const [configValues, setConfigValues] = useState<SchemaFormValues>({});
  const [configWebhookSecret, setConfigWebhookSecret] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  // Pack installation state
  const [installingPackSlug, setInstallingPackSlug] = useState<string | null>(null);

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
      toneToast.success(t("ext.center.channelRegisteredToast", { name }));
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
      toneToast.success(t("ext.center.channelRegisteredToast", { name }));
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
            {t("ext.center.subtitle")}
          </p>
          {summary && (
            <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] sm:flex sm:flex-wrap sm:items-center sm:gap-2">
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {t("ext.center.metricModules")}: {summary.modules_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {t("ext.center.metricChannels")}: {summary.channels_count ?? 0}
              </ToneBadge>
              {(summary.connectors_count ?? 0) > 0 && (
                <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                  {t("ext.center.metricConnectors")}: {summary.connectors_count}
                </ToneBadge>
              )}
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {t("ext.center.metricSkills")}: {summary.skills_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {t("ext.center.metricMcp")}: {summary.mcp_servers_count ?? 0}
              </ToneBadge>
              <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                {t("ext.center.metricPacks")}: {summary.packs_count ?? 0}
              </ToneBadge>
              {(summary.themes_count ?? 0) > 0 && (
                <ToneBadge tone="neutral" className="tone-tabular justify-center sm:justify-start">
                  {t("ext.center.metricThemes")}: {summary.themes_count}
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
            placeholder={t("ext.center.searchPlaceholder")}
            aria-label={t("ext.center.searchPlaceholder")}
            leadingIcon={
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
          title={t("ext.center.emptyFilter")}
        />
      ) : (
        <ToneAnimatedList
          animateOnMount
          disableLayout
          className="grid min-w-0 gap-3 md:grid-cols-2"
        >
          {filteredItems.map((item, idx) => {
            const Icon = categoryIcon(item.category);
            const logoKey = resolvePluginLogoKey(item);
            const title = localizedTitle(item, toneLocale);
            const desc = localizedDesc(item, toneLocale);
            const secretCount = item.secret_fields?.length ?? 0;
            const resolvedStatus = resolveCatalogStatusKind(item);
            const statusTone: ToneBadgeTone = resolvedStatus.tone;
            const statusText =
              resolvedStatus.kind === "connected"
                ? t("ext.center.statusConnected")
                : resolvedStatus.kind === "configured"
                  ? t("ext.center.statusConfigured", { count: resolvedStatus.configuredCount })
                  : resolvedStatus.kind === "available"
                    ? t("ext.center.statusAvailable")
                    : resolvedStatus.kind === "healthy"
                      ? t("ext.center.statusHealthy")
                      : resolvedStatus.kind === "degraded"
                        ? t("ext.center.statusDegraded")
                        : resolvedStatus.kind === "pack"
                          ? "SQPKG"
                          : resolvedStatus.kind === "theme"
                            ? t("ext.center.themeBadge")
                            : resolvedStatus.kind === "enabled"
                              ? t("common.enabled")
                              : t("common.disabled");
            const certLabel =
              item.certification === "gold"
                ? t("ext.center.certGold")
                : item.certification === "silver"
                  ? t("ext.center.certSilver")
                  : item.certification === "community"
                    ? t("ext.center.certCommunity")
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
                          <ToneBadge tone="neutral">{humanizeTier(item.tier, t)}</ToneBadge>
                        )}
                        {certLabel && (
                          <ToneBadge tone={item.certification === "gold" ? "success" : "neutral"}>
                            {certLabel}
                          </ToneBadge>
                        )}
                        {(item.slots ?? []).slice(0, 3).map((slot) => (
                          <ToneBadge key={slot} tone="neutral">
                            {humanizeSlot(slot, t)}
                          </ToneBadge>
                        ))}
                        {secretCount > 0 && (
                          <ToneBadge tone="neutral" className="inline-flex items-center gap-1">
                            <Lock
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("ext.center.secretCount", { count: secretCount })}
                          </ToneBadge>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
                      {(item.config_schema || item.manifest) && (
                        <ToneButton variant="ghost" size="xs" onClick={() => setInspectItem(item)}>
                          {t("ext.center.inspectBtn")}
                        </ToneButton>
                      )}

                      {item.category === "channel" && (
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => openChannelConfigDialog(item)}
                        >
                          {t("ext.center.configureChannelBtn")}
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
                            ? t("ext.center.installingPack")
                            : t("ext.center.installPackBtn")}
                        </ToneButton>
                      )}

                      {(item.category === "skill" || item.category === "mcp") && (
                        <ToneButton variant="secondary" size="xs" onClick={onOpenSkillsMcp}>
                          {t("ext.center.manageInTabBtn")}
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
