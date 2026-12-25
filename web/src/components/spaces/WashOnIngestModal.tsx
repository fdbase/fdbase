import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  FileSpreadsheet,
  SlidersHorizontal,
  Table2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog, ToneDialogAction } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type ProposalStatus,
  type WashCommitResponse,
  type WashPreviewResponse,
  type WashRecommendedMode,
  type WashTargetMode,
} from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { formatSecurityAlertText } from "./living-kb-p1-utils";
import {
  deriveWashTargetPath,
  formatWashIrregularReason,
  formatWashRecommendationReason,
} from "./wash-format";
import { WashMarkdownPreview } from "./WashMarkdownPreview";
import { WashTablePlanPreview } from "./WashTablePlanPreview";

export interface WashOnIngestModalProps {
  open: boolean;
  spaceSlug: string;
  relPath: string | null;
  onClose: () => void;
  onOpenHandbook?: (relPath: string) => void;
  onOpenProposals?: (opts?: { statusFilter?: ProposalStatus; proposalId?: string }) => void;
  onNavigateUri?: FdbNavigateHandler;
  onCommitted?: (res: WashCommitResponse) => void;
}

const COMMIT_STAGE_KEYS: ReadonlyArray<TranslationKey> = [
  "kbLiving.wash.stageExtract",
  "kbLiving.wash.stageRefine",
  "kbLiving.wash.stageArchive",
];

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
  const [targetPathTouched, setTargetPathTouched] = useState(false);
  const [markdownDraft, setMarkdownDraft] = useState("");
  const [mdTab, setMdTab] = useState<"preview" | "edit">("preview");
  const [submitAsProposal, setSubmitAsProposal] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitStage, setCommitStage] = useState(0);
  const [commitResult, setCommitResult] = useState<WashCommitResponse | null>(null);
  const commitCtrlRef = useRef<AbortController | null>(null);

  const requestKey =
    open && spaceSlug && relPath
      ? `${spaceSlug}:${relPath}:${requestedMode}:${requestedSheet}:${reloadTick}`
      : "";
  const isSameFile = Boolean(relPath) && fetchState.key.startsWith(`${spaceSlug}:${relPath}:`);
  const preview = isSameFile ? fetchState.data : null;
  const loading = Boolean(requestKey) && fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    return () => {
      commitCtrlRef.current?.abort();
      commitCtrlRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!committing) return;
    const t1 = window.setTimeout(() => setCommitStage(1), 900);
    const t2 = window.setTimeout(() => setCommitStage(2), 2400);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [committing]);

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
        setTargetPathTouched(false);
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

  const handleCommit = async () => {
    if (!preview || !relPath || committing) return;
    commitCtrlRef.current?.abort();
    const ctrl = new AbortController();
    commitCtrlRef.current = ctrl;
    setCommitStage(0);
    setCommitting(true);
    try {
      const res = await apiKbLiving.washCommit(
        spaceSlug,
        {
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
        },
        { signal: ctrl.signal },
      );
      if (ctrl.signal.aborted) return;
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
      if (isAbortError(err) || ctrl.signal.aborted) {
        toneToast.info(t("kbLiving.wash.commitCancelled"));
      } else {
        toneToast.error(formatHumanError(err, t, "kbLiving.wash.commitFailed").message);
      }
    } finally {
      if (commitCtrlRef.current === ctrl) {
        commitCtrlRef.current = null;
      }
      setCommitStage(0);
      setCommitting(false);
    }
  };

  const handleCancelCommit = () => {
    if (!committing) {
      onClose();
      return;
    }
    commitCtrlRef.current?.abort();
  };

  const handleSwitchMode = (nextMode: WashRecommendedMode) => {
    if (committing) return;
    setRequestedMode(nextMode);
  };

  const numericAudit = preview?.markdown_preview?.numeric_audit;
  const tablePlan = preview?.table_plan;
  const formattedIrregularReason = tablePlan
    ? formatWashIrregularReason(
        tablePlan.irregular_reason,
        tablePlan.merged_cell_count,
        t,
        toneLocale,
      )
    : "";
  const isIrregularTable = Boolean(
    tablePlan &&
    formattedIrregularReason &&
    (Boolean(tablePlan.irregular_reason?.trim()) || tablePlan.merged_cell_count > 0),
  );
  const formattedReason = preview
    ? formatWashRecommendationReason(preview.recommendation_reason, preview, t, toneLocale)
    : "";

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
                  const proposal = commitResult.proposal!;
                  onClose();
                  onOpenProposals({
                    statusFilter: proposal.status === "quarantined" ? "quarantined" : "pending",
                    proposalId: proposal.id,
                  });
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
            <ToneDialogAction variant="ghost" onClick={handleCancelCommit}>
              {committing ? t("kbLiving.wash.cancelCommit") : t("common.cancel")}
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
            data-slot="wash-load-error"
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
                        <li key={idx}>{formatSecurityAlertText(alertText, t, toneLocale)}</li>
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
            {/* Non-blocking top error banner when switching sheet/mode fails while keeping previous preview */}
            {error && (
              <ToneAlert
                tone="destructive"
                title={t("kbLiving.wash.previewRefreshFailed")}
                data-slot="wash-refresh-error"
                action={
                  <ToneButton
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={committing}
                    onClick={() => setReloadTick((n) => n + 1)}
                  >
                    {t("common.refresh")}
                  </ToneButton>
                }
              >
                {error}
              </ToneAlert>
            )}

            {/* Staged commit progress banner */}
            {committing && (
              <div
                data-slot="wash-commit-progress"
                role="status"
                aria-live="polite"
                className="space-y-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-3"
              >
                <div className="flex items-center gap-2 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                  <ToneSpinner size="sm" />
                  <span>{t("kbLiving.wash.committingTitle")}</span>
                </div>
                <ol className="flex flex-wrap items-center gap-3 text-[length:var(--tone-text-xs)]">
                  {COMMIT_STAGE_KEYS.map((stageKey, idx) => {
                    const isDone = idx < commitStage;
                    const isActive = idx === commitStage;
                    return (
                      <li
                        key={stageKey}
                        className={
                          isDone
                            ? "inline-flex items-center gap-1.5 text-[var(--tone-success-ink)]"
                            : isActive
                              ? "inline-flex items-center gap-1.5 font-medium text-[var(--tone-ink)]"
                              : "inline-flex items-center gap-1.5 text-[var(--tone-ink-faint)]"
                        }
                      >
                        {isDone ? (
                          <CheckCircle2
                            className="h-3.5 w-3.5 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <span className="tone-tabular inline-flex h-4 w-4 items-center justify-center rounded-full border border-current text-[length:var(--tone-text-xs)]">
                            {idx + 1}
                          </span>
                        )}
                        <span>{t(stageKey)}</span>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}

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
                {formattedReason && (
                  <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {formattedReason}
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
                      disabled={committing}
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
                      disabled={committing}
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
                {formattedIrregularReason}
              </ToneAlert>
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
                  disabled={committing}
                  value={titleDraft}
                  onChange={(e) => {
                    const nextTitle = e.target.value;
                    setTitleDraft(nextTitle);
                    if (!targetPathTouched && effectiveMode !== "table") {
                      const basePath = preview?.suggested_target_path || targetPathDraft;
                      setTargetPathDraft(deriveWashTargetPath(nextTitle, basePath));
                    }
                  }}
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
                    disabled={committing}
                    value={targetPathDraft}
                    onChange={(e) => {
                      setTargetPathTouched(true);
                      setTargetPathDraft(e.target.value);
                    }}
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
                    disabled={committing}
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
              <WashTablePlanPreview tablePlan={tablePlan} />
            ) : (
              <WashMarkdownPreview
                numericAudit={numericAudit}
                mdTab={mdTab}
                onChangeMdTab={setMdTab}
                markdownDraft={markdownDraft}
                onChangeMarkdownDraft={setMarkdownDraft}
                submitAsProposal={submitAsProposal}
                onChangeSubmitAsProposal={setSubmitAsProposal}
                disabled={committing}
                onNavigateUri={onNavigateUri}
              />
            )}
          </div>
        ) : null}
      </div>
    </ToneDialog>
  );
}
