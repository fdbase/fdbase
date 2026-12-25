import { ChevronLeft, RefreshCw, Table2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import type { ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { ApprovalsShieldIllustration } from "@/components/visuals/WorkspaceIllustrations";
import {
  apiGovOps,
  type ApprovalCountsSummary,
  type EnrichedApprovalItem,
  type StagedBatchInboxItem,
} from "@/lib/api-gov-ops";
import { apiOps } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing, isToneEditableTarget } from "@/lib/tone-runtime";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { ImpactSummaryResponse, SpaceSummary } from "@/types";

import { ApprovalDetailPane } from "./approvals/ApprovalDetailPane";
import {
  ApprovalsDialogsAndBar,
  type PendingConfirmAction,
} from "./approvals/ApprovalsDialogsAndBar";
import {
  ApprovalsFilterBar,
  type ApprovalRiskFilter,
  type ApprovalSortMode,
  type ApprovalStatusFilter,
} from "./approvals/ApprovalsFilterBar";
import {
  ApprovalsQueueColumn,
  ApprovalsStagedBatchesStrip,
} from "./approvals/ApprovalsQueueColumn";
import {
  extractApprovalDiffEntries,
  formatApprovalKind,
  isBatchSelectable,
  isHighRiskTier,
  resolveApprovalRisk,
} from "./approvals/approval-utils";

export interface ApprovalsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug?: string;
  currentUserId?: string;
  onApprovalsChanged?: () => void;
  onGoToTables?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

const EMPTY_COUNTS: ApprovalCountsSummary = {
  pending: 0,
  approved: 0,
  rejected: 0,
  expired: 0,
  cancelled: 0,
  total: 0,
  expiring_soon: 0,
  overdue: 0,
};

export function ApprovalsView({
  spaces,
  selectedSpaceSlug,
  currentUserId,
  onApprovalsChanged,
  onGoToTables,
  onNavigateUri,
  initialTargetId,
}: ApprovalsViewProps) {
  const { locale, t } = useI18n();
  const isZhLocale = locale === "zh-CN";

  const [statusFilter, setStatusFilter] = useState<ApprovalStatusFilter>(
    initialTargetId ? "all" : "pending",
  );
  const [spaceFilter, setSpaceFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<string>("all");
  const [riskFilter, setRiskFilter] = useState<ApprovalRiskFilter>("all");
  const [sortMode, setSortMode] = useState<ApprovalSortMode>("sla_asc");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [limit, setLimit] = useState(50);

  const [items, setItems] = useState<EnrichedApprovalItem[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<ApprovalCountsSummary>(EMPTY_COUNTS);
  const [canDecide, setCanDecide] = useState(true);
  const [stagedBatches, setStagedBatches] = useState<StagedBatchInboxItem[]>([]);
  const [impact, setImpact] = useState<ImpactSummaryResponse>({
    docs_processed: 0,
    exceptions_blocked: 0,
    approvals_decided: 0,
    estimated_hours_saved: 0,
  });

  const [activeId, setActiveId] = useState<string | null>(initialTargetId ?? null);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);

  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const [notes, setNotes] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [decisionFeedback, setDecisionFeedback] = useState<{
    id: string;
    decision: "approved" | "rejected";
    status: ToneStatefulButtonStatus;
  } | null>(null);
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchNote, setBatchNote] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchFeedback, setBatchFeedback] = useState<{
    decision: "approved" | "rejected";
    status: ToneStatefulButtonStatus;
  } | null>(null);
  const [detailDirection, setDetailDirection] = useState<number>(1);
  const prevActiveIndexRef = useRef<number>(0);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const queryKey = `${statusFilter}\0${spaceFilter}\0${kindFilter}\0${riskFilter}\0${sortMode}\0${debouncedQuery}\0${limit}\0${refreshTick}`;
  const loading = loadedKey !== queryKey;

  const triggerReload = useCallback(() => {
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    Promise.all([
      apiGovOps.listApprovalsV2({
        status: statusFilter,
        spaceSlug: spaceFilter,
        kind: kindFilter,
        risk: riskFilter,
        q: debouncedQuery,
        sort: sortMode,
        limit,
        signal: controller.signal,
      }),
      apiGovOps.getApprovalInboxSummary(controller.signal).catch(() => null),
      api.getImpactSummary(7, { signal: controller.signal }).catch(() => null),
    ])
      .then(([listRes, inboxRes, impactRes]) => {
        if (!active) return;
        setItems(listRes.items);
        setTotal(listRes.total);
        setCounts(listRes.counts);
        setCanDecide(listRes.can_decide);
        if (inboxRes) setStagedBatches(inboxRes.staged_batches);
        if (impactRes) setImpact(impactRes);
        setSelectedIds(new Set());
        setError(null);

        setActiveId((prev) => {
          if (initialTargetId && listRes.items.some((x) => x.id === initialTargetId)) {
            return initialTargetId;
          }
          if (prev && listRes.items.some((x) => x.id === prev)) return prev;
          setMobileShowDetail(false);
          return listRes.items[0]?.id ?? null;
        });
        if (listRes.items.length === 0) {
          setMobileShowDetail(false);
        }
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, t, "humanError.unknown").message);
      })
      .finally(() => {
        if (active) setLoadedKey(queryKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    debouncedQuery,
    initialTargetId,
    kindFilter,
    limit,
    queryKey,
    riskFilter,
    sortMode,
    spaceFilter,
    statusFilter,
    t,
  ]);

  const activeItem = useMemo(
    () => items.find((x) => x.id === activeId) ?? items[0] ?? null,
    [activeId, items],
  );
  const activeIndex = useMemo(
    () => (activeItem ? items.findIndex((x) => x.id === activeItem.id) : -1),
    [activeItem, items],
  );
  const eligibleItems = useMemo(
    () => items.filter((it) => isBatchSelectable(it, canDecide)),
    [canDecide, items],
  );

  const resolveTitle = useCallback(
    (item: EnrichedApprovalItem) => {
      const ctx = item.context_summary ?? {};
      return (
        item.title ||
        (typeof ctx.title === "string" && ctx.title) ||
        (typeof ctx.summary === "string" && ctx.summary) ||
        formatApprovalKind(item.kind, isZhLocale)
      );
    },
    [isZhLocale],
  );

  const handleDecide = useCallback(
    async (item: EnrichedApprovalItem, decision: "approved" | "rejected") => {
      if (submittingId || batchBusy) return;
      setSubmittingId(item.id);
      setDecisionFeedback({ id: item.id, decision, status: "loading" });
      setError(null);
      const note = (notes[item.id] ?? "").trim();
      try {
        const updated = await api.decideApproval(item.id, { decision, note });
        setDecisionFeedback({ id: item.id, decision, status: "success" });
        setItems((prev) =>
          prev.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  status: (updated.status as EnrichedApprovalItem["status"]) || decision,
                  decision_note: updated.decision_note ?? note,
                  decided_at: updated.decided_at ?? new Date().toISOString(),
                  can_decide: false,
                  can_cancel: false,
                }
              : row,
          ),
        );
        setSelectedIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
        setNotes((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        toneToast.success(
          decision === "approved" ? t("approvals.toast.approved") : t("approvals.toast.rejected"),
        );
        setMobileShowDetail(false);
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setDecisionFeedback({ id: item.id, decision, status: "error" });
        if (err instanceof ApiError && err.status === 409) {
          toneToast.warning(t("approvals.toast.conflict"));
          setMobileShowDetail(false);
          triggerReload();
          onApprovalsChanged?.();
        } else {
          setError(formatHumanError(err, t, "humanError.unknown").message);
        }
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, notes, onApprovalsChanged, submittingId, t, triggerReload],
  );

  const requestDecide = useCallback(
    (item: EnrichedApprovalItem, decision: "approved" | "rejected") => {
      if (submittingId || batchBusy) return;
      const riskLevel = resolveApprovalRisk(item);
      if (isHighRiskTier(riskLevel)) {
        setConfirmAction({
          kind: "single",
          item,
          cardTitle: resolveTitle(item),
          riskLevel,
          decision,
        });
        return;
      }
      void handleDecide(item, decision);
    },
    [batchBusy, handleDecide, resolveTitle, submittingId],
  );

  const handleBatchDecide = useCallback(
    async (decision: "approved" | "rejected", explicitIds?: string[]) => {
      const ids = explicitIds ?? Array.from(selectedIds);
      if (ids.length === 0 || batchBusy) return;
      setBatchBusy(true);
      setBatchFeedback({ decision, status: "loading" });
      setError(null);
      try {
        const res = await apiOps.batchDecideApprovals({
          ids,
          decision,
          note: batchNote.trim() || undefined,
        });
        if (res.failed.length === 0) {
          setBatchFeedback({ decision, status: "success" });
          setSelectedIds(new Set());
          setBatchNote("");
          toneToast.success(t("approvals.toast.batchDone", { count: res.succeeded.length }));
        } else {
          setBatchFeedback({ decision, status: "error" });
          setSelectedIds(new Set(res.failed.map((f) => f.id)));
          const firstReason = res.failed[0]?.error;
          const sep = locale === "zh-CN" ? "：" : ": ";
          const msg = t("approvals.toast.batchPartial", {
            succeeded: res.succeeded.length,
            failed: res.failed.length,
            reason: firstReason ? `${sep}${firstReason}` : "",
          });
          toneToast.warning(msg);
          setError(msg);
        }
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setBatchFeedback({ decision, status: "error" });
        setError(formatHumanError(err, t, "humanError.unknown").message);
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, batchNote, locale, onApprovalsChanged, selectedIds, t],
  );

  const handleCancel = useCallback(
    async (item: EnrichedApprovalItem) => {
      if (submittingId || batchBusy) return;
      setSubmittingId(item.id);
      setError(null);
      try {
        await apiOps.cancelApproval(item.id);
        toneToast.success(t("approvals.toast.cancelled"));
        setMobileShowDetail(false);
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setError(formatHumanError(err, t, "humanError.unknown").message);
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, onApprovalsChanged, submittingId, t],
  );

  const handleConfirmPendingAction = useCallback(async () => {
    if (!confirmAction) return;
    const action = confirmAction;
    if (action.kind === "single") {
      await handleDecide(action.item, action.decision);
    } else if (action.kind === "batch") {
      await handleBatchDecide(action.decision, action.ids);
    } else {
      await handleCancel(action.item);
    }
    setConfirmAction(null);
  }, [confirmAction, handleBatchDecide, handleCancel, handleDecide]);

  // Keyboard triage: j/k navigate, a approve, r reject, space toggle batch select
  useEffect(() => {
    if (items.length === 0) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || isImeComposing(e)) return;
      if (isToneEditableTarget(e.target)) return;
      if (confirmAction || document.querySelector('[aria-modal="true"]')) return;

      const key = e.key.toLowerCase();
      if (key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        const nextIdx = Math.min(items.length - 1, Math.max(0, activeIndex + 1));
        const nextItem = items[nextIdx];
        if (nextItem) {
          setActiveId(nextItem.id);
          cardRefs.current[nextItem.id]?.scrollIntoView({ block: "nearest" });
        }
      } else if (key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        const prevIdx = Math.max(0, activeIndex - 1);
        const prevItem = items[prevIdx];
        if (prevItem) {
          setActiveId(prevItem.id);
          cardRefs.current[prevItem.id]?.scrollIntoView({ block: "nearest" });
        }
      } else if (key === "a" && activeItem && activeItem.status === "pending" && canDecide) {
        e.preventDefault();
        requestDecide(activeItem, "approved");
      } else if (key === "r" && activeItem && activeItem.status === "pending" && canDecide) {
        e.preventDefault();
        requestDecide(activeItem, "rejected");
      } else if (e.key === " " && activeItem && isBatchSelectable(activeItem, canDecide)) {
        e.preventDefault();
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(activeItem.id)) next.delete(activeItem.id);
          else next.add(activeItem.id);
          return next;
        });
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, activeItem, canDecide, confirmAction, items, requestDecide]);

  const confirmBusy = Boolean(submittingId || batchBusy);
  const slideDiffPreview = useMemo(() => {
    if (confirmAction?.kind !== "single") return [];
    return extractApprovalDiffEntries(confirmAction.item, isZhLocale).slice(0, 4);
  }, [confirmAction, isZhLocale]);

  const urgentCount = counts.expiring_soon + counts.overdue;

  return (
    <div className={toneCn("min-w-0 space-y-4 overflow-x-clip", selectedIds.size > 0 && "pb-24")}>
      <TonePageHeader
        title={t("approvals.title")}
        status={
          urgentCount > 0 ? (
            <ToneBadge tone="destructive" className="tone-tabular">
              {t("approvals.badge.dueSoon", { count: urgentCount })}
            </ToneBadge>
          ) : undefined
        }
        meta={
          impact.approvals_decided > 0
            ? t("approvals.meta.decided7d", { count: impact.approvals_decided })
            : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {eligibleItems.length > 1 && (
              <ToneButton
                variant="secondary"
                size="sm"
                className="tone-tabular"
                onClick={() => {
                  if (selectedIds.size === eligibleItems.length) {
                    setSelectedIds(new Set());
                  } else {
                    setSelectedIds(new Set(eligibleItems.map((i) => i.id)));
                  }
                }}
              >
                {selectedIds.size === eligibleItems.length
                  ? t("approvals.action.clearSelection")
                  : t("approvals.action.selectEligible", { count: eligibleItems.length })}
              </ToneButton>
            )}
            <ToneTooltip content={t("common.refresh")}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                loading={loading}
                aria-label={t("common.refresh")}
                className="tone-touch-target"
                onClick={triggerReload}
              >
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            </ToneTooltip>
          </div>
        }
      />

      <ApprovalsStagedBatchesStrip
        stagedBatches={stagedBatches}
        hiddenOnMobile={Boolean(mobileShowDetail && activeItem)}
        onNavigateUri={onNavigateUri}
        onGoToTables={onGoToTables}
      />

      <ApprovalsFilterBar
        spaces={spaces}
        counts={counts}
        statusFilter={statusFilter}
        onStatusFilterChange={(val) => {
          setStatusFilter(val);
          setLimit(50);
          setMobileShowDetail(false);
        }}
        searchInput={searchInput}
        onSearchInputChange={setSearchInput}
        spaceFilter={spaceFilter}
        onSpaceFilterChange={setSpaceFilter}
        kindFilter={kindFilter}
        onKindFilterChange={setKindFilter}
        riskFilter={riskFilter}
        onRiskFilterChange={setRiskFilter}
        sortMode={sortMode}
        onSortModeChange={setSortMode}
        hiddenOnMobile={Boolean(mobileShowDetail && activeItem)}
      />

      {error && (
        <ToneAlert
          tone="destructive"
          title={t("approvals.loadFailedTitle")}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={triggerReload}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Main Split Triage Workbench */}
      {loading && items.length === 0 ? (
        <div className="grid gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          <div className="space-y-2.5">
            {[0, 1, 2, 3].map((i) => (
              <ToneCard key={i} className="space-y-2.5 p-3.5">
                <ToneSkeleton className="h-4 w-3/4" />
                <ToneSkeleton className="h-3 w-1/2" />
              </ToneCard>
            ))}
          </div>
          <ToneCard className="hidden space-y-4 p-5 lg:block">
            <ToneSkeleton className="h-5 w-1/2" />
            <ToneSkeleton variant="text" lines={5} />
          </ToneCard>
        </div>
      ) : items.length === 0 ? (
        <div className="pt-6">
          <ToneEmptyState
            illustration={<ApprovalsShieldIllustration size="md" animated />}
            title={
              statusFilter === "pending"
                ? t("approvals.empty.pendingTitle")
                : t("approvals.empty.filteredTitle")
            }
            description={t("approvals.empty.desc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {(statusFilter !== "pending" ||
                  spaceFilter !== "all" ||
                  kindFilter !== "all" ||
                  riskFilter !== "all" ||
                  debouncedQuery !== "") && (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setStatusFilter("pending");
                      setSpaceFilter("all");
                      setKindFilter("all");
                      setRiskFilter("all");
                      setSearchInput("");
                    }}
                  >
                    {t("approvals.empty.resetFilters")}
                  </ToneButton>
                )}
                {onGoToTables && (
                  <ToneButton variant="secondary" size="sm" onClick={onGoToTables}>
                    <Table2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("approvals.goToTables")}
                  </ToneButton>
                )}
              </div>
            }
          />
        </div>
      ) : (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          <ApprovalsQueueColumn
            items={items}
            total={total}
            activeItemId={activeItem?.id ?? null}
            canDecide={canDecide}
            selectedIds={selectedIds}
            submittingId={submittingId}
            batchBusy={batchBusy}
            decisionFeedback={decisionFeedback}
            hiddenOnMobile={Boolean(mobileShowDetail && activeItem)}
            cardRefs={cardRefs}
            resolveTitle={resolveTitle}
            onSelectItem={(item, idx) => {
              setDetailDirection(idx >= prevActiveIndexRef.current ? 1 : -1);
              prevActiveIndexRef.current = idx;
              setActiveId(item.id);
              setMobileShowDetail(true);
            }}
            onToggleBatchSelect={(id, checked) => {
              setSelectedIds((prev) => {
                const next = new Set(prev);
                if (checked) next.add(id);
                else next.delete(id);
                return next;
              });
            }}
            onRequestDecide={requestDecide}
            onOpenMobileDetail={(id) => {
              setActiveId(id);
              setMobileShowDetail(true);
            }}
            onLoadMore={() => setLimit((prev) => Math.min(200, prev + 50))}
          />

          {/* Right Sticky Detail Workbench */}
          <div
            className={toneCn(
              "min-w-0 lg:sticky lg:top-4 lg:block",
              mobileShowDetail && activeItem ? "block" : "hidden",
            )}
          >
            {activeItem && (
              <>
                <div className="mb-3 flex items-center justify-between gap-2 lg:hidden">
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    className="-ml-2 min-h-[44px] gap-1.5 px-2.5 text-[var(--tone-ink)]"
                    onClick={() => setMobileShowDetail(false)}
                  >
                    <ChevronLeft
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>{t("approvals.action.backToQueue")}</span>
                  </ToneButton>
                </div>
                <ToneTransitionPanel
                  activeKey={activeItem.id}
                  direction={detailDirection}
                  spring="snappy"
                >
                  <ApprovalDetailPane
                    item={activeItem}
                    spaces={spaces}
                    locale={locale}
                    isZh={isZhLocale}
                    canDecide={canDecide}
                    noteValue={notes[activeItem.id] ?? ""}
                    onNoteChange={(val) => setNotes((prev) => ({ ...prev, [activeItem.id]: val }))}
                    submitting={submittingId === activeItem.id}
                    batchBusy={batchBusy}
                    onDecide={requestDecide}
                    onCancel={(it) =>
                      setConfirmAction({ kind: "cancel", item: it, cardTitle: resolveTitle(it) })
                    }
                    onNavigateUri={onNavigateUri}
                    onGoToTables={onGoToTables}
                    onOpenCollab={(spaceSlug, uri, title) =>
                      shellPluginRegistry.openResourceDrawer({
                        spaceSlug: spaceSlug || selectedSpaceSlug || spaces[0]?.slug || "org-all",
                        uri,
                        title,
                        currentUserId,
                        onNavigateUri,
                      })
                    }
                  />
                </ToneTransitionPanel>
              </>
            )}
          </div>
        </div>
      )}

      <ApprovalsDialogsAndBar
        selectedIds={selectedIds}
        batchNote={batchNote}
        onBatchNoteChange={setBatchNote}
        batchBusy={batchBusy}
        batchFeedback={batchFeedback}
        onClearSelection={() => setSelectedIds(new Set())}
        onTriggerBatchConfirm={(decision) =>
          setConfirmAction({ kind: "batch", decision, ids: Array.from(selectedIds) })
        }
        confirmAction={confirmAction}
        confirmBusy={confirmBusy}
        slideDiffPreview={slideDiffPreview}
        onCloseConfirm={() => setConfirmAction(null)}
        onConfirmAction={handleConfirmPendingAction}
      />
    </div>
  );
}
