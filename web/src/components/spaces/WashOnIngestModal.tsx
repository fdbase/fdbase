import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileSpreadsheet,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type WashCommitResponse,
  type WashPreviewResponse,
  type WashRecommendedMode,
  type WashTargetMode,
} from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";

export interface WashOnIngestModalProps {
  open: boolean;
  spaceSlug: string;
  relPath: string | null;
  onClose: () => void;
  onOpenHandbook?: (relPath: string) => void;
  onOpenProposals?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  onCommitted?: (res: WashCommitResponse) => void;
}

function resolveFieldTypeKey(fieldType: string): TranslationKey {
  switch ((fieldType ?? "").toLowerCase()) {
    case "number":
    case "int":
    case "integer":
    case "float":
    case "decimal":
      return "kbLiving.wash.fieldType.number";
    case "currency":
    case "money":
    case "amount":
      return "kbLiving.wash.fieldType.currency";
    case "percent":
    case "percentage":
      return "kbLiving.wash.fieldType.percent";
    case "date":
    case "datetime":
    case "timestamp":
      return "kbLiving.wash.fieldType.date";
    case "boolean":
    case "bool":
    case "checkbox":
      return "kbLiving.wash.fieldType.boolean";
    case "select":
    case "single_select":
      return "kbLiving.wash.fieldType.select";
    default:
      return "kbLiving.wash.fieldType.text";
  }
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

export function WashOnIngestModal({
  open,
  spaceSlug,
  relPath,
  onClose,
  onOpenHandbook,
  onOpenProposals,
  onNavigateUri,
  onCommitted,
}: WashOnIngestModalProps) {
  const { t, toneLocale } = useI18n();
  const [requestedMode, setRequestedMode] = useState<WashTargetMode>("auto");
  const [requestedSheet, setRequestedSheet] = useState<string>("");
  const [reloadTick, setReloadTick] = useState(0);

  const [prevOpenTarget, setPrevOpenTarget] = useState<string>("");
  const openTargetKey = open && relPath ? `${spaceSlug}:${relPath}` : "";
  if (openTargetKey !== prevOpenTarget) {
    setPrevOpenTarget(openTargetKey);
    if (openTargetKey) {
      setRequestedMode("auto");
      setRequestedSheet("");
    }
  }

  const [fetchState, setFetchState] = useState<{
    key: string;
    data: WashPreviewResponse | null;
    error: string | null;
  }>({ key: "", data: null, error: null });

  const [titleDraft, setTitleDraft] = useState("");
  const [targetPathDraft, setTargetPathDraft] = useState("");
  const [markdownDraft, setMarkdownDraft] = useState("");
  const [mdTab, setMdTab] = useState<"preview" | "edit">("preview");
  const [submitAsProposal, setSubmitAsProposal] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitResult, setCommitResult] = useState<WashCommitResponse | null>(null);

  const requestKey =
    open && spaceSlug && relPath
      ? `${spaceSlug}:${relPath}:${requestedMode}:${requestedSheet}:${reloadTick}`
      : "";
  const isSameFile = Boolean(relPath) && fetchState.key.startsWith(`${spaceSlug}:${relPath}:`);
  const preview = isSameFile ? fetchState.data : null;
  const loading = Boolean(requestKey) && fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    if (!requestKey || !spaceSlug || !relPath) return;
    let active = true;
    const ctrl = new AbortController();

    apiKbLiving
      .washPreview(
        spaceSlug,
        {
          rel_path: relPath,
          target_mode: requestedMode,
          sheet_name: requestedSheet || undefined,
        },
        { signal: ctrl.signal },
      )
      .then((res) => {
        if (!active) return;
        setFetchState({ key: requestKey, data: res, error: null });
        setTitleDraft(res.suggested_title || "");
        setTargetPathDraft(res.suggested_target_path || "");
        setMarkdownDraft(res.markdown_preview?.cleaned_markdown || "");
        setCommitResult(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setFetchState((prev) => ({
          key: requestKey,
          data: prev.key.startsWith(`${spaceSlug}:${relPath}:`) ? prev.data : null,
          error: formatHumanError(err, t, "kbLiving.wash.loadFailed").message,
        }));
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [relPath, requestKey, requestedMode, requestedSheet, spaceSlug, t]);

  const effectiveMode: WashRecommendedMode = useMemo(() => {
    if (requestedMode !== "auto") return requestedMode;
    return preview?.recommended_mode ?? "markdown";
  }, [preview?.recommended_mode, requestedMode]);

  const sheetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const sheets = preview?.table_plan?.sheets ?? [];
    return sheets.map((name) => ({ value: name, label: name }));
  }, [preview?.table_plan?.sheets]);

  const mdTabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"preview" | "edit">>>(
    () => [
      { value: "preview", label: t("kbLiving.wash.previewTab") },
      { value: "edit", label: t("kbLiving.wash.editTab") },
    ],
    [t],
  );

  const handleCommit = async () => {
    if (!preview || !relPath || committing) return;
    setCommitting(true);
    try {
      const res = await apiKbLiving.washCommit(spaceSlug, {
        source_rel_path: relPath,
        target_mode: effectiveMode,
        target_rel_path: targetPathDraft.trim() || preview.suggested_target_path,
        title: titleDraft.trim() || preview.suggested_title,
        cleaned_markdown:
          effectiveMode === "table"
            ? undefined
            : markdownDraft || preview.markdown_preview?.cleaned_markdown,
        summary_points: preview.summary_points,
        submit_as_proposal: effectiveMode === "table" ? false : submitAsProposal,
        table_plan: effectiveMode === "table" ? preview.table_plan : undefined,
      });
      setCommitResult(res);
      if (res.table) {
        toneToast.success(
          t("kbLiving.wash.commitSuccessTable", { count: res.table.records_count }),
        );
      } else if (res.proposal?.status === "quarantined") {
        toneToast.warning(t("kbLiving.proposals.quarantinedTitle"));
      } else if (res.proposal) {
        toneToast.success(t("kbLiving.wash.commitSuccessProposal"));
      } else {
        toneToast.success(t("kbLiving.wash.commitSuccessHandbook"));
      }
      onCommitted?.(res);
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.wash.commitFailed").message);
    } finally {
      setCommitting(false);
    }
  };

  const handleSwitchMode = (nextMode: WashRecommendedMode) => {
    setRequestedMode(nextMode);
  };

  const numericAudit = preview?.markdown_preview?.numeric_audit;
  const tablePlan = preview?.table_plan;
  const isIrregularTable = Boolean(
    tablePlan &&
    (tablePlan.recommended_mode === "summary_card" ||
      Boolean(tablePlan.irregular_reason) ||
      tablePlan.merged_cell_count > 0),
  );
  const sampleBefore = tablePlan?.sample_before?.slice(0, 5) ?? [];
  const sampleAfter = tablePlan?.sample_after?.slice(0, 5) ?? [];

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!committing) onClose();
      }}
      closeDisabled={committing}
      title={t("kbLiving.wash.title")}
      description={relPath ? `${relPath} · ${t("kbLiving.wash.desc")}` : t("kbLiving.wash.desc")}
      maxWidth="xl"
      locale={toneLocale}
      footer={
        commitResult ? (
          <>
            <ToneDialogAction variant="ghost" onClick={onClose}>
              {t("common.close")}
            </ToneDialogAction>
            {commitResult.table && onNavigateUri && (
              <ToneDialogAction
                variant="primary"
                onClick={() => {
                  const targetSlug = commitResult.table!.table_slug || commitResult.table!.table_id;
                  onNavigateUri(
                    `fdb://${encodeURIComponent(spaceSlug)}/tables/${encodeURIComponent(targetSlug)}`,
                  );
                  onClose();
                }}
              >
                <Table2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("kbLiving.wash.openResultTable")}
                <ArrowRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneDialogAction>
            )}
            {commitResult.proposal && onOpenProposals && (
              <ToneDialogAction
                variant="primary"
                onClick={() => {
                  onClose();
                  onOpenProposals();
                }}
              >
                {t("kbLiving.wash.openResultProposal")}
                <ArrowRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneDialogAction>
            )}
            {commitResult.target_rel_path && !commitResult.proposal && onOpenHandbook && (
              <ToneDialogAction
                variant="primary"
                onClick={() => {
                  onOpenHandbook(commitResult.target_rel_path!);
                  onClose();
                }}
              >
                <BookOpen className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("kbLiving.wash.openResultHandbook")}
                <ArrowRight
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneDialogAction>
            )}
          </>
        ) : (
          <>
            <ToneDialogAction variant="ghost" disabled={committing} onClick={onClose}>
              {t("common.cancel")}
            </ToneDialogAction>
            <ToneDialogAction
              variant="primary"
              loading={committing}
              disabled={loading || !preview}
              onClick={() => void handleCommit()}
            >
              {t("kbLiving.wash.confirmCommit")}
            </ToneDialogAction>
          </>
        )
      }
    >
      <div data-slot="wash-on-ingest-modal" className="min-w-0 space-y-4">
        {loading && !preview ? (
          <div className="space-y-3 py-4" data-slot="wash-loading">
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {t("kbLiving.wash.loading")}
            </p>
            <ToneSkeleton className="h-8 w-2/5" />
            <ToneSkeleton variant="text" lines={5} />
          </div>
        ) : error && !preview ? (
          <ToneAlert
            tone="destructive"
            title={t("kbLiving.wash.loadFailed")}
            action={
              <ToneButton
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {error}
          </ToneAlert>
        ) : commitResult ? (
          commitResult.proposal?.status === "quarantined" ? (
            <ToneAlert
              tone="destructive"
              title={t("kbLiving.proposals.quarantinedTitle")}
              data-slot="wash-commit-quarantined"
            >
              <div className="space-y-1.5">
                <p>{t("kbLiving.proposals.quarantinedDesc")}</p>
                {commitResult.proposal.security_alerts &&
                  commitResult.proposal.security_alerts.length > 0 && (
                    <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--tone-text-xs)]">
                      {commitResult.proposal.security_alerts.map((alertText, idx) => (
                        <li key={idx}>{alertText}</li>
                      ))}
                    </ul>
                  )}
              </div>
            </ToneAlert>
          ) : (
            <ToneAlert
              tone="success"
              title={
                commitResult.table
                  ? t("kbLiving.wash.commitSuccessTable", {
                      count: commitResult.table.records_count,
                    })
                  : commitResult.proposal
                    ? t("kbLiving.wash.commitSuccessProposal")
                    : t("kbLiving.wash.commitSuccessHandbook")
              }
              data-slot="wash-commit-success"
            >
              {commitResult.table
                ? `${commitResult.table.table_name} · ${commitResult.source_rel_path}`
                : commitResult.target_rel_path || commitResult.source_rel_path}
            </ToneAlert>
          )
        ) : preview ? (
          <div className="space-y-4">
            {/* Top summary bar: mode badges & irregular table switch */}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <ToneBadge tone="accent" size="sm">
                  <SlidersHorizontal
                    className="mr-1 h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {preview.wash_mode === "ai"
                    ? t("kbLiving.wash.washModeAi")
                    : t("kbLiving.wash.washModeDeterministic")}
                </ToneBadge>
                <ToneBadge tone="neutral" size="sm">
                  {effectiveMode === "table"
                    ? t("kbLiving.wash.modeTable")
                    : effectiveMode === "summary_card"
                      ? t("kbLiving.wash.modeSummaryCard")
                      : t("kbLiving.wash.modeHandbook")}
                </ToneBadge>
                {preview.recommendation_reason && (
                  <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {preview.recommendation_reason}
                  </span>
                )}
              </div>

              {tablePlan && (
                <div className="flex items-center gap-1.5">
                  {effectiveMode === "table" ? (
                    <ToneButton
                      type="button"
                      variant="secondary"
                      size="xs"
                      loading={loading}
                      onClick={() => handleSwitchMode("summary_card")}
                    >
                      <BookOpen
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("kbLiving.wash.switchToSummaryCard")}
                    </ToneButton>
                  ) : (
                    <ToneButton
                      type="button"
                      variant="secondary"
                      size="xs"
                      loading={loading}
                      onClick={() => handleSwitchMode("table")}
                    >
                      <FileSpreadsheet
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("kbLiving.wash.switchToTable")}
                    </ToneButton>
                  )}
                </div>
              )}
            </div>

            {/* Irregular spreadsheet alert */}
            {isIrregularTable && (
              <ToneAlert tone="warning" data-slot="wash-irregular-alert">
                {tablePlan?.irregular_reason || t("kbLiving.wash.irregularHint")}
              </ToneAlert>
            )}

            {/* Numeric zero-tampering audit badge for markdown / summary_card */}
            {effectiveMode !== "table" && numericAudit && (
              <div
                data-slot="wash-numeric-audit"
                className={
                  numericAudit.passed
                    ? "flex flex-wrap items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-success-border)] bg-[var(--tone-success-soft)] px-3.5 py-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-success-ink)]"
                    : "space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-warning-border)] bg-[var(--tone-warning-soft)] px-3.5 py-2.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]"
                }
              >
                <div className="flex items-center gap-1.5 font-medium">
                  {numericAudit.passed ? (
                    <CheckCircle2
                      className="h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : (
                    <AlertTriangle
                      className="h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <span>
                    {numericAudit.passed
                      ? t("kbLiving.wash.numericPassed", {
                          count: numericAudit.source_token_count,
                        })
                      : t("kbLiving.wash.numericWarning")}
                  </span>
                </div>
                {!numericAudit.passed && (
                  <div className="space-y-1 pl-5">
                    {numericAudit.unmatched_tokens.length > 0 && (
                      <div>
                        {t("kbLiving.wash.numericUnmatched", {
                          tokens: numericAudit.unmatched_tokens.join("、"),
                        })}
                      </div>
                    )}
                    {numericAudit.added_tokens.length > 0 && (
                      <div>
                        {t("kbLiving.wash.numericAdded", {
                          tokens: numericAudit.added_tokens.join("、"),
                        })}
                      </div>
                    )}
                    {numericAudit.warnings.map((w, idx) => (
                      <div key={idx}>{w}</div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Target title & path */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <ToneLabel htmlFor="wash-target-title">
                  {t("kbLiving.wash.targetTitleLabel")}
                </ToneLabel>
                <ToneInput
                  id="wash-target-title"
                  size="sm"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                />
              </div>
              {effectiveMode !== "table" && (
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="wash-target-path">
                    {t("kbLiving.wash.targetPathLabel")}
                  </ToneLabel>
                  <ToneInput
                    id="wash-target-path"
                    size="sm"
                    value={targetPathDraft}
                    onChange={(e) => setTargetPathDraft(e.target.value)}
                    className="font-mono"
                  />
                </div>
              )}
              {effectiveMode === "table" && sheetOptions.length > 1 && (
                <div className="space-y-1.5">
                  <ToneLabel htmlFor="wash-sheet-select">
                    {t("kbLiving.wash.sheetSelectLabel")}
                  </ToneLabel>
                  <ToneSelect
                    id="wash-sheet-select"
                    size="sm"
                    value={requestedSheet || tablePlan?.sheet_name || sheetOptions[0]?.value || ""}
                    options={sheetOptions}
                    onValueChange={setRequestedSheet}
                    aria-label={t("kbLiving.wash.sheetSelectLabel")}
                  />
                </div>
              )}
            </div>

            {/* Body: Table Wash Plan vs Markdown Handbook Preview */}
            {effectiveMode === "table" && tablePlan ? (
              <div data-slot="wash-table-plan" className="space-y-4">
                <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  <ToneBadge tone="neutral" size="sm" className="tone-tabular">
                    {t("kbLiving.wash.rowsEstimate", { count: tablePlan.total_rows_estimate })}
                  </ToneBadge>
                  {tablePlan.skip_rows.length > 0 && (
                    <ToneBadge tone="info" size="sm">
                      {t("kbLiving.wash.skippedRowsHint", {
                        rows: tablePlan.skip_rows.map((r) => r + 1).join(", "),
                      })}
                    </ToneBadge>
                  )}
                  {tablePlan.exclude_summary_rows && (
                    <ToneBadge tone="info" size="sm">
                      {t("kbLiving.wash.summaryExcludedHint")}
                    </ToneBadge>
                  )}
                </div>

                {/* Columns & inferred types */}
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("kbLiving.wash.columnsTitle", { count: tablePlan.columns.length })}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {tablePlan.columns.map((col) => (
                      <div
                        key={col.key}
                        className="inline-flex items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[length:var(--tone-text-xs)]"
                      >
                        <span className="font-medium text-[var(--tone-ink)]">{col.name}</span>
                        <ToneBadge tone="neutral" size="sm">
                          {t(resolveFieldTypeKey(col.field_type))}
                        </ToneBadge>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Before vs After 5-row comparison */}
                <div className="grid gap-3 lg:grid-cols-2">
                  <div className="min-w-0 space-y-1.5">
                    <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
                      {t("kbLiving.wash.previewBefore")}
                    </div>
                    <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                      <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
                        <tbody>
                          {sampleBefore.map((row, rowIdx) => (
                            <tr
                              key={rowIdx}
                              className="border-b border-[var(--tone-border-subtle)] last:border-b-0"
                            >
                              <td className="tone-tabular w-8 bg-[var(--tone-bg-surface)] px-2 py-1.5 text-[var(--tone-ink-faint)]">
                                {rowIdx + 1}
                              </td>
                              {row.map((cell, cellIdx) => (
                                <td
                                  key={cellIdx}
                                  className="max-w-[140px] truncate px-2 py-1.5 text-[var(--tone-ink-secondary)]"
                                >
                                  {cell || "—"}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="min-w-0 space-y-1.5" data-slot="wash-table-after">
                    <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      {t("kbLiving.wash.previewAfter")}
                    </div>
                    <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
                      <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
                        <thead>
                          <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
                            {tablePlan.columns.map((col) => (
                              <th
                                key={col.key}
                                className="whitespace-nowrap px-2.5 py-1.5 font-semibold text-[var(--tone-ink)]"
                              >
                                {col.name}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sampleAfter.map((row, rowIdx) => (
                            <tr
                              key={rowIdx}
                              className="border-b border-[var(--tone-border-subtle)] last:border-b-0"
                            >
                              {tablePlan.columns.map((col) => (
                                <td
                                  key={col.key}
                                  className="tone-tabular max-w-[140px] truncate px-2.5 py-1.5 text-[var(--tone-ink)]"
                                >
                                  {formatCellValue(row[col.key] ?? row[col.name])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div data-slot="wash-markdown-preview" className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <ToneSegmentedControl
                    size="sm"
                    options={mdTabOptions}
                    value={mdTab}
                    onChange={setMdTab}
                    aria-label={t("kbLiving.wash.previewTab")}
                  />
                  <ToneCheckbox
                    size="sm"
                    checked={submitAsProposal}
                    onCheckedChange={setSubmitAsProposal}
                    label={t("kbLiving.wash.submitAsProposal")}
                    locale={toneLocale}
                  />
                </div>
                {mdTab === "preview" ? (
                  <div className="max-h-[320px] overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
                    <SafeMarkdown content={markdownDraft} onNavigateUri={onNavigateUri} />
                  </div>
                ) : (
                  <ToneTextarea
                    rows={12}
                    value={markdownDraft}
                    onChange={(e) => setMarkdownDraft(e.target.value)}
                    aria-label={t("kbLiving.wash.editTab")}
                    className="font-mono! text-[length:var(--tone-text-xs)]"
                  />
                )}
              </div>
            )}
          </div>
        ) : null}
      </div>
    </ToneDialog>
  );
}
