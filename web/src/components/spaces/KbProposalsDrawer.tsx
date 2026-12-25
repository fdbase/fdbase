import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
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
  type ProposalStatus,
} from "@/lib/api-kb-living";
import { createAbortRegistry, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  extractParentFolderPath,
  extractRelPathFromEvidence,
  isHighRiskProposal,
} from "./living-kb-p1-utils";
import {
  type ProposalStatusFilter,
  isProposalSummaryOnly,
  normalizeProposalStatusFilter,
} from "./proposal-format";
import { ProposalDetailPane } from "./ProposalDetailPane";
import { ProposalListPane } from "./ProposalListPane";

const EMPTY_PROPOSALS: KBProposal[] = [];
const PROPOSALS_PAGE_SIZE = 30;

export interface KbProposalsDrawerProps {
  open: boolean;
  spaceSlug: string;
  initialStatusFilter?: ProposalStatusFilter | ProposalStatus | string | null;
  initialProposalId?: string | null;
  onClose: () => void;
  onOpenSourceFile?: (relPath: string, opts?: { page?: number; sheet?: string }) => void;
  onProposalApplied?: (proposal: KBProposal) => void;
  onBatchApplied?: (succeededCount: number) => void;
  onPendingCountChange?: (count: number) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function KbProposalsDrawer({
  open,
  spaceSlug,
  initialStatusFilter,
  initialProposalId,
  onClose,
  onOpenSourceFile,
  onProposalApplied,
  onBatchApplied,
  onPendingCountChange,
  onNavigateUri,
}: KbProposalsDrawerProps) {
  const { t, toneLocale } = useI18n();
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  useEffect(() => {
    onPendingCountChangeRef.current = onPendingCountChange;
  }, [onPendingCountChange]);

  const [abortRegistry] = useState(() => createAbortRegistry());
  const detailSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);

