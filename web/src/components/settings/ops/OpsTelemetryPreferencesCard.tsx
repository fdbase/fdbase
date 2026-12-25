import { MessageSquarePlus, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";

interface DiagnosticsPrefsState {
  install_id: string;
  offline_mode: boolean;
  crash_reporting_enabled: boolean;
  telemetry_enabled: boolean;
  crash_reporting_locked_by_env: boolean;
  telemetry_locked_by_env: boolean;
  ingest_url?: string;
  last_telemetry_sent_at?: string;
  recent_crash_count: number;
}

export function OpsTelemetryPreferencesCard({ isAdmin }: { isAdmin: boolean }) {
  const { toneLocale, t } = useI18n();

  const [prefs, setPrefs] = useState<DiagnosticsPrefsState | null>(null);
  const [previewJson, setPreviewJson] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getDiagnosticsPreferences()
      .then((data) => {
        if (cancelled) return;
        setPrefs(data);
        if (isAdmin) {
          return api.previewDiagnosticsTelemetry().then((preview) => {
            if (!cancelled) setPreviewJson(JSON.stringify(preview, null, 2));
          });
        }
        return undefined;
      })
      .catch(() => {
        // Best-effort load; do not block ops page.
      });
    return () => {
      cancelled = true;
    };
  }, [isAdmin]);

  const handleToggle = async (patch: {
    crash_reporting_enabled?: boolean;
    telemetry_enabled?: boolean;
  }) => {
    if (!isAdmin || saving) return;
    setSaving(true);
    try {
      const next = await api.updateDiagnosticsPreferences(patch);
      setPrefs(next);
      toneToast.success(t("diagnostics.updatedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setSaving(false);
    }
  };

  const handleResetInstallId = async () => {
    if (!isAdmin || resetting) return;
    setResetting(true);
    try {
      const next = await api.resetDiagnosticsInstallId();
      setPrefs(next);
      const preview = await api.previewDiagnosticsTelemetry();
      setPreviewJson(JSON.stringify(preview, null, 2));
      toneToast.success(t("diagnostics.rotatedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setResetting(false);
    }
  };

  const openFeedbackDialog = () => {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("fdbase:open-feedback"));
    }
  };

  return (
    <ToneSettingsSection
      title={t("diagnostics.title")}
      hint={t("diagnostics.hint")}
      bordered
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          {isAdmin && prefs && (
            <ToneButton
              variant="ghost"
              size="sm"
              loading={resetting}
              onClick={() => void handleResetInstallId()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("diagnostics.rotateId")}
            </ToneButton>
          )}
          <ToneButton variant="secondary" size="sm" onClick={openFeedbackDialog}>
            <MessageSquarePlus
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("diagnostics.openFeedback")}
          </ToneButton>
        </div>
      }
    >
      <div className="space-y-4">
        {prefs?.offline_mode && (
          <ToneCallout tone="info" title={t("diagnostics.offlineTitle")}>
            {t("diagnostics.offlineDesc")}
          </ToneCallout>
        )}

        <div className="space-y-3">
          <div className="flex items-start justify-between gap-4">
            <ToneSwitch
              checked={Boolean(prefs?.crash_reporting_enabled)}
              disabled={
                !isAdmin ||
                saving ||
                Boolean(prefs?.offline_mode) ||
                Boolean(prefs?.crash_reporting_locked_by_env)
              }
              onCheckedChange={(checked) => void handleToggle({ crash_reporting_enabled: checked })}
              label={t("diagnostics.crashLabel")}
              description={t("diagnostics.crashDesc")}
            />
            {prefs?.crash_reporting_locked_by_env && (
              <ToneBadge tone="neutral">{t("diagnostics.envLocked")}</ToneBadge>
            )}
          </div>

          <div className="flex items-start justify-between gap-4">
            <ToneSwitch
              checked={Boolean(prefs?.telemetry_enabled)}
              disabled={
                !isAdmin ||
                saving ||
                Boolean(prefs?.offline_mode) ||
                Boolean(prefs?.telemetry_locked_by_env)
              }
              onCheckedChange={(checked) => void handleToggle({ telemetry_enabled: checked })}
              label={t("diagnostics.telemetryLabel")}
              description={t("diagnostics.telemetryDesc")}
            />
            {prefs?.telemetry_locked_by_env && (
              <ToneBadge tone="neutral">{t("diagnostics.envLocked")}</ToneBadge>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          <ShieldCheck
            className="h-3.5 w-3.5 shrink-0"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <span>{t("diagnostics.releaseZeroTelemetryNote")}</span>
        </div>

        {isAdmin && previewJson && (
          <ToneL2Disclosure
            variant="bordered"
            locale={toneLocale}
            label={t("diagnostics.previewTelemetry")}
            copyValue={previewJson}
            copyLabel={t("feedback.copyJson")}
          >
            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {previewJson}
            </pre>
          </ToneL2Disclosure>
        )}
      </div>
    </ToneSettingsSection>
  );
}
