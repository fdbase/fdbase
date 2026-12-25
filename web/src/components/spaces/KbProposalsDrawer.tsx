import {
  AlertTriangle,
  Check,
  CheckCheck,
  ClipboardCheck,
  FileText,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import {
  apiKbLiving,
  type EvidenceRef,
  type KBProposal,
  type ProposalRiskLevel,
  type ProposalStatus,
} from "@/lib/api-kb-living";
import { isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { SafeMarkdown } from "@/lib/markdown";
import { isImeComposing } from "@/lib/tone-runtime";
import {
  extractParentFolderPath,
  extractRelPathFromEvidence,
  isHighRiskProposal,
  parseUnifiedDiffToHunks,
} from "./living-kb-p1-utils";

const LazyToneDiffViewer = lazy(() =>
  import("@/components/tone/diff-viewer").then((m) => ({ default: m.ToneDiffViewer })),
);

const EMPTY_PROPOSALS: KBProposal[] = [];

export interface KbProposalsDrawerProps {
  open: boolean;
  spaceSlug: string;
  onClose: () => void;
  onOpenSourceFile?: (relPath: string, opts?: { page?: number; sheet?: string }) => void;
  onProposalApplied?: (proposal: KBProposal) => void;
  onBatchApplied?: (succeededCount: number) => void;
  onPendingCountChange?: (count: number) => void;
}

type StatusFilter = "pending" | "conflict" | "quarantined" | "all";

function resolveTriggerLabelKey(source: string): TranslationKey {
  const s = (source ?? "").toLowerCase();
  if (
    s.includes("manual") ||
    s.includes("capture") ||
    s.includes("conflict") ||
    s.includes("user")
  ) {
    return "kbLiving.proposals.triggerTeammate";
  }
  if (s.includes("review") || s.includes("sla") || s.includes("renew")) {
    return "kbLiving.proposals.triggerSla";
  }
  return "kbLiving.proposals.triggerAi";
}

function resolveRiskBadge(risk: ProposalRiskLevel): {
  tone: ToneBadgeTone;
  key: TranslationKey;
} {
  switch (risk) {
    case "critical":
      return { tone: "destructive", key: "kbLiving.proposals.riskCritical" };
    case "high":
      return { tone: "warning", key: "kbLiving.proposals.riskHigh" };
    case "medium":
      return { tone: "info", key: "kbLiving.proposals.riskMedium" };
    default:
      return { tone: "neutral", key: "kbLiving.proposals.riskLow" };
  }
}

function resolveStatusBadge(status: ProposalStatus): {
  tone: ToneBadgeTone;
  key: TranslationKey;
} {
  switch (status) {
    case "applied":
      return { tone: "success", key: "kbLiving.proposals.statusApplied" };
    case "approved":
      return { tone: "success", key: "kbLiving.proposals.statusApproved" };
    case "rejected":
      return { tone: "neutral", key: "kbLiving.proposals.statusRejected" };
    case "conflict":
      return { tone: "warning", key: "kbLiving.proposals.statusConflict" };
    case "quarantined":
      return { tone: "destructive", key: "kbLiving.proposals.statusQuarantined" };
    case "expired":
      return { tone: "neutral", key: "kbLiving.proposals.statusExpired" };
    case "superseded":
      return { tone: "neutral", key: "kbLiving.proposals.statusSuperseded" };
    default:
      return { tone: "accent", key: "kbLiving.proposals.statusPending" };
  }
}

function formatTargetDisplay(relPath: string, topicHomeLabel: string): string {
  const clean = (relPath ?? "").replace(/^\/+/, "");
  if (!clean || clean.toLowerCase() === "readme.md") return topicHomeLabel;
  if (clean.toLowerCase().endsWith("/readme.md")) {
    const dir = clean.slice(0, -"/readme.md".length);
    return `${dir} · ${topicHomeLabel}`;
  }
  return clean.replace(/\.(md|markdown)$/i, "") || clean;
}

export function KbProposalsDrawer({
  open,
  spaceSlug,
  onClose,
  onOpenSourceFile,
  onProposalApplied,
  onBatchApplied,
  onPendingCountChange,
}: KbProposalsDrawerProps) {
  const { t, toneLocale } = useI18n();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("pending");
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [batchSelectedIds, setBatchSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [batchSubmitting, setBatchSubmitting] = useState(false);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [fetchState, setFetchState] = useState<{
    key: string;
    proposals: KBProposal[];
    pendingCount: number;
    quarantinedCount: number;
    error: string | null;
  }>({ key: "", proposals: [], pendingCount: 0, quarantinedCount: 0, error: null });

  const requestKey = open && spaceSlug ? `${spaceSlug}:${statusFilter}:${reloadTick}` : "";
  const isSameScope = fetchState.key.startsWith(`${spaceSlug}:${statusFilter}:`);
  const proposals = isSameScope ? fetchState.proposals : EMPTY_PROPOSALS;
  const loading = Boolean(requestKey) && fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    if (!requestKey || !spaceSlug) return;
    let active = true;
    const ctrl = new AbortController();

    apiKbLiving
      .listProposals(
        spaceSlug,
        { status: statusFilter === "all" ? "" : statusFilter, limit: 50 },
        { signal: ctrl.signal },
      )
      .then((res) => {
        if (!active) return;
        setFetchState({
          key: requestKey,
          proposals: res.proposals,
          pendingCount: res.pending_count,
          quarantinedCount: res.quarantined_count,
          error: null,
        });
        onPendingCountChange?.(res.pending_count);
        setBatchSelectedIds(new Set());
        setSelectedId((prev) => {
          if (prev && res.proposals.some((item) => item.id === prev)) return prev;
          return res.proposals[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setFetchState((prev) => ({
          ...prev,
          key: requestKey,
          error: formatHumanError(err, t, "kbLiving.proposals.loadFailed").message,
        }));
      });

    return () => {
      active = false;
      ctrl.abort();
    };
  }, [onPendingCountChange, requestKey, spaceSlug, statusFilter, t]);

  const activeProposal = useMemo(
    () => proposals.find((item) => item.id === selectedId) ?? proposals[0] ?? null,
    [proposals, selectedId],
  );

  const batchEligibleProposals = useMemo(
    () =>
      proposals.filter((item) => item.status === "pending" && !isHighRiskProposal(item.risk_level)),
    [proposals],
  );

  const hasHighRiskPending = useMemo(
    () =>
      proposals.some((item) => item.status === "pending" && isHighRiskProposal(item.risk_level)),
    [proposals],
  );

  const activeUnifiedDiff = activeProposal?.unified_diff ?? "";
  const activeDiffHunks = useMemo(
    () => (activeUnifiedDiff ? parseUnifiedDiffToHunks(activeUnifiedDiff) : []),
    [activeUnifiedDiff],
  );

  const filterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<StatusFilter>>>(
    () => [
      { value: "pending", label: t("kbLiving.proposals.filterPending") },
      { value: "conflict", label: t("kbLiving.proposals.filterConflict") },
      { value: "quarantined", label: t("kbLiving.proposals.filterQuarantined") },
      { value: "all", label: t("kbLiving.proposals.filterAll") },
    ],
    [t],
  );

  const toggleBatchId = useCallback((id: string, checked: boolean) => {
    setBatchSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const toggleAllEligible = useCallback(
    (checked: boolean) => {
      if (!checked) {
        setBatchSelectedIds(new Set());
        return;
      }
      setBatchSelectedIds(new Set(batchEligibleProposals.map((item) => item.id)));
    },
    [batchEligibleProposals],
  );

  const handleDecide = async (proposal: KBProposal, decision: "approved" | "rejected") => {
    if (decidingId || batchSubmitting) return;
    setDecidingId(proposal.id);
    try {
      const res = await apiKbLiving.decideProposal(spaceSlug, proposal.id, { decision });
      if (res.conflict || res.proposal.status === "conflict") {
        toneToast.warning(t("kbLiving.proposals.conflictTitle"));
        setFetchState((prev) => ({
          ...prev,
          proposals: prev.proposals.map((item) => (item.id === proposal.id ? res.proposal : item)),
        }));
      } else {
        if (decision === "approved") {
          toneToast.success(t("kbLiving.proposals.appliedToast"));
          onProposalApplied?.(res.proposal);
        } else {
          toneToast.info(t("kbLiving.proposals.rejectedToast"));
        }
        setReloadTick((n) => n + 1);
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.proposals.decideFailed").message);
    } finally {
      setDecidingId(null);
    }
  };

  const handleBatchApprove = async () => {
    const ids = batchEligibleProposals
      .filter((item) => batchSelectedIds.has(item.id))
      .map((item) => item.id);
    if (ids.length === 0 || batchSubmitting || decidingId) return;
    setBatchSubmitting(true);
    try {
      const res = await apiKbLiving.batchDecideProposals(spaceSlug, {
        proposal_ids: ids,
        decision: "approved",
      });
      if (res.failed > 0) {
        toneToast.warning(
          t("kbLiving.proposals.batchPartialToast", {
            succeeded: res.succeeded,
            failed: res.failed,
          }),
        );
      } else {
        toneToast.success(t("kbLiving.proposals.batchDoneToast", { succeeded: res.succeeded }));
      }
      if (res.succeeded > 0) {
        onBatchApplied?.(res.succeeded);
      }
      setBatchSelectedIds(new Set());
      setReloadTick((n) => n + 1);
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.proposals.decideFailed").message);
    } finally {
      setBatchSubmitting(false);
    }
  };

  const handleRegenerateConflict = async (proposal: KBProposal) => {
    if (regeneratingId) return;
    setRegeneratingId(proposal.id);
    try {
      await apiKbLiving.scanGardener(spaceSlug, {
        folder_path: extractParentFolderPath(proposal.target_rel_path),
        target_rel_path: proposal.target_rel_path,
      });
      toneToast.success(t("kbLiving.proposals.regeneratedToast"));
      setStatusFilter("pending");
      setReloadTick((n) => n + 1);
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.gardener.scanFailed").message);
    } finally {
      setRegeneratingId(null);
    }
  };

  const handleOpenEvidence = (ev: EvidenceRef) => {
    const relPath = extractRelPathFromEvidence(ev);
    if (!relPath || !onOpenSourceFile) return;
    onOpenSourceFile(relPath, { page: ev.page, sheet: ev.sheet });
    onClose();
  };

  // Hard red-team guardrail: plain Enter key must NEVER directly trigger live publish.
  const handleDrawerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(e) || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag !== "textarea") {
        e.preventDefault();
      }
    }
  };

  const allEligibleSelected =
    batchEligibleProposals.length > 0 &&
    batchEligibleProposals.every((item) => batchSelectedIds.has(item.id));
  const someEligibleSelected =
    !allEligibleSelected && batchEligibleProposals.some((item) => batchSelectedIds.has(item.id));
  const selectedEligibleCount = batchEligibleProposals.filter((item) =>
    batchSelectedIds.has(item.id),
  ).length;

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      title={t("kbLiving.proposals.title")}
      description={t("kbLiving.proposals.desc")}
      locale={toneLocale}
    >
      <div
        data-slot="kb-proposals-drawer"
        onKeyDown={handleDrawerKeyDown}
        className="min-w-0 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            size="sm"
            options={filterOptions}
            value={statusFilter}
            onChange={setStatusFilter}
            aria-label={t("kbLiving.proposals.title")}
          />
          <ToneButton
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("common.refresh")}
          </ToneButton>
        </div>

        {loading && proposals.length === 0 ? (
          <div className="space-y-3 py-2" data-slot="kb-proposals-loading">
            <ToneSkeleton className="h-16 w-full" rounded="md" />
            <ToneSkeleton variant="text" lines={5} />
          </div>
        ) : error && proposals.length === 0 ? (
          <ToneAlert
            tone="destructive"
            title={t("kbLiving.proposals.loadFailed")}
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
        ) : proposals.length === 0 ? (
          <ToneEmptyState compact title={t("kbLiving.proposals.empty")} />
        ) : (
          <div className="space-y-4">
            {batchEligibleProposals.length > 0 && (
              <div
                data-slot="kb-proposals-batch-bar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 py-2"
              >
                <ToneCheckbox
                  size="sm"
                  checked={
                    allEligibleSelected ? true : someEligibleSelected ? "indeterminate" : false
                  }
                  onCheckedChange={toggleAllEligible}
                  label={t("kbLiving.proposals.batchSelect")}
                  locale={toneLocale}
                />
                <ToneButton
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={selectedEligibleCount === 0 || decidingId !== null}
                  loading={batchSubmitting}
                  onKeyDown={(e) => {
                    if (isImeComposing(e) || e.nativeEvent.isComposing || e.keyCode === 229) {
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                  }}
                  onClick={() => void handleBatchApprove()}
                >
                  <CheckCheck
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("kbLiving.proposals.batchApprove", { count: selectedEligibleCount })}
                </ToneButton>
              </div>
            )}

            {hasHighRiskPending && (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("kbLiving.proposals.batchHighRiskHint")}
              </p>
            )}

            {/* Compact selector list */}
            <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
              {proposals.map((item) => {
                const isSelected = activeProposal?.id === item.id;
                const highRisk = isHighRiskProposal(item.risk_level);
                const riskInfo = resolveRiskBadge(item.risk_level);
                const statusInfo = resolveStatusBadge(item.status);
                const batchEligible = item.status === "pending" && !highRisk;

                return (
                  <div
                    key={item.id}
                    data-slot="kb-proposal-list-item"
                    className={
                      isSelected
                        ? "flex items-start gap-2.5 bg-[var(--tone-accent-soft)]/50 px-3 py-2.5"
                        : "flex items-start gap-2.5 px-3 py-2.5 transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
                    }
                  >
                    {item.status === "pending" && (
                      <div className="pt-0.5">
                        <ToneCheckbox
                          size="sm"
                          checked={batchEligible ? batchSelectedIds.has(item.id) : false}
                          disabled={!batchEligible}
                          aria-label={item.title}
                          onCheckedChange={(checked) => toggleBatchId(item.id, checked)}
                          locale={toneLocale}
                        />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className="tone-focus min-w-0 flex-1 cursor-pointer space-y-1 text-left"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {item.title ||
                            formatTargetDisplay(item.target_rel_path, t("kbLiving.topicHome"))}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          <ToneBadge tone={riskInfo.tone} size="sm">
                            {t(riskInfo.key)}
                          </ToneBadge>
                          {item.status !== "pending" && (
                            <ToneBadge tone={statusInfo.tone} size="sm">
                              {t(statusInfo.key)}
                            </ToneBadge>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        <span>{t(resolveTriggerLabelKey(item.trigger_source))}</span>
                        <span>·</span>
                        <span className="truncate">
                          {formatTargetDisplay(item.target_rel_path, t("kbLiving.topicHome"))}
                        </span>
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>

            {/* Active proposal 5-second review detail */}
            {activeProposal ? (
              <section
                data-slot="kb-proposal-detail"
                className="space-y-4 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
              >
                <div className="space-y-1.5 border-b border-[var(--tone-border-subtle)] pb-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToneBadge tone="neutral" size="sm">
                      <ClipboardCheck
                        className="mr-1 h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t(resolveTriggerLabelKey(activeProposal.trigger_source))}
                    </ToneBadge>
                    <ToneBadge tone={resolveRiskBadge(activeProposal.risk_level).tone} size="sm">
                      {t(resolveRiskBadge(activeProposal.risk_level).key)}
                    </ToneBadge>
                    <ToneBadge tone={resolveStatusBadge(activeProposal.status).tone} size="sm">
                      {t(resolveStatusBadge(activeProposal.status).key)}
                    </ToneBadge>
                  </div>
                  <h3 className="text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]">
                    {activeProposal.title ||
                      formatTargetDisplay(activeProposal.target_rel_path, t("kbLiving.topicHome"))}
                  </h3>
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {formatTargetDisplay(activeProposal.target_rel_path, t("kbLiving.topicHome"))}
                  </p>
                </div>

                {/* Conflict banner */}
                {activeProposal.status === "conflict" && (
                  <ToneAlert
                    tone="warning"
                    title={t("kbLiving.proposals.conflictTitle")}
                    data-slot="kb-proposal-conflict-alert"
                  >
                    <div className="space-y-2">
                      <p>
                        {activeProposal.conflict_reason || t("kbLiving.proposals.conflictDesc")}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <ToneButton
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={regeneratingId === activeProposal.id}
                          onClick={() => void handleRegenerateConflict(activeProposal)}
                        >
                          <RefreshCw
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("kbLiving.proposals.regenerate")}
                        </ToneButton>
                        <ToneButton
                          type="button"
                          variant="secondary"
                          size="sm"
                          loading={decidingId === activeProposal.id}
                          onClick={() => void handleDecide(activeProposal, "rejected")}
                        >
                          {t("kbLiving.proposals.ignore")}
                        </ToneButton>
                      </div>
                    </div>
                  </ToneAlert>
                )}

                {/* Quarantined safety banner */}
                {activeProposal.status === "quarantined" && (
                  <ToneAlert tone="destructive" title={t("kbLiving.proposals.quarantinedTitle")}>
                    <div className="space-y-1.5">
                      <p>{t("kbLiving.proposals.quarantinedDesc")}</p>
                      {activeProposal.security_alerts &&
                        activeProposal.security_alerts.length > 0 && (
                          <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--tone-text-xs)]">
                            {activeProposal.security_alerts.map((alertText, idx) => (
                              <li key={idx}>{alertText}</li>
                            ))}
                          </ul>
                        )}
                    </div>
                  </ToneAlert>
                )}

                {/* L0 First-screen mandatory: 1-3 plain-language core change summary points */}
                <div
                  data-slot="kb-proposal-summary-points"
                  className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3.5 py-3"
                >
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                    {t("kbLiving.proposals.summaryTitle")}
                  </div>
                  {activeProposal.summary_points && activeProposal.summary_points.length > 0 ? (
                    <ol className="space-y-1.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink)]">
                      {activeProposal.summary_points.slice(0, 3).map((point, idx) => (
                        <li key={idx} className="flex items-start gap-2">
                          <span className="tone-tabular mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--tone-accent-soft)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-accent-ink)]">
                            {idx + 1}
                          </span>
                          <span className="min-w-0 flex-1">{point}</span>
                        </li>
                      ))}
                    </ol>
                  ) : (
                    <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                      {activeProposal.rationale || t("kbLiving.proposals.noDiffFallback")}
                    </p>
                  )}
                </div>

                {/* Clickable source citations */}
                {activeProposal.evidence_uris && activeProposal.evidence_uris.length > 0 && (
                  <div data-slot="kb-proposal-evidence" className="space-y-2">
                    <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                      {t("kbLiving.proposals.sourceOriginTitle")}
                    </div>
                    <div className="space-y-1.5">
                      {activeProposal.evidence_uris.map((ev, idx) => {
                        const relPath = extractRelPathFromEvidence(ev);
                        const fallbackUri =
                          ev.uri && !ev.uri.trim().toLowerCase().startsWith("fdb://") ? ev.uri : "";
                        const label =
                          ev.title ||
                          relPath ||
                          fallbackUri ||
                          t("kbLiving.proposals.sourceOriginTitle");
                        return (
                          <button
                            key={`${ev.uri}-${idx}`}
                            type="button"
                            disabled={!relPath || !onOpenSourceFile}
                            onClick={() => handleOpenEvidence(ev)}
                            className="tone-focus flex w-full cursor-pointer items-start justify-between gap-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2 text-left transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] disabled:cursor-default disabled:opacity-80"
                          >
                            <div className="flex min-w-0 items-start gap-2">
                              <FileText
                                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                                    {label}
                                  </span>
                                  {typeof ev.page === "number" && ev.page > 0 && (
                                    <ToneBadge tone="neutral" size="sm" className="tone-tabular">
                                      {t("kbLiving.proposals.pageHint", { page: ev.page })}
                                    </ToneBadge>
                                  )}
                                  {ev.sheet && (
                                    <ToneBadge tone="neutral" size="sm">
                                      {t("kbLiving.proposals.sheetHint", { sheet: ev.sheet })}
                                    </ToneBadge>
                                  )}
                                </div>
                                {ev.excerpt && (
                                  <p className="line-clamp-2 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                                    {ev.excerpt}
                                  </p>
                                )}
                              </div>
                            </div>
                            {relPath && onOpenSourceFile && (
                              <span className="shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent)]">
                                {t("kbLiving.proposals.openSource")}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Exact text diff / proposed content */}
                <div data-slot="kb-proposal-diff-section" className="space-y-2">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("kbLiving.proposals.viewDiffTitle")}
                  </div>
                  {activeDiffHunks.length > 0 ? (
                    <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
                      <LazyToneDiffViewer
                        filename={formatTargetDisplay(
                          activeProposal.target_rel_path,
                          t("kbLiving.topicHome"),
                        )}
                        hunks={activeDiffHunks}
                        defaultViewMode="unified"
                        locale={toneLocale}
                        className="max-h-[300px] overflow-y-auto"
                      />
                    </Suspense>
                  ) : activeProposal.proposed_content ? (
                    <div className="max-h-[280px] overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3 text-[length:var(--tone-text-sm)]">
                      <SafeMarkdown content={activeProposal.proposed_content} />
                    </div>
                  ) : (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {t("kbLiving.proposals.noDiffFallback")}
                    </p>
                  )}
                </div>

                {/* Clear large mouse-driven action buttons (plain Enter is explicitly blocked) */}
                {activeProposal.status === "pending" && (
                  <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
                    {isHighRiskProposal(activeProposal.risk_level) && (
                      <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-warning-ink)]">
                        <AlertTriangle
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span>{t("kbLiving.proposals.batchHighRiskHint")}</span>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <ToneButton
                        type="button"
                        variant="primary"
                        size="md"
                        loading={decidingId === activeProposal.id}
                        disabled={batchSubmitting || decidingId !== null}
                        onKeyDown={(e) => {
                          if (isImeComposing(e) || e.nativeEvent.isComposing || e.keyCode === 229) {
                            return;
                          }
                          if (e.key === "Enter") {
                            e.preventDefault();
                            e.stopPropagation();
                          }
                        }}
                        onClick={() => void handleDecide(activeProposal, "approved")}
                      >
                        <Check
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("kbLiving.proposals.applyAndPublish")}
                      </ToneButton>
                      <ToneButton
                        type="button"
                        variant="secondary"
                        size="md"
                        disabled={batchSubmitting || decidingId !== null}
                        onClick={() => void handleDecide(activeProposal, "rejected")}
                      >
                        <X className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        {t("kbLiving.proposals.ignore")}
                      </ToneButton>
                    </div>
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {t("kbLiving.proposals.enterGuardHint")}
                    </p>
                  </div>
                )}

                {activeProposal.status === "quarantined" && (
                  <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-3">
                    <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]">
                      <ShieldAlert
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("kbLiving.proposals.statusQuarantined")}
                    </span>
                    <ToneButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      loading={decidingId === activeProposal.id}
                      onClick={() => void handleDecide(activeProposal, "rejected")}
                    >
                      {t("kbLiving.proposals.ignore")}
                    </ToneButton>
                  </div>
                )}
              </section>
            ) : (
              <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("kbLiving.proposals.selectItemHint")}
              </p>
            )}
          </div>
        )}
      </div>
    </ToneSheet>
  );
}
