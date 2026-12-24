import { Clock, RotateCcw, ShieldAlert, ShieldCheck, User } from "lucide-react";
import { useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { apiFitout, classifyPlanAction, type FitoutRelease } from "@/lib/api-fitout";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";

import { type FitoutI18nKey, formatFitoutText, formatFitoutTimestamp } from "./fitout-i18n";

export interface FitoutReleaseTimelineProps {
  slug: string;
  spaceId?: string;
  releases: ReadonlyArray<FitoutRelease>;
  loading: boolean;
  error?: string | null;
  canManage: boolean;
  onRolledBack: () => void;
}

function releaseActionTone(action: string): ToneBadgeTone {
  const kind = classifyPlanAction(action);
  switch (kind) {
    case "install":
    case "upgrade":
      return "accent";
    case "rollback":
    case "downgrade":
      return "warning";
    case "uninstall":
      return "destructive";
    default:
      return "neutral";
  }
}

function releaseActionKey(action: string): FitoutI18nKey {
  const kind = classifyPlanAction(action);
  switch (kind) {
    case "install":
      return "fitout.plan.action.install";
    case "upgrade":
      return "fitout.plan.action.upgrade";
    case "downgrade":
      return "fitout.plan.action.downgrade";
    case "reinstall":
      return "fitout.plan.action.reinstall";
    case "rollback":
      return "fitout.plan.action.rollback";
    case "uninstall":
      return "fitout.plan.action.uninstall";
    default:
      return "fitout.plan.action.noop";
  }
}

export function FitoutReleaseTimeline({
  slug,
  spaceId,
  releases,
  loading,
  error,
  canManage,
  onRolledBack,
}: FitoutReleaseTimelineProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tf = (key: FitoutI18nKey, vars?: Record<string, string | number>) =>
    formatFitoutText(locale, key, vars);

  const [pendingTarget, setPendingTarget] = useState<FitoutRelease | null>(null);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);

  async function handleConfirmRollback() {
    if (!pendingTarget) return;
    setRollingBack(true);
    setRollbackError(null);
    try {
      const res = await apiFitout.rollbackFitoutRelease(slug, pendingTarget.revision, spaceId);
      toneToast.success(
        tf("fitout.releases.rollbackSuccess", {
          slug,
          rev: res.target_revision,
          version: res.bundle.version,
        }),
      );
      setPendingTarget(null);
      onRolledBack();
    } catch (err) {
      setRollbackError(
        formatHumanError(err, t, "settings.saveFailed").message ||
          tf("fitout.releases.rollbackFailed"),
      );
    } finally {
      setRollingBack(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-3">
        <ToneSkeleton variant="text" className="h-16 w-full" />
        <ToneSkeleton variant="text" className="h-16 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {(error || rollbackError) && (
        <ToneAlert
          tone="destructive"
          title={tf("fitout.releases.title")}
          dismissible={Boolean(rollbackError)}
          onDismiss={() => setRollbackError(null)}
          locale={toneLocale}
        >
          {rollbackError || error}
        </ToneAlert>
      )}

      {releases.length === 0 ? (
        <ToneEmptyState compact title={tf("fitout.releases.empty")} />
      ) : (
        <ol className="space-y-2.5">
          {releases.map((rel, index) => {
            const isLatest = index === 0;
            const canRollback = canManage && !isLatest && rel.action !== "uninstall";
            const snapshotJson = JSON.stringify(
              {
                revision: rel.revision,
                version: rel.version,
                action: rel.action,
                bundle_sha256: rel.bundle_sha256 || undefined,
                signature_key_id: rel.signature_key_id || undefined,
                schema_name: rel.schema_name || undefined,
                manifest: rel.manifest,
              },
              null,
              2,
            );

            return (
              <li key={rel.id || `${rel.fitout_slug}-${rel.revision}`}>
                <ToneCard className="space-y-2.5 p-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="tone-tabular font-mono text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          {tf("fitout.releases.revision", { rev: rel.revision })}
                        </span>
                        <ToneBadge tone="neutral" className="tone-tabular font-mono">
                          {rel.version}
                        </ToneBadge>
                        <ToneBadge tone={releaseActionTone(rel.action)}>
                          {tf(releaseActionKey(rel.action))}
                        </ToneBadge>
                        {isLatest && (
                          <ToneBadge tone="success">{tf("fitout.releases.current")}</ToneBadge>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span className="tone-tabular inline-flex items-center gap-1">
                          <Clock
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {formatFitoutTimestamp(rel.created_at, isZh)}
                        </span>
                        {rel.actor && (
                          <span className="inline-flex items-center gap-1">
                            <User
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {tf("fitout.releases.actor", { actor: rel.actor })}
                          </span>
                        )}
                        <ToneBadge
                          tone={rel.signature_verified ? "success" : "neutral"}
                          icon={
                            rel.signature_verified ? (
                              <ShieldCheck strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                            ) : (
                              <ShieldAlert strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                            )
                          }
                        >
                          {rel.signature_verified
                            ? tf("fitout.plan.sig.verified")
                            : tf("fitout.plan.sig.unverified")}
                        </ToneBadge>
                      </div>
                    </div>

                    {canRollback && (
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        onClick={() => setPendingTarget(rel)}
                      >
                        <RotateCcw
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {tf("fitout.releases.rollbackBtn")}
                      </ToneButton>
                    )}
                  </div>

                  <ToneL2Disclosure
                    label={tf("fitout.releases.l2Label")}
                    copyValue={snapshotJson}
                    locale={toneLocale}
                  >
                    <div className="space-y-1.5">
                      {rel.bundle_sha256 && (
                        <div>
                          <span className="text-[var(--tone-ink-muted)]">
                            {tf("fitout.plan.sha256")}:{" "}
                          </span>
                          <code className="break-all font-mono text-[var(--tone-ink)]">
                            {rel.bundle_sha256}
                          </code>
                        </div>
                      )}
                      {rel.signature_key_id && (
                        <div>
                          <span className="text-[var(--tone-ink-muted)]">
                            {tf("fitout.plan.keyId")}:{" "}
                          </span>
                          <code className="break-all font-mono text-[var(--tone-ink)]">
                            {rel.signature_key_id}
                          </code>
                        </div>
                      )}
                      <pre className="tone-scrollbar max-h-48 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                        {snapshotJson}
                      </pre>
                    </div>
                  </ToneL2Disclosure>
                </ToneCard>
              </li>
            );
          })}
        </ol>
      )}

      <ToneConfirmDialog
        open={Boolean(pendingTarget)}
        onClose={() => {
          if (!rollingBack) setPendingTarget(null);
        }}
        onConfirm={() => void handleConfirmRollback()}
        title={
          pendingTarget
            ? tf("fitout.releases.rollbackTitle", {
                rev: pendingTarget.revision,
                version: pendingTarget.version,
              })
            : ""
        }
        message={
          pendingTarget
            ? tf("fitout.releases.rollbackMessage", { rev: pendingTarget.revision })
            : undefined
        }
        confirmLabel={tf("fitout.releases.rollbackConfirm")}
        cancelLabel={tf("fitout.action.cancel")}
        loading={rollingBack}
        locale={toneLocale}
      />
    </div>
  );
}