  const normalizedInitialFilter = normalizeProposalStatusFilter(initialStatusFilter) ?? "pending";
  const [statusFilter, setStatusFilter] = useState<ProposalStatusFilter>(normalizedInitialFilter);
  const [reloadTick, setReloadTick] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(initialProposalId ?? null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(initialProposalId));
  const [batchSelectedIds, setBatchSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [batchAction, setBatchAction] = useState<"approved" | "rejected" | null>(null);
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const [detailCache, setDetailCache] = useState<Record<string, KBProposal>>({});
  const [detailErrorState, setDetailErrorState] = useState<{
    key: string;
    error: string | null;
  }>({ key: "", error: null });
  const [detailRetryTick, setDetailRetryTick] = useState(0);
  const [prevSpaceSlug, setPrevSpaceSlug] = useState(spaceSlug);
  if (prevSpaceSlug !== spaceSlug) {
    setPrevSpaceSlug(spaceSlug);
    setDetailCache({});
    setDetailErrorState({ key: "", error: null });
  }

  const [fetchState, setFetchState] = useState<{
    key: string;
    proposals: KBProposal[];
    total: number;
    pendingCount: number;
    quarantinedCount: number;
    error: string | null;
  }>({
    key: "",
    proposals: [],
    total: 0,
    pendingCount: 0,
    quarantinedCount: 0,
    error: null,
  });
  const fetchStateRef = useRef(fetchState);
  useEffect(() => {
    fetchStateRef.current = fetchState;
  }, [fetchState]);

  // Sync incoming open / deep-link filter & target proposal ID without effect loops
  const openSeed = open
    ? `${spaceSlug}::${normalizedInitialFilter}::${initialProposalId ?? ""}`
    : "";
  const [prevOpenSeed, setPrevOpenSeed] = useState(openSeed);
  if (openSeed !== prevOpenSeed) {
    setPrevOpenSeed(openSeed);
    if (open) {
      setStatusFilter(normalizedInitialFilter);
      if (initialProposalId) {
        setSelectedId(initialProposalId);
        setMobileDetailOpen(true);
      } else {
        setMobileDetailOpen(false);
      }
    }
  }

  useEffect(() => {
    return () => {
      abortRegistry.abortAll();
    };
  }, [abortRegistry]);

  const requestKey = open && spaceSlug ? `${spaceSlug}:${statusFilter}:${reloadTick}` : "";
  const isSameScope = fetchState.key.startsWith(`${spaceSlug}:${statusFilter}:`);
  const proposals = isSameScope ? fetchState.proposals : EMPTY_PROPOSALS;
  const total = isSameScope ? fetchState.total : 0;
  const loading = Boolean(requestKey) && fetchState.key !== requestKey;
  const error = fetchState.key === requestKey ? fetchState.error : null;

  useEffect(() => {
    if (!requestKey || !spaceSlug) return;
    let active = true;
    const signal = abortRegistry.next("list");

    apiKbLiving
      .listProposals(
        spaceSlug,
        {
          status: statusFilter === "all" ? "" : statusFilter,
          limit: PROPOSALS_PAGE_SIZE,
          offset: 0,
          summary_only: true,
        },
        { signal },
      )
      .then((res) => {
        if (!active) return;
        const fullItems: Record<string, KBProposal> = {};
        let hasFullItems = false;
        for (const item of res.proposals) {
          if (!isProposalSummaryOnly(item)) {
            fullItems[item.id] = item;
            hasFullItems = true;
          }
        }
        if (hasFullItems) {
          setDetailCache((prev) => ({ ...prev, ...fullItems }));
        }
        setFetchState({
          key: requestKey,
          proposals: res.proposals,
          total: res.total || res.proposals.length,
          pendingCount: res.pending_count,
          quarantinedCount: res.quarantined_count,
          error: null,
        });
        onPendingCountChangeRef.current?.(res.pending_count);
        setBatchSelectedIds(new Set());
        setSelectedId((prev) => {
          if (initialProposalId && res.proposals.some((item) => item.id === initialProposalId)) {
            return initialProposalId;
          }
          if (prev && res.proposals.some((item) => item.id === prev)) return prev;
          if (initialProposalId && prev === initialProposalId) return prev;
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
      abortRegistry.abort("list");
    };
  }, [abortRegistry, initialProposalId, requestKey, spaceSlug, statusFilter, t]);

  const activeSummary = useMemo(
    () => proposals.find((item) => item.id === selectedId) ?? proposals[0] ?? null,
    [proposals, selectedId],
  );
  const targetDetailId = selectedId ?? activeSummary?.id ?? null;
  const cachedDetail = targetDetailId ? (detailCache[targetDetailId] ?? null) : null;
  const summaryHasFullDetail = Boolean(
    activeSummary && activeSummary.id === targetDetailId && !isProposalSummaryOnly(activeSummary),
  );
  const detailRequestKey =
    open && spaceSlug && targetDetailId && !cachedDetail && !summaryHasFullDetail
      ? `${spaceSlug}:${targetDetailId}:${detailRetryTick}`
      : "";

  // On-demand detail fetch with in-memory cache when summary_only omitted content/diff
  useEffect(() => {
    if (!detailRequestKey || !targetDetailId || !spaceSlug) return;
    let active = true;
    const reqSeq = ++detailSeqRef.current;
    const signal = abortRegistry.next("detail");

    apiKbLiving
      .getProposal(spaceSlug, targetDetailId, { signal })
      .then((full) => {
        if (!active || reqSeq !== detailSeqRef.current) return;
        setDetailCache((prev) => ({ ...prev, [full.id]: full }));
        setDetailErrorState({ key: detailRequestKey, error: null });
      })
      .catch((err: unknown) => {
        if (!active || reqSeq !== detailSeqRef.current || isAbortError(err)) return;
        setDetailErrorState({
          key: detailRequestKey,
          error: formatHumanError(err, t, "kbLiving.proposals.detailLoadFailed").message,
        });
      });

    return () => {
      active = false;
      abortRegistry.abort("detail");
    };
  }, [abortRegistry, detailRequestKey, spaceSlug, t, targetDetailId]);

  const activeProposal = useMemo<KBProposal | null>(() => {
    if (cachedDetail) {
      if (activeSummary && activeSummary.id === cachedDetail.id) {
        return { ...activeSummary, ...cachedDetail };
      }
      return cachedDetail;
    }
    return activeSummary;
  }, [activeSummary, cachedDetail]);

  const detailLoading = Boolean(detailRequestKey) && detailErrorState.key !== detailRequestKey;
  const detailError = detailErrorState.key === detailRequestKey ? detailErrorState.error : null;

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

  const filterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<ProposalStatusFilter>>>(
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

  const handleLoadMore = async () => {
    if (loadingMore || proposals.length >= total) return;
    setLoadingMore(true);
    const reqSeq = ++loadMoreSeqRef.current;
    const signal = abortRegistry.next("loadMore");
    try {
      const res = await apiKbLiving.listProposals(
        spaceSlug,
        {
          status: statusFilter === "all" ? "" : statusFilter,
          limit: PROPOSALS_PAGE_SIZE,
          offset: proposals.length,
          summary_only: true,
        },
        { signal },
      );
      if (reqSeq !== loadMoreSeqRef.current) return;
      const fullItems: Record<string, KBProposal> = {};
      let hasFullItems = false;
      for (const item of res.proposals) {
        if (!isProposalSummaryOnly(item)) {
          fullItems[item.id] = item;
          hasFullItems = true;
        }
      }
      if (hasFullItems) {
        setDetailCache((prev) => ({ ...prev, ...fullItems }));
      }
      setFetchState((prev) => {
        const seen = new Set(prev.proposals.map((p) => p.id));
        const merged = [...prev.proposals];
        for (const item of res.proposals) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return {
          ...prev,
          proposals: merged,
          total: Math.max(res.total, merged.length),
          pendingCount: res.pending_count,
          quarantinedCount: res.quarantined_count,
        };
      });
      onPendingCountChangeRef.current?.(res.pending_count);
    } catch (err) {
      if (isAbortError(err)) return;
      toneToast.error(formatHumanError(err, t, "kbLiving.proposals.loadFailed").message);
    } finally {
      if (reqSeq === loadMoreSeqRef.current) {
        setLoadingMore(false);
      }
    }
  };

  const applyOptimisticRemovals = useCallback(
    (updatedById: Map<string, KBProposal | null>, removedPendingDelta: number) => {
      const current = fetchStateRef.current;
      const nextPendingCount = Math.max(0, current.pendingCount - removedPendingDelta);
      const nextList: KBProposal[] = [];
      for (const item of current.proposals) {
        if (!updatedById.has(item.id)) {
          nextList.push(item);
          continue;
        }
        const updated = updatedById.get(item.id);
        if (statusFilter === "all" && updated) {
          nextList.push(updated);
        }
      }
      const removedCount = current.proposals.length - nextList.length;
      const nextSelected =
        nextList.find((item) => item.id === selectedId)?.id ?? nextList[0]?.id ?? null;
      const nextState = {
        ...current,
        proposals: nextList,
        total: Math.max(nextList.length, current.total - removedCount),
        pendingCount: nextPendingCount,
      };
      fetchStateRef.current = nextState;
      setFetchState(nextState);
      setSelectedId(nextSelected);
      onPendingCountChangeRef.current?.(nextPendingCount);
    },
    [selectedId, statusFilter],
  );

  const handleDecide = async (
    proposal: KBProposal,
    decision: "approved" | "rejected",
    editedContent?: string,
  ) => {
    if (decidingId || batchAction) return;
    setDecidingId(proposal.id);
    try {
      const payload =
        editedContent !== undefined ? { decision, edited_content: editedContent } : { decision };
      const res = await apiKbLiving.decideProposal(spaceSlug, proposal.id, payload);
      if (res.conflict || res.proposal.status === "conflict") {
        toneToast.warning(t("kbLiving.proposals.conflictTitle"));
        setDetailCache((prev) => ({ ...prev, [res.proposal.id]: res.proposal }));
        setFetchState((prev) => ({
          ...prev,
          proposals: prev.proposals.map((item) => (item.id === proposal.id ? res.proposal : item)),
        }));
      } else {
        setDetailCache((prev) => ({ ...prev, [res.proposal.id]: res.proposal }));
        if (decision === "approved") {
          toneToast.success(t("kbLiving.proposals.appliedToast"));
          onProposalApplied?.(res.proposal);
        } else {
          toneToast.info(t("kbLiving.proposals.rejectedToast"));
        }
        const pendingDelta = proposal.status === "pending" ? 1 : 0;
        setBatchSelectedIds((prev) => {
          if (!prev.has(proposal.id)) return prev;
          const next = new Set(prev);
          next.delete(proposal.id);
          return next;
        });
        applyOptimisticRemovals(new Map([[proposal.id, res.proposal]]), pendingDelta);
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.proposals.decideFailed").message);
    } finally {
      setDecidingId(null);
    }
  };

  const handleBatchDecide = async (decision: "approved" | "rejected") => {
    const ids = batchEligibleProposals
      .filter((item) => batchSelectedIds.has(item.id))
      .map((item) => item.id);
    if (ids.length === 0 || batchAction || decidingId) return;
    setBatchAction(decision);
    try {
      const res = await apiKbLiving.batchDecideProposals(spaceSlug, {
        proposal_ids: ids,
        decision,
      });
      if (decision === "approved") {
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
      } else if (res.failed > 0) {
        toneToast.warning(
          t("kbLiving.proposals.batchRejectPartialToast", {
            succeeded: res.succeeded,
            failed: res.failed,
          }),
        );
      } else {
        toneToast.info(t("kbLiving.proposals.batchRejectDoneToast", { succeeded: res.succeeded }));
      }

      const succeededSet = new Set(res.results.filter((r) => r.ok).map((r) => r.proposal_id));
      if (succeededSet.size === 0 && res.succeeded > 0) {
        for (const id of ids) succeededSet.add(id);
      }
      const nextStatus: ProposalStatus = decision === "approved" ? "applied" : "rejected";
      const updatedMap = new Map<string, KBProposal | null>();
      const nextDetails: Record<string, KBProposal> = {};
      for (const item of proposals) {
        if (succeededSet.has(item.id)) {
          const updated: KBProposal = { ...item, status: nextStatus };
          nextDetails[item.id] = updated;
          updatedMap.set(item.id, updated);
        }
      }
      if (Object.keys(nextDetails).length > 0) {
        setDetailCache((prev) => ({ ...prev, ...nextDetails }));
      }
      setBatchSelectedIds(new Set());
      if (updatedMap.size > 0) {
        applyOptimisticRemovals(updatedMap, updatedMap.size);
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "kbLiving.proposals.decideFailed").message);
    } finally {
      setBatchAction(null);
    }
  };

  const handleRegenerateConflict = async (proposal: KBProposal) => {
    if (regeneratingId) return;
    setRegeneratingId(proposal.id);
    try {
      const res = await apiKbLiving.scanGardener(spaceSlug, {
        folder_path: extractParentFolderPath(proposal.target_rel_path),
        target_rel_path: proposal.target_rel_path,
      });
      setDetailCache({});
      const createdCount = res.created_proposals.length;
      const quarantinedCount =
        typeof res.quarantined_count === "number" && res.quarantined_count > 0
          ? res.quarantined_count
          : res.created_proposals.filter((p) => p.status === "quarantined").length;
      const pendingCreatedCount = Math.max(0, createdCount - quarantinedCount);
      if (quarantinedCount > 0 && pendingCreatedCount === 0) {
        toneToast.warning(t("kbLiving.proposals.regenerateQuarantinedToast"));
        setStatusFilter("quarantined");
      } else if (quarantinedCount > 0 && pendingCreatedCount > 0) {
        toneToast.warning(
          t("kbLiving.gardener.scanPartialQuarantined", {
            sources: res.scanned_sources,
            count: createdCount,
            quarantined: quarantinedCount,
          }),
        );
        setStatusFilter("quarantined");
      } else if (pendingCreatedCount > 0) {
        toneToast.success(
          t("kbLiving.proposals.regenerateCountToast", { count: pendingCreatedCount }),
        );
        setStatusFilter("pending");
      } else {
        toneToast.info(t("kbLiving.proposals.regenerateNoChangesToast"));
      }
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

  const handleRefresh = () => {
    setDetailCache({});
    setReloadTick((n) => n + 1);
  };

  const hasMore = proposals.length < total;

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      size="lg"
      title={t("kbLiving.proposals.title")}
      description={t("kbLiving.proposals.desc")}
      locale={toneLocale}
      className="sm:max-w-[920px]"
    >
      <div
        data-slot="kb-proposals-drawer"
        className="flex h-[calc(100dvh-9.5rem)] min-h-[420px] min-w-0 flex-col gap-3"
      >
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            size="sm"
            options={filterOptions}
            value={statusFilter}
            onChange={(next) => {
              setStatusFilter(next);
              setMobileDetailOpen(false);
            }}
            aria-label={t("kbLiving.proposals.title")}
          />
          <ToneButton type="button" variant="ghost" size="xs" onClick={handleRefresh}>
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
              <ToneButton type="button" variant="secondary" size="xs" onClick={handleRefresh}>
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {error}
          </ToneAlert>
        ) : proposals.length === 0 && !activeProposal ? (
          <ToneEmptyState compact title={t("kbLiving.proposals.empty")} />
        ) : (
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[minmax(250px,310px)_minmax(0,1fr)]">
            <div
              className={
                mobileDetailOpen ? "hidden min-h-0 lg:flex lg:flex-col" : "flex min-h-0 flex-col"
              }
            >
              <ProposalListPane
                proposals={proposals}
                total={total}
                hasMore={hasMore}
                loadingMore={loadingMore}
                activeProposalId={activeProposal?.id ?? null}
                batchEligibleProposals={batchEligibleProposals}
                hasHighRiskPending={hasHighRiskPending}
                batchSelectedIds={batchSelectedIds}
                batchAction={batchAction}
                decidingId={decidingId}
                onSelectProposal={(id) => {
                  setSelectedId(id);
                  setMobileDetailOpen(true);
                }}
                onToggleBatchId={toggleBatchId}
                onToggleAllEligible={toggleAllEligible}
                onBatchApprove={() => void handleBatchDecide("approved")}
                onBatchReject={() => void handleBatchDecide("rejected")}
                onLoadMore={() => void handleLoadMore()}
              />
            </div>
            <div
              className={
                mobileDetailOpen ? "flex min-h-0 flex-col" : "hidden min-h-0 lg:flex lg:flex-col"
              }
            >
              <ProposalDetailPane
                proposal={activeProposal}
                detailLoading={detailLoading}
                detailError={detailError}
                decidingId={decidingId}
                batchBusy={batchAction !== null}
                regeneratingId={regeneratingId}
                showMobileBack={mobileDetailOpen}
                onMobileBack={() => setMobileDetailOpen(false)}
                onRetryDetail={() => setDetailRetryTick((n) => n + 1)}
                onOpenEvidence={handleOpenEvidence}
                canOpenEvidence={Boolean(onOpenSourceFile)}
                onDecide={(p, d, edited) => void handleDecide(p, d, edited)}
                onRegenerateConflict={(p) => void handleRegenerateConflict(p)}
                onNavigateUri={onNavigateUri}
              />
            </div>
          </div>
        )}
      </div>
    </ToneSheet>
  );
}
