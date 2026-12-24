import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  Layers,
  Minus,
  Pencil,
  Plus,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import {
  type CanonicalPlanAction,
  getLocalizedFitoutText,
  type ImportFitoutArchiveResponse,
  resolveStorageIsolation,
  summarizeTransitionPlan,
} from "@/lib/api-fitout";
import { useI18n } from "@/lib/i18n";

import { type FitoutI18nKey, formatFitoutText } from "./fitout-i18n";

export interface FitoutPlanPreviewProps {
  preview: ImportFitoutArchiveResponse;
  applying: boolean;
  onApply: () => void;
  onClear: () => void;
}

function actionBadgeTone(action: CanonicalPlanAction): ToneBadgeTone {
  switch (action) {
    case "install":
    case "upgrade":
      return "accent";
    case "downgrade":
    case "rollback":
      return "warning";
    case "uninstall":
      return "destructive";
    case "reinstall":
      return "info";
    default:
      return "neutral";
  }
}

function actionLabelKey(action: CanonicalPlanAction): FitoutI18nKey {
  switch (action) {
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

function KeyChipList({ keys, toneClass }: { keys: ReadonlyArray<string>; toneClass: string }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {keys.map((key) => (
        <code
          key={key}
          className={`rounded-[var(--tone-radius-sm)] border px-2 py-0.5 font-mono text-[length:var(--tone-text-xs)] ${toneClass}`}
        >
          {key}
        </code>
      ))}
    </div>
  );
}

export function FitoutPlanPreview({ preview, applying, onApply, onClear }: FitoutPlanPreviewProps) {
  const { locale, toneLocale } = useI18n();
  const isZh = locale === "zh-CN";
  const tf = (key: FitoutI18nKey, vars?: Record<string, string | number>) =>
    formatFitoutText(locale, key, vars);

  const { plan, spec } = preview;
  const summary = summarizeTransitionPlan(plan);
  const displayName = getLocalizedFitoutText(spec.name, isZh, spec.slug);
  const isolation = resolveStorageIsolation(spec.schema_name, spec.storage_isolation);
  const manifestJson = JSON.stringify(spec, null, 2);

  const assetPills: Array<{ id: string; label: string; count: number }> = [
    { id: "spaces", label: tf("fitout.plan.asset.spaces"), count: summary.assetCounts.spaces },
    { id: "tables", label: tf("fitout.plan.asset.tables"), count: summary.assetCounts.tables },
    {
      id: "workflows",
      label: tf("fitout.plan.asset.workflows"),
      count: summary.assetCounts.workflows,
    },
    { id: "skills", label: tf("fitout.plan.asset.skills"), count: summary.assetCounts.skills },
    {
      id: "toneBlocks",
      label: tf("fitout.plan.asset.toneBlocks"),
      count: summary.assetCounts.toneBlocks,
    },
    ...(summary.assetCounts.hasBrand
      ? [{ id: "brand", label: tf("fitout.plan.asset.brand"), count: 1 }]
      : []),
  ].filter((item) => item.count > 0);

  return (
    <div className="space-y-4 border-t border-[var(--tone-border-subtle)] pt-4">
      {/* Header Row: Package Name, Action Badge, Version Arrow, Signature Trust */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--tone-border-subtle)] pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
              {displayName}
            </h4>
            <ToneBadge tone={actionBadgeTone(summary.action)}>
              {tf(actionLabelKey(summary.action))}
            </ToneBadge>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span className="font-mono">{spec.slug}</span>
            <span className="tone-tabular inline-flex items-center gap-1 font-mono text-[var(--tone-ink-secondary)]">
              {plan.from_version ? (
                <>
                  <span>{plan.from_version}</span>
                  <ArrowRight
                    className="h-3 w-3 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </>
              ) : null}
              <span>{plan.to_version || spec.version}</span>
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToneBadge
            tone={preview.signature_verified ? "success" : "warning"}
            icon={
              preview.signature_verified ? (
                <ShieldCheck strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ) : (
                <ShieldAlert strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              )
            }
          >
            {preview.signature_verified
              ? tf("fitout.plan.sig.verified")
              : tf("fitout.plan.sig.unverified")}
          </ToneBadge>
          <ToneBadge
            tone="neutral"
            icon={<Database strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          >
            {isolation.isolated && isolation.schemaName
              ? isolation.schemaName
              : tf("fitout.card.isolation.shared")}
          </ToneBadge>
        </div>
      </div>

      {/* Layer 5 Tenant Overlay Preservation & Conflict Guards */}
      {summary.hasConflicts && (
        <ToneAlert
          tone="warning"
          title={`${tf("fitout.plan.conflictTitle")} (${summary.conflictCount})`}
          locale={toneLocale}
        >
          <div className="space-y-2">
            <p className="text-[length:var(--tone-text-caption)]">
              {tf("fitout.plan.conflictHint")}
            </p>
            <KeyChipList
              keys={plan.conflicting_tenant_overrides}
              toneClass="border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] text-[var(--tone-warning-ink)]"
            />
          </div>
        </ToneAlert>
      )}

      {summary.hasTenantOverrides && (
        <div className="space-y-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
              <CheckCircle2
                className="h-3.5 w-3.5 text-[var(--tone-success)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {tf("fitout.plan.preservedTitle")}
            </span>
            <ToneBadge tone="success" count={summary.preservedCount} />
          </div>
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tf("fitout.plan.preservedHint")}
          </p>
          <KeyChipList
            keys={plan.preserved_tenant_overrides}
            toneClass="border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)]"
          />
        </div>
      )}

      {/* Layer 2 Default Keys Diff */}
      <div className="space-y-3">
        {summary.totalDefaultChanges === 0 ? (
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tf("fitout.plan.noDefaultDiff")}
          </p>
        ) : (
          <>
            {summary.addedCount > 0 && (
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  <Plus
                    className="h-3.5 w-3.5 text-[var(--tone-success)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="tone-tabular">
                    {tf("fitout.plan.addedTitle")} ({summary.addedCount})
                  </span>
                </div>
                <KeyChipList
                  keys={plan.added_keys}
                  toneClass="border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]"
                />
              </div>
            )}

            {summary.updatedCount > 0 && (
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  <Pencil
                    className="h-3.5 w-3.5 text-[var(--tone-accent)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="tone-tabular">
                    {tf("fitout.plan.updatedTitle")} ({summary.updatedCount})
                  </span>
                </div>
                <KeyChipList
                  keys={plan.updated_keys}
                  toneClass="border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink)]"
                />
              </div>
            )}

            {summary.removedCount > 0 && (
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                  <Minus
                    className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="tone-tabular">
                    {tf("fitout.plan.removedTitle")} ({summary.removedCount})
                  </span>
                </div>
                <KeyChipList
                  keys={plan.removed_keys}
                  toneClass="border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
                />
              </div>
            )}
          </>
        )}
      </div>

      {/* Declarative Starter Assets Count */}
      <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
            <Layers
              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {tf("fitout.plan.assetsTitle")}
          </span>
          <ToneBadge tone="neutral" count={summary.totalAssets} />
        </div>
        {assetPills.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {assetPills.map((item) => (
              <ToneBadge key={item.id} tone="neutral" className="tone-tabular">
                {`${item.label}: ${item.count}`}
              </ToneBadge>
            ))}
          </div>
        ) : (
          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tf("fitout.plan.assetsEmpty")}
          </p>
        )}
      </div>

      {/* L2 Progressive Disclosure: SHA-256, Key ID, Schema Isolation & Raw Manifest */}
      <ToneL2Disclosure
        label={tf("fitout.plan.l2Label")}
        copyValue={manifestJson}
        locale={toneLocale}
      >
        <div className="space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <div className="text-[var(--tone-ink-muted)]">{tf("fitout.plan.sha256")}</div>
              <code className="block break-all font-mono text-[var(--tone-ink)]">
                {preview.sha256}
              </code>
            </div>
            <div>
              <div className="text-[var(--tone-ink-muted)]">{tf("fitout.plan.isolation")}</div>
              <code className="block font-mono text-[var(--tone-ink)]">
                {isolation.isolated && isolation.schemaName ? isolation.schemaName : "shared_rls"}
              </code>
            </div>
            {preview.signature_key_id && (
              <div>
                <div className="text-[var(--tone-ink-muted)]">{tf("fitout.plan.keyId")}</div>
                <code className="block break-all font-mono text-[var(--tone-ink)]">
                  {preview.signature_key_id}
                </code>
              </div>
            )}
          </div>
          <div>
            <div className="mb-1 text-[var(--tone-ink-muted)]">{tf("fitout.plan.rawManifest")}</div>
            <pre className="tone-scrollbar max-h-56 overflow-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {manifestJson}
            </pre>
          </div>
        </div>
      </ToneL2Disclosure>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
        {summary.riskLevel === "caution" ? (
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {summary.hasConflicts
              ? tf("fitout.plan.conflictTitle")
              : tf("fitout.plan.cautionReview")}
          </span>
        ) : (
          <span />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <ToneButton variant="secondary" size="sm" disabled={applying} onClick={onClear}>
            {tf("fitout.import.clearBtn")}
          </ToneButton>
          <ToneButton variant="primary" size="sm" loading={applying} onClick={onApply}>
            {tf("fitout.import.applyBtn")}
          </ToneButton>
        </div>
      </div>
    </div>
  );
}
