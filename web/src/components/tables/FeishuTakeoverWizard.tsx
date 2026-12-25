import {
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  CheckCircle2,
  DatabaseZap,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { tablesApi } from "@/api/tables";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneProgress } from "@/components/ui/progress";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiKbConnectors, type KBConnectorBinding } from "@/lib/api-kb-connectors";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  ShadowDiffReport,
  TakeoverCheckStatus,
  TakeoverCutoverRequest,
  TakeoverCutoverResponse,
  TakeoverDiscoverRequest,
  TakeoverDiscoverResponse,
  TakeoverReconcileRequest,
} from "@/types";

export interface FeishuTakeoverApiAdapter {
  discover: (input: TakeoverDiscoverRequest) => Promise<TakeoverDiscoverResponse>;
  reconcile: (tableId: string, input: TakeoverReconcileRequest) => Promise<ShadowDiffReport>;
  cutover: (tableId: string, input: TakeoverCutoverRequest) => Promise<TakeoverCutoverResponse>;
  listConnectors?: (spaceSlug: string) => Promise<KBConnectorBinding[]>;
}

const DEFAULT_ADAPTER: FeishuTakeoverApiAdapter = {
  discover: (input) => tablesApi.discoverTableTakeover(input),
  reconcile: (tableId, input) => tablesApi.reconcileTableTakeover(tableId, input),
  cutover: (tableId, input) => tablesApi.cutoverTableTakeover(tableId, input),
  listConnectors: async (spaceSlug) => {
    if (!spaceSlug) return [];
    const res = await apiKbConnectors.list(spaceSlug);
    return res.items ?? [];
  },
};

const NO_CONNECTOR_VALUE = "__none__";
const DEFAULT_FEISHU_CONNECTOR_SLUG = "ext-conn-feishu-bitable";

export interface FeishuTakeoverWizardProps {
  open: boolean;
  spaceSlug: string;
  tableId?: string;
  tableName?: string;
  onClose: () => void;
  onCompleted?: (result: TakeoverCutoverResponse) => void;
  apiAdapter?: FeishuTakeoverApiAdapter;
}

function resolveStatusBadgeTone(
  status: TakeoverCheckStatus,
): "success" | "warning" | "destructive" | "neutral" {
  if (status === "pass") return "success";
  if (status === "warn") return "warning";
  if (status === "fail") return "destructive";
  return "neutral";
}

function resolveStatusLabelKey(status: TakeoverCheckStatus): TranslationKey {
  if (status === "pass") return "tables.takeover.status.pass";
  if (status === "warn") return "tables.takeover.status.warn";
  return "tables.takeover.status.fail";
}

function resolveDimensionLabelKey(dimension: string): TranslationKey | null {
  switch (dimension) {
    case "row_parity":
      return "tables.takeover.dim.row_parity";
    case "relation_integrity":
      return "tables.takeover.dim.relation_integrity";
    case "formula_health":
      return "tables.takeover.dim.formula_health";
    case "attachment_integrity":
      return "tables.takeover.dim.attachment_integrity";
    default:
      return null;
  }
}

