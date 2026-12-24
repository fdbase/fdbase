import { RotateCcw, Save, SlidersHorizontal, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiFitout, type FitoutBundle, type FitoutEffectiveConfig } from "@/lib/api-fitout";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary } from "@/types";

import { type FitoutI18nKey, formatFitoutText } from "./fitout-i18n";

const ORG_SCOPE_VALUE = "__org__";

export interface FitoutOverlayInspectorProps {
  bundle: FitoutBundle;
  effective: FitoutEffectiveConfig | null;
  loading: boolean;
  error?: string | null;
  spaces?: SpaceSummary[];
  spaceScope: string;
  onSpaceScopeChange: (next: string) => void;
  canManage: boolean;
  onOverlayChanged: (nextEffective: FitoutEffectiveConfig) => void;
  onUninstalled: () => void;
}

export function FitoutOverlayInspector({
  bundle,
  effective,
  loading,
  error,
  spaces,
  spaceScope,
  onSpaceScopeChange,
  canManage,
  onOverlayChanged,
  onUninstalled,
}: FitoutOverlayInspectorProps) {
  const { locale, toneLocale, t } = useI18n();
  const tf = (key: FitoutI18nKey, vars?: Record<string, string | number>) =>
    formatFitoutText(locale, key, vars);

  const [patchText, setPatchText] = useState("{\n  \n}");
  const [patchError, setPatchError] = useState<string | null>(null);
  const [savingPatch, setSavingPatch] = useState(false);

  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [purgeOverlays, setPurgeOverlays] = useState(false);
  const [uninstalling, setUninstalling] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);

  const activeSpaceId = spaceScope === ORG_SCOPE_VALUE ? undefined : spaceScope;

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const base: ToneSelectOption[] = [
      { value: ORG_SCOPE_VALUE, label: formatFitoutText(locale, "fitout.import.spaceOrgDefault") },
    ];
    if (spaces && spaces.length > 0) {
      for (const sp of spaces) {
        base.push({ value: sp.id, label: sp.name || sp.slug });
      }
    }
    return base;
  }, [locale, spaces]);

  async function handleApplyPatch() {
    setPatchError(null);
    setActionError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(patchText);
    } catch {
      setPatchError(tf("fitout.overlay.invalidJson"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setPatchError(tf("fitout.overlay.invalidJson"));
      return;
    }

    setSavingPatch(true);
    try {
      const res = await apiFitout.patchFitoutOverlay(
        bundle.slug,
        parsed as Record<string, unknown>,
        activeSpaceId,
      );
      toneToast.success(tf("fitout.overlay.patchSuccess"));
      onOverlayChanged(res.effective);
    } catch (err) {
      setActionError(
        formatHumanError(err, t, "settings.saveFailed").message || tf("fitout.overlay.patchFailed"),
      );
    } finally {
      setSavingPatch(false);
    }
  }

  async function handleConfirmReset() {
    setResetting(true);
    setActionError(null);
    try {
      const res = await apiFitout.resetFitoutOverlay(bundle.slug, activeSpaceId);
      toneToast.success(tf("fitout.overlay.resetSuccess"));
      setResetConfirmOpen(false);
      onOverlayChanged(res.effective);
    } catch (err) {
      setActionError(
        formatHumanError(err, t, "settings.saveFailed").message || tf("fitout.overlay.resetFailed"),
      );
    } finally {
      setResetting(false);
    }
  }

  async function handleConfirmUninstall() {
    setUninstalling(true);
    setActionError(null);
    try {
      await apiFitout.uninstallFitoutBundle(bundle.slug, purgeOverlays);
      toneToast.success(tf("fitout.uninstall.success", { slug: bundle.slug }));
      setUninstallOpen(false);
      setPurgeOverlays(false);
      onUninstalled();
    } catch (err) {
      setActionError(
        formatHumanError(err, t, "settings.saveFailed").message || tf("fitout.uninstall.failed"),
      );
    } finally {
      setUninstalling(false);
    }
  }

  const effectiveJson = effective ? JSON.stringify(effective.effective, null, 2) : "{}";
  const bundleDefaultsJson = JSON.stringify(bundle.bundle_config, null, 2);
  const overriddenKeys = effective?.overridden_keys ?? [];
  const overlayActive = Boolean(effective?.overlay_active);

  return (
    <div className="space-y-4">
      {(error || actionError) && (
        <ToneAlert
          tone="destructive"
          title={tf("fitout.overlay.title")}
          dismissible={Boolean(actionError)}
          onDismiss={() => setActionError(null)}
          locale={toneLocale}
        >
          {actionError || error}
        </ToneAlert>
      )}

      {/* Overlay Status & Overridden Keys */}
      <ToneCard className="space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {tf("fitout.overlay.title")}
              </h4>
              {!loading && effective && (
                <ToneBadge
                  tone={overlayActive ? "accent" : "neutral"}
                  icon={
                    overlayActive ? (
                      <SlidersHorizontal strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    ) : null
                  }
                >
                  {overlayActive
                    ? tf("fitout.card.overlay.active", { count: overriddenKeys.length })
                    : tf("fitout.card.overlay.clean")}
                </ToneBadge>
              )}
            </div>
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {tf("fitout.overlay.hint")}
            </p>
          </div>

          {spaces && spaces.length > 0 && (
            <div className="w-full sm:w-52">
              <ToneSelect
                size="sm"
                value={spaceScope}
                onValueChange={(val) => {
                  setActionError(null);
                  onSpaceScopeChange(val);
                }}
                options={spaceOptions}
                aria-label={tf("fitout.overlay.scopeLabel")}
              />
            </div>
          )}
        </div>

        {loading ? (
          <div className="space-y-2">
            <ToneSkeleton variant="text" className="h-8 w-full" />
            <ToneSkeleton variant="text" className="h-16 w-full" />
          </div>
        ) : (
          <div className="space-y-3">
            {/* Overridden Keys List */}
            <div className="space-y-1.5">
              <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {tf("fitout.overlay.overriddenKeys")}
              </div>
              {overriddenKeys.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {overriddenKeys.map((key) => (
                    <code
                      key={key}
                      className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                    >
                      {key}
                    </code>
                  ))}
                </div>
              ) : (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {tf("fitout.overlay.noOverrides")}
                </p>
              )}
            </div>

            {/* Quick JSON Merge Patch Editor */}
            {canManage && (
              <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
                <ToneField
                  label={tf("fitout.overlay.patchLabel")}
                  description={tf("fitout.overlay.patchHint")}
                  error={patchError}
                >
                  <ToneTextarea
                    size="sm"
                    value={patchText}
                    onChange={(e) => {
                      setPatchText(e.target.value);
                      if (patchError) setPatchError(null);
                    }}
                    className="font-mono"
                    disabled={savingPatch || resetting}
                  />
                </ToneField>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    disabled={!overlayActive || savingPatch || resetting}
                    onClick={() => setResetConfirmOpen(true)}
                  >
                    <RotateCcw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {tf("fitout.overlay.resetBtn")}
                  </ToneButton>

                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={savingPatch}
                    disabled={resetting}
                    onClick={() => void handleApplyPatch()}
                  >
                    <Save
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {tf("fitout.overlay.applyPatch")}
                  </ToneButton>
                </div>
              </div>
            )}

            {/* L2 Progressive Disclosure: Effective Merged JSON & Layer 2 Defaults */}
            <ToneL2Disclosure
              label={tf("fitout.overlay.l2Label")}
              copyValue={effectiveJson}
              locale={toneLocale}
            >
              <div className="space-y-3">
                <div>
                  <div className="mb-1 text-[var(--tone-ink-muted)]">
                    {tf("fitout.overlay.effectiveJson")}
                  </div>
                  <pre className="tone-scrollbar max-h-56 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {effectiveJson}
                  </pre>
                </div>
                <div>
                  <div className="mb-1 text-[var(--tone-ink-muted)]">
                    {tf("fitout.overlay.bundleDefaultsJson")}
                  </div>
                  <pre className="tone-scrollbar max-h-48 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {bundleDefaultsJson}
                  </pre>
                </div>
              </div>
            </ToneL2Disclosure>
          </div>
        )}
      </ToneCard>

      {/* Safe Uninstall Card */}
      {canManage && (
        <ToneCard className="flex flex-wrap items-center justify-between gap-3 border-[var(--tone-danger-border)] p-4">
          <div className="min-w-0 flex-1 space-y-0.5">
            <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {tf("fitout.uninstall.sectionTitle")}
            </h4>
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {tf("fitout.uninstall.desc")}
            </p>
          </div>
          <ToneButton
            variant="destructive"
            size="sm"
            onClick={() => {
              setPurgeOverlays(false);
              setUninstallOpen(true);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {tf("fitout.uninstall.btn")}
          </ToneButton>
        </ToneCard>
      )}

      {/* 1-Click Reset Confirm Dialog */}
      <ToneConfirmDialog
        open={resetConfirmOpen}
        onClose={() => {
          if (!resetting) setResetConfirmOpen(false);
        }}
        onConfirm={() => void handleConfirmReset()}
        title={tf("fitout.overlay.resetTitle")}
        message={tf("fitout.overlay.resetMessage", { slug: bundle.slug })}
        confirmLabel={tf("fitout.overlay.resetConfirm")}
        cancelLabel={tf("fitout.action.cancel")}
        destructive
        loading={resetting}
        locale={toneLocale}
      />

      {/* Safe Uninstall Dialog with Explicit Opt-In Purge Checkbox (default: false) */}
      <ToneDialog
        open={uninstallOpen}
        onClose={() => {
          if (!uninstalling) setUninstallOpen(false);
        }}
        role="alertdialog"
        maxWidth="sm"
        title={tf("fitout.uninstall.title", { name: bundle.display_name || bundle.slug })}
        description={tf("fitout.uninstall.message", { slug: bundle.slug })}
        closeDisabled={uninstalling}
        locale={toneLocale}
        footer={
          <>
            <ToneDialogAction
              variant="secondary"
              size="sm"
              disabled={uninstalling}
              onClick={() => setUninstallOpen(false)}
            >
              {tf("fitout.action.cancel")}
            </ToneDialogAction>
            <ToneDialogAction
              variant="destructive"
              size="sm"
              loading={uninstalling}
              onClick={() => void handleConfirmUninstall()}
            >
              {tf("fitout.uninstall.confirm")}
            </ToneDialogAction>
          </>
        }
      >
        <ToneCheckbox
          checked={purgeOverlays}
          onCheckedChange={setPurgeOverlays}
          disabled={uninstalling}
          label={tf("fitout.uninstall.purgeCheckbox")}
          description={tf("fitout.uninstall.purgeDesc")}
          locale={toneLocale}
        />
      </ToneDialog>
    </div>
  );
}
