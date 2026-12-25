import { Check, Layers, Sparkles, Square } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  FALLBACK_EXTENSION_PRESETS,
  MINIMAL_BASE_PRESET_ID,
  extensionsControlApi,
  localizePresetText,
  resolveRecommendedPresetId,
  type ExtensionPreset,
} from "@/api/extensions-control";
import { ApiError } from "@/api";
import { ToneBadge } from "@/components/ui/badge";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError, type HumanErrorTranslateFn } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { OrgMode } from "@/types";

export function useSetupPresets(initialMode: OrgMode) {
  const [presets, setPresets] = useState<ExtensionPreset[]>(() => [...FALLBACK_EXTENSION_PRESETS]);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(() =>
    resolveRecommendedPresetId(FALLBACK_EXTENSION_PRESETS, initialMode),
  );

  useEffect(() => {
    let active = true;
    extensionsControlApi
      .listExtensionPresets("all", { allowAuthFallback: true })
      .then((res) => {
        if (!active || res.items.length === 0) return;
        setPresets(res.items);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const syncModeDefaultPreset = useCallback(
    (nextMode: OrgMode) => {
      setSelectedPresetId(resolveRecommendedPresetId(presets, nextMode));
    },
    [presets],
  );

  const applyAfterBootstrap = useCallback(
    async (locale: string, t: HumanErrorTranslateFn) => {
      if (!selectedPresetId || selectedPresetId === MINIMAL_BASE_PRESET_ID) return;
      try {
        await extensionsControlApi.applyExtensionPreset({
          preset_id: selectedPresetId,
          dry_run: false,
        });
        const appliedPreset = presets.find((p) => p.id === selectedPresetId);
        if (appliedPreset) {
          toneToast.success(
            t("setup.preset.appliedToast", {
              name: localizePresetText(appliedPreset.name, locale, appliedPreset.id),
            }),
          );
        }
      } catch (err) {
        if (!(err instanceof ApiError && (err.status === 404 || err.status === 405))) {
          toneToast.warning(formatHumanError(err, t, "setup.preset.applyFailedFallback").message);
        }
      }
    },
    [presets, selectedPresetId],
  );

  return {
    presets,
    selectedPresetId,
    setSelectedPresetId,
    syncModeDefaultPreset,
    applyAfterBootstrap,
  };
}

export interface SetupStepPresetProps {
  mode: OrgMode;
  presets: ReadonlyArray<ExtensionPreset>;
  selectedPresetId: string;
  onSelectPreset: (presetId: string) => void;
}

export function SetupStepPreset({
  mode,
  presets,
  selectedPresetId,
  onSelectPreset,
}: SetupStepPresetProps) {
  const { locale, t } = useI18n();

  const visiblePresets = useMemo(() => {
    const matched = presets.filter((p) => p.mode === mode);
    return matched.slice(0, 2);
  }, [mode, presets]);

  const minimalSelected = selectedPresetId === MINIMAL_BASE_PRESET_ID;

  return (
    <div className="space-y-2.5">
      <div className="space-y-0.5">
        <div className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
          {t("setup.preset.title")}
        </div>
        <p className="tn-prose-cjk text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          {t("setup.preset.hint")}
        </p>
      </div>

      <div
        role="radiogroup"
        aria-label={t("setup.preset.title")}
        className="grid gap-2 sm:grid-cols-3"
      >
        {visiblePresets.map((preset) => {
          const isSelected = selectedPresetId === preset.id;
          const title = localizePresetText(preset.name, locale, preset.id);
          const desc = localizePresetText(preset.description, locale, "");
          const Icon = preset.recommended ? Sparkles : Layers;

          return (
            <button
              key={preset.id}
              type="button"
              role="radio"
              aria-checked={isSelected}
              onClick={() => onSelectPreset(preset.id)}
              className={`tone-focus group flex min-w-0 cursor-pointer flex-col justify-between gap-1.5 rounded-[var(--tone-radius-md)] border px-3 py-2.5 text-start transition-colors duration-[var(--tone-dur-micro)] ${
                isSelected
                  ? "border-[var(--tone-accent)] bg-[var(--tone-bg-surface)]"
                  : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border-strong)]"
              }`}
            >
              <div className="flex items-start justify-between gap-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                  <Icon
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="truncate">{title}</span>
                </span>
                {isSelected ? (
                  <Check
                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : preset.recommended ? (
                  <ToneBadge tone="accent" className="shrink-0">
                    {t("setup.preset.recommended")}
                  </ToneBadge>
                ) : null}
              </div>
              {desc && (
                <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-xs)] leading-snug text-[var(--tone-ink-muted)]">
                  {desc}
                </p>
              )}
            </button>
          );
        })}

        <button
          type="button"
          role="radio"
          aria-checked={minimalSelected}
          onClick={() => onSelectPreset(MINIMAL_BASE_PRESET_ID)}
          className={`tone-focus group flex min-w-0 cursor-pointer flex-col justify-between gap-1.5 rounded-[var(--tone-radius-md)] border px-3 py-2.5 text-start transition-colors duration-[var(--tone-dur-micro)] ${
            minimalSelected
              ? "border-[var(--tone-accent)] bg-[var(--tone-bg-surface)]"
              : "border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border-strong)]"
          }`}
        >
          <div className="flex items-start justify-between gap-1.5">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              <Square
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate">{t("setup.preset.minimalTitle")}</span>
            </span>
            {minimalSelected && (
              <Check
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
          </div>
          <p className="tn-prose-cjk line-clamp-2 text-[length:var(--tone-text-xs)] leading-snug text-[var(--tone-ink-muted)]">
            {t("setup.preset.minimalDesc")}
          </p>
        </button>
      </div>
    </div>
  );
}