export function FeishuTakeoverWizard({
  open,
  spaceSlug,
  tableId = "",
  tableName,
  onClose,
  onCompleted,
  apiAdapter = DEFAULT_ADAPTER,
}: FeishuTakeoverWizardProps) {
  const { toneLocale, t } = useI18n();

  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [sourceUrl, setSourceUrl] = useState("");
  const [connectorInstanceId, setConnectorInstanceId] = useState<string>(NO_CONNECTOR_VALUE);
  const [sourceTableOverride, setSourceTableOverride] = useState("");
  const [connectors, setConnectors] = useState<KBConnectorBinding[]>([]);

  const [discovering, setDiscovering] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<TakeoverDiscoverResponse | null>(null);

  const [reconciling, setReconciling] = useState(false);
  const [reconcileReport, setReconcileReport] = useState<ShadowDiffReport | null>(null);

  const [forceCutover, setForceCutover] = useState(false);
  const [forceReason, setForceReason] = useState("");
  const [cuttingOver, setCuttingOver] = useState(false);
  const [cutoverResult, setCutoverResult] = useState<TakeoverCutoverResponse | null>(null);

  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !spaceSlug || !apiAdapter.listConnectors) return;
    let active = true;
    apiAdapter
      .listConnectors(spaceSlug)
      .then((items) => {
        if (active) setConnectors(items);
      })
      .catch(() => {
        if (active) setConnectors([]);
      });
    return () => {
      active = false;
    };
  }, [apiAdapter, open, spaceSlug]);

  const connectorOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: NO_CONNECTOR_VALUE, label: t("tables.takeover.connectorNone") },
      ...connectors.map((c) => ({
        value: c.id,
        label: `${c.name} (${c.plugin_slug})`,
      })),
    ],
    [connectors, t],
  );

  const steps = useMemo<ReadonlyArray<ToneStepperStep>>(
    () => [
      { id: "discover", label: t("tables.takeover.step1") },
      { id: "reconcile", label: t("tables.takeover.step2") },
      { id: "cutover", label: t("tables.takeover.step3") },
    ],
    [t],
  );

  function resetState() {
    setStep(0);
    setSourceUrl("");
    setConnectorInstanceId(NO_CONNECTOR_VALUE);
    setSourceTableOverride("");
    setDiscovering(false);
    setDiscoverResult(null);
    setReconciling(false);
    setReconcileReport(null);
    setForceCutover(false);
    setForceReason("");
    setCuttingOver(false);
    setCutoverResult(null);
    setError(null);
  }

  function handleClose() {
    if (discovering || reconciling || cuttingOver) return;
    resetState();
    onClose();
  }

  async function handleDiscover() {
    const trimmedUrl = sourceUrl.trim();
    const selectedConnector =
      connectorInstanceId !== NO_CONNECTOR_VALUE ? connectorInstanceId : undefined;
    if (!trimmedUrl && !selectedConnector) {
      setError(t("tables.takeover.inputRequired"));
      return;
    }

    setError(null);
    setDiscovering(true);
    try {
      const res = await apiAdapter.discover({
        ...(selectedConnector ? { connector_instance_id: selectedConnector } : {}),
        ...(trimmedUrl ? { source_url: trimmedUrl } : {}),
        connector_slug: DEFAULT_FEISHU_CONNECTOR_SLUG,
        ...(spaceSlug ? { space_slug: spaceSlug } : {}),
        ...(sourceTableOverride.trim() ? { source_table: sourceTableOverride.trim() } : {}),
        include_views: true,
      });
      setDiscoverResult(res);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.takeover.discoverFailed").message);
    } finally {
      setDiscovering(false);
    }
  }

  async function handleReconcile() {
    if (!tableId) {
      setError(t("tables.takeover.noTableSelected"));
      return;
    }
    setError(null);
    setReconciling(true);
    try {
      const report = await apiAdapter.reconcile(
        tableId,
        discoverResult?.shadow_stats ? { source_stats: discoverResult.shadow_stats } : {},
      );
      setReconcileReport(report);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.takeover.reconcileFailed").message);
    } finally {
      setReconciling(false);
    }
  }

  async function handleCutover() {
    if (!tableId) {
      setError(t("tables.takeover.noTableSelected"));
      return;
    }
    const isReady = Boolean(reconcileReport?.ready_for_cutover);
    if (!isReady) {
      if (!forceCutover || !forceReason.trim()) {
        setError(t("tables.takeover.forceReasonRequired"));
        return;
      }
    }

    setError(null);
    setCuttingOver(true);
    try {
      const res = await apiAdapter.cutover(tableId, {
        ...(isReady ? {} : { force: true, reason: forceReason.trim() }),
        connector_slug: discoverResult?.connector_slug || DEFAULT_FEISHU_CONNECTOR_SLUG,
        ...(discoverResult?.shadow_stats ? { source_stats: discoverResult.shadow_stats } : {}),
      });
      setCutoverResult(res);
      toneToast.success(
        res.already_native
          ? t("tables.takeover.alreadyNativeTitle")
          : t("tables.takeover.cutoverSuccessTitle"),
      );
    } catch (err) {
      setError(formatHumanError(err, t, "tables.takeover.cutoverFailed").message);
    } finally {
      setCuttingOver(false);
    }
  }

  function handleFinishAndRefresh() {
    const result = cutoverResult;
    resetState();
    if (result) {
      onCompleted?.(result);
    }
    onClose();
  }

  const canProceedToReconcile = Boolean(discoverResult);
  const canProceedToCutover = Boolean(reconcileReport);
  const isReadyForCutover = Boolean(reconcileReport?.ready_for_cutover);
  const canSubmitCutover =
    Boolean(tableId) &&
    !cutoverResult &&
    (isReadyForCutover || (forceCutover && forceReason.trim().length > 0));

  const footer = (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <div>
        {step > 0 && !cutoverResult && (
          <ToneButton
            variant="ghost"
            size="sm"
            disabled={discovering || reconciling || cuttingOver}
            onClick={() => {
              setError(null);
              setStep((prev) => (prev === 2 ? 1 : 0));
            }}
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("common.back")}
          </ToneButton>
        )}
      </div>

      <div className="flex items-center gap-2">
        {!cutoverResult && (
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={discovering || reconciling || cuttingOver}
            onClick={handleClose}
          >
            {t("common.cancel")}
          </ToneButton>
        )}

        {step === 0 && (
          <ToneButton
            variant="primary"
            size="sm"
            disabled={!canProceedToReconcile || discovering}
            onClick={() => {
              setError(null);
              setStep(1);
            }}
          >
            {t("common.next")}
            <ArrowRight
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        )}

        {step === 1 && (
          <ToneButton
            variant="primary"
            size="sm"
            disabled={!canProceedToCutover || reconciling}
            onClick={() => {
              setError(null);
              setStep(2);
            }}
          >
            {t("common.next")}
            <ArrowRight
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </ToneButton>
        )}

        {step === 2 && !cutoverResult && (
          <ToneButton
            variant="primary"
            size="sm"
            loading={cuttingOver}
            disabled={!canSubmitCutover}
            onClick={() => void handleCutover()}
          >
            <DatabaseZap
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {cuttingOver ? t("tables.takeover.cuttingOver") : t("tables.takeover.cutoverBtn")}
          </ToneButton>
        )}

        {step === 2 && cutoverResult && (
          <ToneButton variant="primary" size="sm" onClick={handleFinishAndRefresh}>
            <CheckCircle2
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("tables.takeover.doneBtn")}
          </ToneButton>
        )}
      </div>
    </div>
  );

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      title={
        tableName
          ? `${t("tables.takeover.modalTitle")} · ${tableName}`
          : t("tables.takeover.modalTitle")
      }
      description={t("tables.takeover.modalDesc")}
      maxWidth="xl"
      mobileSheet
      locale={toneLocale}
      closeDisabled={discovering || reconciling || cuttingOver}
      footer={footer}
    >
      <div className="space-y-4">
        <ToneStepper steps={steps} currentIndex={step} locale={toneLocale} />

        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            dismissible
            onDismiss={() => setError(null)}
          >
            {error}
          </ToneAlert>
        )}

        {/* Step 1: Discover Feishu Schema */}
        {step === 0 && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="feishu-takeover-url">
                {t("tables.takeover.sourceUrlLabel")}
              </ToneLabel>
              <ToneInput
                id="feishu-takeover-url"
                size="sm"
                value={sourceUrl}
                onChange={(e) => setSourceUrl(e.target.value)}
                placeholder={t("tables.takeover.sourceUrlPlaceholder")}
              />
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("tables.takeover.sourceUrlHint")}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <ToneLabel htmlFor="feishu-takeover-connector">
                  {t("tables.takeover.connectorLabel")}
                </ToneLabel>
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={connectorInstanceId}
                  options={connectorOptions}
                  aria-label={t("tables.takeover.connectorLabel")}
                  onValueChange={setConnectorInstanceId}
                />
              </div>

              <div className="space-y-1.5">
                <ToneLabel htmlFor="feishu-takeover-source-table">
                  {t("tables.takeover.sourceTableLabel")}
                </ToneLabel>
                <ToneInput
                  id="feishu-takeover-source-table"
                  size="sm"
                  value={sourceTableOverride}
                  onChange={(e) => setSourceTableOverride(e.target.value)}
                  placeholder={t("tables.takeover.sourceTablePlaceholder")}
                />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <ToneButton
                variant="primary"
                size="sm"
                loading={discovering}
                onClick={() => void handleDiscover()}
              >
                <ArrowRightLeft
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {discovering ? t("tables.takeover.discovering") : t("tables.takeover.discoverBtn")}
              </ToneButton>

              {discoverResult && (
                <ToneBadge tone="info" className="tone-tabular">
                  {t("tables.takeover.discoveredSummary", {
                    fields: discoverResult.fields.length,
                    rows: discoverResult.estimated_rows,
                  })}
                </ToneBadge>
              )}
            </div>

            {discoverResult && (
              <div className="space-y-3">
                {(!discoverResult.sidecar_available ||
                  discoverResult.status === "preflight_only") && (
                  <ToneAlert
                    tone="warning"
                    locale={toneLocale}
                    title={t("tables.takeover.preflightWarningTitle")}
                  >
                    {discoverResult.sidecar_error || t("tables.takeover.preflightWarningDesc")}
                  </ToneAlert>
                )}

                {discoverResult.parsed_ref && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToneBadge tone="neutral">{discoverResult.parsed_ref.kind}</ToneBadge>
                    {discoverResult.parsed_ref.app_token && (
                      <ToneBadge tone="info" className="font-mono">
                        app:{discoverResult.parsed_ref.app_token}
                      </ToneBadge>
                    )}
                    {discoverResult.parsed_ref.wiki_token && (
                      <ToneBadge tone="info" className="font-mono">
                        wiki:{discoverResult.parsed_ref.wiki_token}
                      </ToneBadge>
                    )}
                    {discoverResult.parsed_ref.table_id && (
                      <ToneBadge tone="info" className="font-mono">
                        table:{discoverResult.parsed_ref.table_id}
                      </ToneBadge>
                    )}
                  </div>
                )}

                {discoverResult.fields.length > 0 && (
                  <ToneCard radius="md" className="space-y-2 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                        {t("tables.takeover.fieldsMappingTitle", {
                          count: discoverResult.fields.length,
                        })}
                      </span>
                      <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("tables.takeover.estimatedRows", {
                          count: discoverResult.estimated_rows,
                        })}
                      </span>
                    </div>

                    <ToneScrollArea className="max-h-48">
                      <ToneTable>
                        <ToneTableHeader>
                          <ToneTableRow>
                            <ToneTableHead>{t("tables.takeover.colSourceField")}</ToneTableHead>
                            <ToneTableHead>{t("tables.takeover.colMappedType")}</ToneTableHead>
                            <ToneTableHead>{t("tables.takeover.colRequired")}</ToneTableHead>
                          </ToneTableRow>
                        </ToneTableHeader>
                        <ToneTableBody>
                          {discoverResult.fields.map((field) => (
                            <ToneTableRow key={field.field_key}>
                              <ToneTableCell className="font-medium text-[var(--tone-ink)]">
                                <span>{field.name}</span>
                                <span className="ml-1.5 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                  {field.field_key}
                                </span>
                              </ToneTableCell>
                              <ToneTableCell>
                                <div className="flex items-center gap-1.5">
                                  <ToneBadge tone="info">{field.type}</ToneBadge>
                                  {field.source_type && field.source_type !== field.type && (
                                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                      ← {field.source_type}
                                    </span>
                                  )}
                                </div>
                              </ToneTableCell>
                              <ToneTableCell>
                                <div className="flex flex-wrap gap-1">
                                  {field.primary && (
                                    <ToneBadge tone="success">
                                      {t("tables.takeover.primaryTag")}
                                    </ToneBadge>
                                  )}
                                  {field.required && (
                                    <ToneBadge tone="warning">
                                      {t("tables.takeover.requiredTag")}
                                    </ToneBadge>
                                  )}
                                  {field.read_only && (
                                    <ToneBadge tone="neutral">
                                      {t("tables.takeover.readOnlyTag")}
                                    </ToneBadge>
                                  )}
                                </div>
                              </ToneTableCell>
                            </ToneTableRow>
                          ))}
                        </ToneTableBody>
                      </ToneTable>
                    </ToneScrollArea>
                  </ToneCard>
                )}

                {discoverResult.suggested_views.length > 0 && (
                  <div className="space-y-1.5">
                    <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      {t("tables.takeover.viewsSuggestionTitle")}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {discoverResult.suggested_views.map((view) => (
                        <ToneBadge
                          key={`${view.kind}:${view.name}`}
                          tone={view.recommended ? "success" : "neutral"}
                        >
                          {view.name} ({view.kind})
                          {view.recommended ? ` · ${t("tables.takeover.viewRecommended")}` : ""}
                        </ToneBadge>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Step 2: Shadow Dual-Run & 4-Dimension Reconciliation */}
        {step === 1 && (
          <div className="space-y-4">
            <ToneCard radius="md" className="flex flex-wrap items-center justify-between gap-4 p-4">
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {t("tables.takeover.reconcileTitle")}
                </h3>
                <p className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("tables.takeover.reconcileDesc")}
                </p>
                {reconcileReport && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ToneBadge tone={reconcileReport.ready_for_cutover ? "success" : "warning"}>
                      {reconcileReport.ready_for_cutover
                        ? t("tables.takeover.readyBadge")
                        : t("tables.takeover.notReadyBadge")}
                    </ToneBadge>
                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {reconcileReport.summary}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-3">
                {reconcileReport && (
                  <ToneProgressRing
                    value={reconcileReport.readiness_score}
                    max={100}
                    size="lg"
                    tone="completion"
                    showValue
                    label={t("tables.takeover.readinessScoreLabel")}
                    locale={toneLocale}
                  />
                )}
                <ToneButton
                  variant={reconcileReport ? "secondary" : "primary"}
                  size="sm"
                  loading={reconciling}
                  disabled={!tableId}
                  onClick={() => void handleReconcile()}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {reconciling
                    ? t("tables.takeover.reconciling")
                    : t("tables.takeover.reconcileBtn")}
                </ToneButton>
              </div>
            </ToneCard>

            {!tableId && (
              <ToneAlert tone="warning" locale={toneLocale}>
                {t("tables.takeover.noTableSelected")}
              </ToneAlert>
            )}

            {reconcileReport && (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {reconcileReport.checks.map((check) => {
                  const dimKey = resolveDimensionLabelKey(check.dimension);
                  const dimLabel = dimKey ? t(dimKey) : check.dimension;
                  const diffCount = check.sample_diffs?.length ?? 0;

                  return (
                    <ToneCard
                      key={check.dimension}
                      radius="md"
                      data-reconcile-dimension={check.dimension}
                      className="space-y-2 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {dimLabel}
                        </span>
                        <ToneBadge tone={resolveStatusBadgeTone(check.status)}>
                          {t(resolveStatusLabelKey(check.status))} · {Math.round(check.score)}%
                        </ToneBadge>
                      </div>

                      <ToneProgress
                        value={check.score}
                        max={100}
                        tone={
                          check.status === "pass"
                            ? "success"
                            : check.status === "warn"
                              ? "warning"
                              : "destructive"
                        }
                      />

                      <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span className="tone-tabular">
                          {t("tables.takeover.expectedVsActual", {
                            expected: check.expected,
                            actual: check.actual,
                          })}
                        </span>
                      </div>

                      <p className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {check.message}
                      </p>

                      {diffCount > 0 && check.sample_diffs && (
                        <ToneCollapsible
                          trigger={t("tables.takeover.sampleDiffsToggle", { count: diffCount })}
                        >
                          <div className="space-y-1.5 pt-2">
                            {check.sample_diffs.map((diff, idx) => (
                              <div
                                key={`${diff.record_id ?? "row"}-${diff.field_key ?? "field"}-${idx}`}
                                className="rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]"
                              >
                                <div>
                                  {diff.record_id ? `#${diff.record_id} ` : ""}
                                  {diff.field_key ? `[${diff.field_key}] ` : ""}
                                  {diff.reason}
                                </div>
                              </div>
                            ))}
                          </div>
                        </ToneCollapsible>
                      )}
                    </ToneCard>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Step 3: One-Click Zero-Downtime Cutover */}
        {step === 2 && (
          <div className="space-y-4">
            {!cutoverResult ? (
              <>
                <ToneAlert
                  tone={isReadyForCutover ? "success" : "warning"}
                  locale={toneLocale}
                  title={t("tables.takeover.cutoverTitle")}
                >
                  {isReadyForCutover
                    ? t("tables.takeover.cutoverReadyBanner", {
                        score: Math.round(reconcileReport?.readiness_score ?? 100),
                      })
                    : t("tables.takeover.cutoverNotReadyBanner", {
                        score: Math.round(reconcileReport?.readiness_score ?? 0),
                      })}
                </ToneAlert>

                <p className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("tables.takeover.cutoverDesc")}
                </p>

                {!isReadyForCutover && (
                  <ToneCard radius="md" className="space-y-3 p-3.5">
                    <ToneCheckbox
                      checked={forceCutover}
                      onCheckedChange={(checked) => setForceCutover(Boolean(checked))}
                      label={t("tables.takeover.forceCutoverToggle")}
                    />

                    {forceCutover && (
                      <div className="space-y-1.5">
                        <ToneLabel htmlFor="feishu-takeover-force-reason" required>
                          {t("tables.takeover.forceReasonLabel")}
                        </ToneLabel>
                        <ToneTextarea
                          id="feishu-takeover-force-reason"
                          rows={2}
                          value={forceReason}
                          onChange={(e) => setForceReason(e.target.value)}
                          placeholder={t("tables.takeover.forceReasonPlaceholder")}
                        />
                      </div>
                    )}
                  </ToneCard>
                )}
              </>
            ) : (
              <div className="space-y-3">
                <ToneAlert
                  tone="success"
                  locale={toneLocale}
                  title={
                    cutoverResult.already_native
                      ? t("tables.takeover.alreadyNativeTitle")
                      : t("tables.takeover.cutoverSuccessTitle")
                  }
                >
                  {cutoverResult.message}
                </ToneAlert>

                {cutoverResult.audit && (
                  <ToneCard radius="md" className="space-y-2 p-4">
                    <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                      <ShieldCheck
                        className="h-4 w-4 text-[var(--tone-success)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span>{cutoverResult.backing_mode}</span>
                    </div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-[length:var(--tone-text-xs)]">
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">
                          {t("tables.takeover.auditCutoverAt")}
                        </dt>
                        <dd className="tone-tabular font-mono text-[var(--tone-ink)]">
                          {cutoverResult.audit.cutover_at}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">
                          {t("tables.takeover.auditPrevMode")}
                        </dt>
                        <dd className="font-mono text-[var(--tone-ink)]">
                          {cutoverResult.audit.previous_backing_mode}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">
                          {t("tables.takeover.auditPrevConnector")}
                        </dt>
                        <dd className="font-mono text-[var(--tone-ink)]">
                          {cutoverResult.audit.previous_connector_slug || "—"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">
                          {t("tables.takeover.auditScore")}
                        </dt>
                        <dd className="tone-tabular font-medium text-[var(--tone-ink)]">
                          {Math.round(cutoverResult.audit.reconcile_score)}%
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">
                          {t("tables.takeover.auditActor")}
                        </dt>
                        <dd className="font-mono text-[var(--tone-ink)]">
                          {cutoverResult.audit.actor_id}
                        </dd>
                      </div>
                    </dl>
                  </ToneCard>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </ToneDialog>
  );
}
