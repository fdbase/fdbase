import { CheckCircle2, Layers, ShieldCheck, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  extensionsControlApi,
  localizePresetText,
  type ExtensionPreset,
  type PresetApplyPlan,
} from "@/api/extensions-control";
import { isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { useOptionalShellAuth } from "@/shell/shell-hooks";
import type { OrgMode } from "@/types";

import { resolveBuiltinModuleLabel } from "./extension-module-labels";

type PresetModeFilter = "all" | OrgMode;

export interface PluginPresetsSectionProps {
  refreshTick: number;
  canManage: boolean;
  onPresetApplied?: () => void;
}

export function PluginPresetsSection({
  refreshTick,
  canManage,
  onPresetApplied,
}: PluginPresetsSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const shellAuth = useOptionalShellAuth();
  const currentOrgMode: OrgMode = shellAuth?.isPersonalMode ? "opc" : "enterprise";

  const [presets, setPresets] = useState<ExtensionPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | undefined>(undefined);
  const [degraded, setDegraded] = useState(false);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useState<PresetModeFilter>("all");
  const [reloadNonce, setReloadNonce] = useState(0);
  const queryKey = `${refreshTick}\0${reloadNonce}`;
  const loading = loadedKey !== queryKey;

  const [previewTarget, setPreviewTarget] = useState<ExtensionPreset | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewPlan, setPreviewPlan] = useState<PresetApplyPlan | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${refreshTick}\0${reloadNonce}`;
    extensionsControlApi
      .listExtensionPresets("all", { signal: controller.signal })
      .then((res) => {
        if (!active) return;
        setPresets(res.items);
        setActivePresetId(res.active_preset_id);
        setDegraded(Boolean(res.degraded));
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
  }, [refreshTick, reloadNonce, t]);

  const filterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PresetModeFilter>>>(
    () => [
      { value: "all", label: t("ext.center.presetsFilterAll") },
      { value: "opc", label: t("ext.center.presetsFilterPersonal") },
      { value: "enterprise", label: t("ext.center.presetsFilterEnterprise") },
    ],
    [t],
  );

  const visiblePresets = useMemo(() => {
    const filtered =
      modeFilter === "all" ? [...presets] : presets.filter((p) => p.mode === modeFilter);
    filtered.sort((a, b) => {
      const aMatch = a.mode === currentOrgMode ? 0 : 1;
      const bMatch = b.mode === currentOrgMode ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      const aRec = a.recommended ? 0 : 1;
      const bRec = b.recommended ? 0 : 1;
      return aRec - bRec;
    });
    return filtered;
  }, [currentOrgMode, modeFilter, presets]);

  async function handleOpenPreview(preset: ExtensionPreset) {
    setPreviewTarget(preset);
    setPreviewPlan(null);
    setPreviewError(null);
    setPreviewLoading(true);
    try {
      const plan = await extensionsControlApi.applyExtensionPreset(
        { preset_id: preset.id, dry_run: true },
        { fallbackPreset: preset },
      );
      setPreviewPlan(plan);
    } catch (err) {
      setPreviewError(formatHumanError(err, t).message);
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleConfirmApply() {
    if (!previewTarget || applying) return;
    setApplying(true);
    setPreviewError(null);
    try {
      await extensionsControlApi.applyExtensionPreset({
        preset_id: previewTarget.id,
        dry_run: false,
      });
      const displayName = localizePresetText(previewTarget.name, locale, previewTarget.id);
      toneToast.success(t("ext.center.presetsAppliedToast", { name: displayName }));
      setActivePresetId(previewTarget.id);
      setPreviewTarget(null);
      setPreviewPlan(null);
      setReloadNonce((n) => n + 1);
      onPresetApplied?.();
    } catch (err) {
      setPreviewError(formatHumanError(err, t).message);
    } finally {
      setApplying(false);
    }
  }

  const hasPlanChanges = Boolean(
    previewPlan &&
    (previewPlan.enable_builtin.length > 0 ||
      previewPlan.disable_builtin.length > 0 ||
      previewPlan.install_plugins.length > 0 ||
      previewPlan.install_templates.length > 0 ||
      previewPlan.apply_theme),
  );

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            {t("ext.center.presetsTitle")}
          </h2>
          <p className="tn-prose-cjk text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {t("ext.center.presetsDesc")}
          </p>
        </div>

        <ToneSegmentedControl<PresetModeFilter>
          size="sm"
          variant="floating"
          locale={toneLocale}
          aria-label={t("ext.center.presetsTitle")}
          value={modeFilter}
          onChange={setModeFilter}
          options={filterOptions}
        />
      </div>

      {degraded && (
        <ToneAlert tone="info" locale={toneLocale}>
          {t("ext.center.presetsDegradedBanner")}
        </ToneAlert>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          title={t("devStudio.plugins.loadFailedTitle")}
          dismissible
          onDismiss={() => setError(null)}
          locale={toneLocale}
          action={
            <ToneButton size="xs" variant="secondary" onClick={() => setReloadNonce((n) => n + 1)}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {loading ? (
        <div className="flex min-h-[140px] items-center justify-center">
          <ToneSpinner size="sm" label={t("ext.center.presetsLoading")} />
        </div>
      ) : visiblePresets.length === 0 ? (
        <ToneEmptyState compact title={t("ext.center.presetsEmpty")} />
      ) : (
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          {visiblePresets.map((preset) => {
            const title = localizePresetText(preset.name, locale, preset.id);
            const desc = localizePresetText(preset.description, locale, "");
            const isActive = Boolean(
              preset.active || (activePresetId && activePresetId === preset.id),
            );
            const moduleCount = preset.builtin_modules.enable.length;
            const pluginCount = preset.plugins.length;
            const templateCount = preset.templates.length;
            const Icon = preset.recommended ? Sparkles : Layers;

            return (
              <ToneCard
                key={preset.id}
                className={`tone-card-interactive h-full min-w-0 ${
                  isActive ? "border-[var(--tone-accent)]" : ""
                }`}
              >
                <ToneCardContent className="flex h-full min-w-0 flex-col justify-between gap-3 p-4">
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <Icon
                          className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                          {title}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <ToneBadge tone="neutral">
                          {preset.mode === "opc"
                            ? t("ext.center.presetsPersonalBadge")
                            : t("ext.center.presetsEnterpriseBadge")}
                        </ToneBadge>
                        {isActive ? (
                          <ToneBadge tone="success">{t("ext.center.presetsActiveBadge")}</ToneBadge>
                        ) : preset.recommended ? (
                          <ToneBadge tone="accent">
                            {t("ext.center.presetsRecommendedBadge")}
                          </ToneBadge>
                        ) : null}
                      </div>
                    </div>

                    {desc && (
                      <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                        {desc}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center gap-1.5">
                      {moduleCount > 0 && (
                        <ToneBadge tone="neutral" className="tone-tabular">
                          {t("ext.center.presetsModulesCount", { count: moduleCount })}
                        </ToneBadge>
                      )}
                      {pluginCount > 0 && (
                        <ToneBadge tone="neutral" className="tone-tabular">
                          {t("ext.center.presetsPluginsCount", { count: pluginCount })}
                        </ToneBadge>
                      )}
                      {templateCount > 0 && (
                        <ToneBadge tone="neutral" className="tone-tabular">
                          {t("ext.center.presetsTemplatesCount", { count: templateCount })}
                        </ToneBadge>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-end border-t border-[var(--tone-border-subtle)] pt-2.5">
                    <ToneButton
                      variant={isActive ? "secondary" : "primary"}
                      size="xs"
                      disabled={!canManage}
                      onClick={() => void handleOpenPreview(preset)}
                    >
                      {isActive
                        ? t("ext.center.presetsReapplyBtn")
                        : t("ext.center.presetsPreviewBtn")}
                    </ToneButton>
                  </div>
                </ToneCardContent>
              </ToneCard>
            );
          })}
        </div>
      )}

      {/* Preset Dry-Run Change Preview Dialog */}
      <ToneDialog
        open={previewTarget !== null}
        onClose={() => {
          if (!applying) {
            setPreviewTarget(null);
            setPreviewPlan(null);
            setPreviewError(null);
          }
        }}
        closeDisabled={applying}
        title={
          previewTarget
            ? t("ext.center.presetsPreviewTitle", {
                name: localizePresetText(previewTarget.name, locale, previewTarget.id),
              })
            : t("ext.center.presetsTitle")
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={applying}
              onClick={() => {
                setPreviewTarget(null);
                setPreviewPlan(null);
                setPreviewError(null);
              }}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={applying}
              disabled={previewLoading || !canManage || Boolean(previewPlan?.degraded)}
              onClick={() => void handleConfirmApply()}
            >
              {applying ? t("ext.center.presetsApplying") : t("ext.center.presetsConfirmApplyBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {previewError && (
            <ToneAlert
              tone="destructive"
              dismissible
              onDismiss={() => setPreviewError(null)}
              locale={toneLocale}
            >
              {previewError}
            </ToneAlert>
          )}

          {previewLoading ? (
            <div className="flex min-h-[120px] items-center justify-center">
              <ToneSpinner size="sm" label={t("common.loading")} />
            </div>
          ) : previewPlan ? (
            <div className="space-y-3">
              {previewPlan.enable_builtin.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("ext.center.presetsPreviewEnableTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {previewPlan.enable_builtin.map((slug) => (
                      <ToneBadge
                        key={slug}
                        tone="success"
                        icon={<CheckCircle2 strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
                      >
                        {resolveBuiltinModuleLabel(slug, locale, t)}
                      </ToneBadge>
                    ))}
                  </div>
                </div>
              )}

              {previewPlan.disable_builtin.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("ext.center.presetsPreviewDisableTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {previewPlan.disable_builtin.map((slug) => (
                      <ToneBadge key={slug} tone="neutral">
                        {resolveBuiltinModuleLabel(slug, locale, t)}
                      </ToneBadge>
                    ))}
                  </div>
                </div>
              )}

              {previewPlan.install_plugins.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("ext.center.presetsPreviewPluginsTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {previewPlan.install_plugins.map((slug) => (
                      <ToneBadge key={slug} tone="accent">
                        {slug}
                      </ToneBadge>
                    ))}
                  </div>
                </div>
              )}

              {previewPlan.install_templates.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("ext.center.presetsPreviewTemplatesTitle")}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {previewPlan.install_templates.map((slug) => (
                      <ToneBadge key={slug} tone="neutral">
                        {slug}
                      </ToneBadge>
                    ))}
                  </div>
                </div>
              )}

              {previewPlan.apply_theme && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("ext.center.presetsPreviewThemeTitle")}
                  </div>
                  <ToneBadge tone="neutral">{previewPlan.apply_theme}</ToneBadge>
                </div>
              )}

              {!hasPlanChanges && (
                <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("ext.center.presetsPreviewNoChanges")}
                </p>
              )}

              {previewPlan.degraded && (
                <ToneAlert tone="info" locale={toneLocale}>
                  {t("ext.center.presetsPreviewOfflineHint")}
                </ToneAlert>
              )}

              <ToneCallout
                tone="neutral"
                icon={<ShieldCheck strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
                locale={toneLocale}
              >
                {t("ext.center.presetsPreviewDataSafe")}
              </ToneCallout>
            </div>
          ) : null}
        </div>
      </ToneDialog>
    </div>
  );
}

export default PluginPresetsSection;
