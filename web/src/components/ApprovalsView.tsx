import {
  ArrowRight,
  Check,
  ChevronLeft,
  Clock,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Table2,
  User,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { ToneHoverHighlight, type ToneHoverHighlightItem } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { ApprovalsShieldIllustration } from "@/components/visuals/WorkspaceIllustrations";
import {
  apiGovOps,
  type ApprovalCountsSummary,
  type ApprovalRiskTier,
  type EnrichedApprovalItem,
  type StagedBatchInboxItem,
} from "@/lib/api-gov-ops";
import { apiOps } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing, isToneEditableTarget } from "@/lib/tone-runtime";
import type { ImpactSummaryResponse, SpaceSummary } from "@/types";

import { ApprovalDetailPane } from "./approvals/ApprovalDetailPane";
import {
  extractApprovalDiffEntries,
  formatApprovalKind,
  formatSLACountdown,
  isBatchSelectable,
  isHighRiskTier,
  resolveApprovalRisk,
} from "./approvals/approval-utils";

const LazyCollabDrawer = lazy(() =>
  import("./CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);

export interface ApprovalsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug?: string;
  currentUserId?: string;
  onApprovalsChanged?: () => void;
  onGoToTables?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type StatusFilter = "pending" | "approved" | "rejected" | "expired" | "cancelled" | "all";
type RiskFilter = "all" | "high_plus" | "medium" | "low";
type SortMode = "sla_asc" | "risk_desc" | "created_desc";

type PendingConfirmAction =
  | {
      kind: "single";
      item: EnrichedApprovalItem;
      cardTitle: string;
      riskLevel: ApprovalRiskTier;
      decision: "approved" | "rejected";
    }
  | {
      kind: "batch";
      decision: "approved" | "rejected";
      ids: string[];
    }
  | {
      kind: "cancel";
      item: EnrichedApprovalItem;
      cardTitle: string;
    };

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
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    initialTargetId ? "all" : "pending",
  );
  const [spaceFilter, setSpaceFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<string>("all");
  const [riskFilter, setRiskFilter] = useState<RiskFilter>("all");
  const [sortMode, setSortMode] = useState<SortMode>("sla_asc");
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
  const [collabTarget, setCollabTarget] = useState<{
    spaceSlug: string;
    uri: string;
    title: string;
  } | null>(null);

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
        setError(
          err instanceof Error
            ? err.message
            : isZh
              ? "加载审批列表失败"
              : "Failed to load approvals",
        );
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
    isZh,
    kindFilter,
    limit,
    queryKey,
    riskFilter,
    sortMode,
    spaceFilter,
    statusFilter,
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
        formatApprovalKind(item.kind, isZh)
      );
    },
    [isZh],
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
          decision === "approved"
            ? isZh
              ? "已批准放行"
              : "Approval granted"
            : isZh
              ? "已拒绝拦截"
              : "Request rejected",
        );
        setMobileShowDetail(false);
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setDecisionFeedback({ id: item.id, decision, status: "error" });
        if (err instanceof ApiError && err.status === 409) {
          toneToast.warning(
            isZh
              ? "该审批已被其他人处理，列表已刷新"
              : "Already decided by someone else; refreshed",
          );
          setMobileShowDetail(false);
          triggerReload();
          onApprovalsChanged?.();
        } else {
          setError(
            err instanceof Error
              ? err.message
              : isZh
                ? "审批提交失败"
                : "Failed to submit decision",
          );
        }
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, isZh, notes, onApprovalsChanged, submittingId, triggerReload],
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
          toneToast.success(
            isZh
              ? `已批量处理 ${res.succeeded.length} 项审批`
              : `Processed ${res.succeeded.length} approvals`,
          );
        } else {
          setBatchFeedback({ decision, status: "error" });
          setSelectedIds(new Set(res.failed.map((f) => f.id)));
          const firstReason = res.failed[0]?.error;
          const msg = isZh
            ? `成功 ${res.succeeded.length} 项，失败 ${res.failed.length} 项${firstReason ? `：${firstReason}` : ""}`
            : `${res.succeeded.length} succeeded, ${res.failed.length} failed${firstReason ? `: ${firstReason}` : ""}`;
          toneToast.warning(msg);
          setError(msg);
        }
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setBatchFeedback({ decision, status: "error" });
        setError(
          err instanceof Error ? err.message : isZh ? "批量处理失败" : "Batch decision failed",
        );
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, batchNote, isZh, onApprovalsChanged, selectedIds],
  );

  const handleCancel = useCallback(
    async (item: EnrichedApprovalItem) => {
      if (submittingId || batchBusy) return;
      setSubmittingId(item.id);
      setError(null);
      try {
        await apiOps.cancelApproval(item.id);
        toneToast.success(isZh ? "审批申请已撤销" : "Approval request cancelled");
        setMobileShowDetail(false);
        onApprovalsChanged?.();
        setRefreshTick((n) => n + 1);
      } catch (err) {
        setError(
          err instanceof Error ? err.message : isZh ? "撤销失败" : "Failed to cancel request",
        );
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, isZh, onApprovalsChanged, submittingId],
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

  const statusHighlightItems = useMemo<ReadonlyArray<ToneHoverHighlightItem>>(
    () => [
      {
        id: "pending",
        label: isZh ? "待拍板" : "Pending",
        badge:
          counts.pending > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {counts.pending}
            </ToneBadge>
          ) : undefined,
      },
      { id: "approved", label: isZh ? "已批准" : "Approved" },
      { id: "rejected", label: isZh ? "已拒绝" : "Rejected" },
      { id: "expired", label: isZh ? "已过期" : "Expired" },
      { id: "cancelled", label: isZh ? "已撤销" : "Cancelled" },
      { id: "all", label: isZh ? "全部" : "All" },
    ],
    [counts.pending, isZh],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部空间" : "All Spaces" },
      ...spaces.map((sp) => ({ value: sp.slug, label: sp.name })),
    ],
    [isZh, spaces],
  );

  const kindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部类型" : "All Types" },
      { value: "tool_l3", label: isZh ? "高权限工具执行" : "L3 Tool Action" },
      { value: "workflow_gate", label: isZh ? "自动流程审批门" : "Workflow Gate" },
      { value: "extract_import", label: isZh ? "AI 提取入表" : "Extract & Import" },
      { value: "dev_work_publish", label: isZh ? "应用发布上线" : "App Publish" },
      { value: "git_write", label: isZh ? "代码仓写入" : "Git Write" },
    ],
    [isZh],
  );

  const riskOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: isZh ? "全部风险" : "All Risk" },
      { value: "high_plus", label: isZh ? "高危 / 极高" : "High / Critical" },
      { value: "medium", label: isZh ? "中风险" : "Medium" },
      { value: "low", label: isZh ? "低风险" : "Low" },
    ],
    [isZh],
  );

  const sortOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "sla_asc", label: isZh ? "按截止时间优先" : "Soonest SLA" },
      { value: "risk_desc", label: isZh ? "按风险等级优先" : "Highest Risk" },
      { value: "created_desc", label: isZh ? "按最新发起" : "Newest First" },
    ],
    [isZh],
  );

  const confirmBusy = Boolean(submittingId || batchBusy);
  const slideDiffPreview = useMemo(() => {
    if (confirmAction?.kind !== "single") return [];
    return extractApprovalDiffEntries(confirmAction.item, isZh).slice(0, 4);
  }, [confirmAction, isZh]);

  const urgentCount = counts.expiring_soon + counts.overdue;

  return (
    <div className={toneCn("min-w-0 space-y-4 overflow-x-clip", selectedIds.size > 0 && "pb-24")}>
      <TonePageHeader
        title={t("approvals.title")}
        status={
          urgentCount > 0 ? (
            <ToneBadge tone="destructive" className="tone-tabular">
              {isZh ? `${urgentCount} 项临期` : `${urgentCount} due soon`}
            </ToneBadge>
          ) : undefined
        }
        meta={
          impact.approvals_decided > 0
            ? isZh
              ? `近 7 天已处理 ${impact.approvals_decided} 项`
              : `${impact.approvals_decided} decided (7d)`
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
                  ? isZh
                    ? "取消全选"
                    : "Clear"
                  : isZh
                    ? `批量勾选 (${eligibleItems.length})`
                    : `Select Eligible (${eligibleItems.length})`}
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

      {/* Unified Staged Batches Strip (Links 100x Tables AI Diff Staging into Approvals Inbox) */}
      {stagedBatches.length > 0 && (
        <ToneCard
          variant="subtle"
          className={toneCn("min-w-0 p-3", mobileShowDetail && activeItem && "hidden lg:block")}
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
              <Layers
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>
                {isZh
                  ? `业务表 AI 暂存批次待确认 (${stagedBatches.length})`
                  : `Pending Table AI Staged Batches (${stagedBatches.length})`}
              </span>
            </div>
          </div>
          <div className="flex gap-2 overflow-x-auto pb-0.5">
            {stagedBatches.slice(0, 6).map((batch) => (
              <ToneButton
                key={batch.id}
                variant="secondary"
                size="xs"
                className="shrink-0 gap-1.5 font-normal"
                onClick={() => {
                  if (onNavigateUri) onNavigateUri(batch.uri);
                  else onGoToTables?.();
                }}
              >
                <Table2
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="max-w-[140px] truncate font-medium text-[var(--tone-ink)]">
                  {batch.table_name}
                </span>
                <ToneBadge tone="warning" className="tone-tabular">
                  {isZh ? `${batch.row_count} 行` : `${batch.row_count} rows`}
                </ToneBadge>
                <ArrowRight
                  className="h-3 w-3 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            ))}
          </div>
        </ToneCard>
      )}

      {/* Filter Bar (Horizontally scrollable status strip on mobile + multi-dimensional filters) */}
      <div
        className={toneCn(
          "min-w-0 space-y-2.5",
          mobileShowDetail && activeItem && "hidden lg:block",
        )}
      >
        <div className="w-full max-w-full overflow-x-auto pb-0.5">
          <ToneHoverHighlight
            orientation="horizontal"
            role="tablist"
            showActiveIndicator
            ariaLabel={t("approvals.title")}
            items={statusHighlightItems}
            activeId={statusFilter}
            onSelect={(val) => {
              setStatusFilter(val as StatusFilter);
              setLimit(50);
              setMobileShowDetail(false);
            }}
            className="w-max rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-1"
          />
        </div>

        <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <div className="min-w-0 sm:col-span-2 lg:col-span-2">
            <ToneInput
              size="sm"
              clearable
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onClear={() => setSearchInput("")}
              placeholder={
                isZh
                  ? "搜索审批标题、原因、发起人或空间…"
                  : "Search title, reason, requester, or space…"
              }
              aria-label={isZh ? "搜索审批" : "Search approvals"}
              leadingIcon={
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            />
          </div>
          <ToneSelect
            size="sm"
            value={spaceFilter}
            onValueChange={setSpaceFilter}
            options={spaceOptions}
            aria-label={isZh ? "按空间筛选" : "Filter by space"}
          />
          <ToneSelect
            size="sm"
            value={kindFilter}
            onValueChange={setKindFilter}
            options={kindOptions}
            aria-label={isZh ? "按类型筛选" : "Filter by type"}
          />
          <div className="grid min-w-0 grid-cols-2 gap-2">
            <ToneSelect
              size="sm"
              value={riskFilter}
              onValueChange={(v) => setRiskFilter(v as RiskFilter)}
              options={riskOptions}
              aria-label={isZh ? "按风险筛选" : "Filter by risk"}
            />
            <ToneSelect
              size="sm"
              value={sortMode}
              onValueChange={(v) => setSortMode(v as SortMode)}
              options={sortOptions}
              aria-label={isZh ? "排序方式" : "Sort order"}
            />
          </div>
        </div>
      </div>

      {error && (
        <ToneAlert
          tone="destructive"
          title={isZh ? "加载审批列表失败" : "Failed to load approvals"}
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

      {/* Main Split Triage Workbench (Desktop) + Responsive Single Column + Sheet (Mobile) */}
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
                ? isZh
                  ? "暂无待你拍板的事项"
                  : "All caught up — no pending approvals"
                : isZh
                  ? "当前筛选条件下没有审批记录"
                  : "No matching approval requests"
            }
            description={
              isZh
                ? "AI 员工触发高权限工具、流程审批门或发布上线时，会自动汇总到这里。"
                : "High-risk AI tool actions, workflow gates, and publish requests will appear here."
            }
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
                    {isZh ? "重置筛选" : "Reset Filters"}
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
          {/* Left Queue Column */}
          <div
            className={toneCn(
              "min-w-0 space-y-2.5",
              mobileShowDetail && activeItem && "hidden lg:block",
            )}
          >
            <ToneAnimatedList staggerMs={28} maxTotalMs={120} className="space-y-2.5">
              {items.map((item, idx) => {
                const title = resolveTitle(item);
                const risk = resolveApprovalRisk(item);
                const isHigh = isHighRiskTier(risk);
                const eligible = isBatchSelectable(item, canDecide);
                const selected = activeItem?.id === item.id;
                const sla = formatSLACountdown(item, isZh);

                const riskTone =
                  risk === "high" || risk === "critical"
                    ? "destructive"
                    : risk === "medium"
                      ? "warning"
                      : "neutral";
                const riskShort = {
                  low: isZh ? "低" : "Low",
                  medium: isZh ? "中" : "Med",
                  high: isZh ? "高" : "High",
                  critical: isZh ? "极高" : "Crit",
                }[risk];

                const approveBtnStatus: ToneStatefulButtonStatus =
                  decisionFeedback?.id === item.id && decisionFeedback.decision === "approved"
                    ? decisionFeedback.status
                    : "idle";
                const rejectBtnStatus: ToneStatefulButtonStatus =
                  decisionFeedback?.id === item.id && decisionFeedback.decision === "rejected"
                    ? decisionFeedback.status
                    : "idle";

                return (
                  <ToneAnimatedItem
                    key={item.id}
                    staggerIndex={idx}
                    ref={(el) => {
                      cardRefs.current[item.id] = el;
                    }}
                  >
                    <ToneCard
                      interactive
                      onClick={() => {
                        setDetailDirection(idx >= prevActiveIndexRef.current ? 1 : -1);
                        prevActiveIndexRef.current = idx;
                        setActiveId(item.id);
                        setMobileShowDetail(true);
                      }}
                      className={toneCn(
                        "tone-card-interactive tone-pressable relative min-w-0 space-y-2 p-3.5",
                        selected &&
                          "border-[var(--tone-border-strong)] bg-[var(--tone-bg-selected)]/60 before:pointer-events-none before:absolute before:inset-y-2 before:start-0.5 before:w-[2.5px] before:rounded-[var(--tone-radius-pill)] before:bg-[var(--tone-accent)]",
                        item.status === "pending" &&
                          isHigh &&
                          !selected &&
                          "border-[var(--tone-danger-border)]",
                      )}
                    >
                      <div className="flex min-w-0 items-start gap-2">
                        {eligible ? (
                          <div
                            onClick={(e) => e.stopPropagation()}
                            className="mt-0.5 inline-flex shrink-0 items-center"
                          >
                            <ToneCheckbox
                              checked={selectedIds.has(item.id)}
                              onCheckedChange={(checked) => {
                                setSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  if (checked) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                              }}
                              label={title}
                              className="[&>span:last-child]:sr-only"
                              locale={toneLocale}
                            />
                          </div>
                        ) : isHigh ? (
                          <ShieldAlert
                            aria-hidden="true"
                            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-danger)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <ShieldCheck
                            aria-hidden="true"
                            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}

                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-start justify-between gap-2">
                            <h3 className="min-w-0 flex-1 line-clamp-2 text-[length:var(--tone-text-sm)] font-semibold break-words text-[var(--tone-ink)]">
                              {title}
                            </h3>
                            <ToneBadge tone={riskTone} className="shrink-0 whitespace-nowrap">
                              {riskShort}
                            </ToneBadge>
                          </div>

                          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            <span className="truncate">{formatApprovalKind(item.kind, isZh)}</span>
                            {item.requested_by_name && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="inline-flex max-w-[110px] items-center gap-0.5 truncate">
                                  <User
                                    className="h-3 w-3 shrink-0"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  <span className="truncate">{item.requested_by_name}</span>
                                </span>
                              </>
                            )}
                            {sla && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span
                                  className={toneCn(
                                    "tone-tabular inline-flex items-center gap-0.5",
                                    sla.tone === "destructive"
                                      ? "font-medium text-[var(--tone-danger-ink)]"
                                      : sla.tone === "warning"
                                        ? "font-medium text-[var(--tone-warning-ink)]"
                                        : "",
                                  )}
                                >
                                  <Clock
                                    className="h-3 w-3 shrink-0"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                  {sla.label}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Quick inline action row on mobile (< lg) so 375px/390px users can act or drill into detail cleanly */}
                      {item.status === "pending" && canDecide && item.can_decide !== false && (
                        <div
                          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 lg:hidden"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <ToneStatefulButton
                              variant="primary"
                              size="sm"
                              className="min-h-[44px] flex-1 sm:flex-initial"
                              status={approveBtnStatus}
                              locale={toneLocale}
                              disabled={submittingId === item.id || batchBusy}
                              idleIcon={
                                <Check
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              }
                              idleLabel={isZh ? "批准" : "Approve"}
                              loadingLabel={isZh ? "处理中…" : "Approving…"}
                              successLabel={isZh ? "已批准" : "Approved"}
                              onClick={() => requestDecide(item, "approved")}
                            />
                            <ToneStatefulButton
                              variant="secondary"
                              size="sm"
                              className="min-h-[44px] flex-1 sm:flex-initial"
                              status={rejectBtnStatus}
                              locale={toneLocale}
                              disabled={submittingId === item.id || batchBusy}
                              idleIcon={
                                <X
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              }
                              idleLabel={isZh ? "拒绝" : "Reject"}
                              loadingLabel={isZh ? "处理中…" : "Rejecting…"}
                              successLabel={isZh ? "已拒绝" : "Rejected"}
                              onClick={() => requestDecide(item, "rejected")}
                            />
                          </div>
                          <ToneButton
                            variant="ghost"
                            size="sm"
                            className="min-h-[44px] shrink-0"
                            onClick={() => {
                              setActiveId(item.id);
                              setMobileShowDetail(true);
                            }}
                          >
                            {isZh ? "详情" : "Details"}
                          </ToneButton>
                        </div>
                      )}
                    </ToneCard>
                  </ToneAnimatedItem>
                );
              })}
            </ToneAnimatedList>

            {items.length < total && (
              <div className="flex justify-center pt-1">
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setLimit((prev) => Math.min(200, prev + 50))}
                >
                  {isZh
                    ? `加载更多 (${items.length} / ${total})`
                    : `Load More (${items.length} / ${total})`}
                </ToneButton>
              </div>
            )}
          </div>

          {/* Right Sticky Detail Workbench (Desktop >= lg) + Full-Width Drill-Down (< lg) */}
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
                    <span>{isZh ? "返回待审列表" : "Back to queue"}</span>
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
                    isZh={isZh}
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
                      setCollabTarget({ spaceSlug, uri, title })
                    }
                  />
                </ToneTransitionPanel>
              </>
            )}
          </div>
        </div>
      )}

      {/* Responsive Floating Batch Triage Bar */}
      <ToneFloatingBar
        open={selectedIds.size > 0}
        position="fixed"
        count={selectedIds.size}
        label={isZh ? "已选" : "selected"}
        onClear={() => {
          if (!batchBusy) setSelectedIds(new Set());
        }}
        locale={toneLocale}
        className="max-w-[calc(100vw-1.5rem)] flex-wrap"
      >
        <div className="hidden w-48 sm:block">
          <ToneInput
            size="sm"
            value={batchNote}
            onChange={(e) => setBatchNote(e.target.value)}
            placeholder={isZh ? "批量审批备注（可选）" : "Batch note (optional)"}
            aria-label={isZh ? "批量审批备注" : "Batch note"}
          />
        </div>
        <ToneStatefulButton
          variant="secondary"
          size="sm"
          className="min-h-[44px] sm:min-h-0"
          status={batchFeedback?.decision === "rejected" ? batchFeedback.status : "idle"}
          locale={toneLocale}
          disabled={batchBusy}
          idleIcon={
            <X
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          idleLabel={isZh ? "批量拒绝" : "Reject"}
          loadingLabel={isZh ? "处理中…" : "Rejecting…"}
          successLabel={isZh ? "已批量拒绝" : "Rejected"}
          onClick={() =>
            setConfirmAction({
              kind: "batch",
              decision: "rejected",
              ids: Array.from(selectedIds),
            })
          }
        />
        <ToneStatefulButton
          variant="primary"
          size="sm"
          className="min-h-[44px] sm:min-h-0"
          status={batchFeedback?.decision === "approved" ? batchFeedback.status : "idle"}
          locale={toneLocale}
          disabled={batchBusy}
          idleIcon={
            <Check
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          }
          idleLabel={isZh ? "批量批准" : "Approve"}
          loadingLabel={isZh ? "处理中…" : "Approving…"}
          successLabel={isZh ? "已批量批准" : "Approved"}
          onClick={() =>
            setConfirmAction({
              kind: "batch",
              decision: "approved",
              ids: Array.from(selectedIds),
            })
          }
        />
      </ToneFloatingBar>

      {/* High-Risk Approve Slide-to-Confirm Dialog (with Diff Summary) */}
      <ToneDialog
        open={Boolean(confirmAction?.kind === "single" && confirmAction.decision === "approved")}
        onClose={() => {
          if (!confirmBusy) setConfirmAction(null);
        }}
        closeDisabled={confirmBusy}
        title={
          confirmAction?.kind === "single" && confirmAction.riskLevel === "critical"
            ? isZh
              ? "极高风险操作 — 滑动确认放行"
              : "Critical Action — Slide to Approve"
            : isZh
              ? "高风险操作 — 滑动确认放行"
              : "High-Risk Action — Slide to Approve"
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
            disabled={confirmBusy}
            onClick={() => setConfirmAction(null)}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="min-w-0 max-w-full space-y-4">
          {confirmAction?.kind === "single" && (
            <p className="break-words text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {isZh
                ? `即将放行高风险审批「${confirmAction.cardTitle}」，请确认变更影响无误。`
                : `You are about to approve high-risk request "${confirmAction.cardTitle}". Verify the impact before proceeding.`}
            </p>
          )}
          {slideDiffPreview.length > 0 && (
            <div className="min-w-0 max-w-full divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)]">
              {slideDiffPreview.map((d) => (
                <div
                  key={d.field}
                  className="flex min-w-0 flex-col gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-2 sm:py-1.5"
                >
                  <span className="shrink-0 font-medium text-[var(--tone-ink-secondary)]">
                    {d.field}
                  </span>
                  <span className="min-w-0 break-all font-mono text-[var(--tone-ink)] sm:truncate">
                    {d.before} → {d.after}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="min-w-0 max-w-full overflow-hidden">
            <ToneSlideToConfirm
              size="md"
              disabled={confirmBusy}
              locale={toneLocale}
              label={isZh ? "向右滑动以批准执行" : "Slide right to approve"}
              className="w-full max-w-full"
              onConfirm={handleConfirmPendingAction}
            />
          </div>
        </div>
      </ToneDialog>

      {/* High-Risk Reject / Batch / Cancel Confirm Dialog */}
      <ToneConfirmDialog
        open={Boolean(
          confirmAction &&
          !(confirmAction.kind === "single" && confirmAction.decision === "approved"),
        )}
        onClose={() => {
          if (!confirmBusy) setConfirmAction(null);
        }}
        onConfirm={() => void handleConfirmPendingAction()}
        loading={confirmBusy}
        destructive={
          confirmAction?.kind === "cancel" ||
          (confirmAction?.kind === "single" && confirmAction.decision === "rejected") ||
          (confirmAction?.kind === "batch" && confirmAction.decision === "rejected")
        }
        title={
          confirmAction?.kind === "batch"
            ? confirmAction.decision === "approved"
              ? isZh
                ? `确认批量批准 ${confirmAction.ids.length} 项审批？`
                : `Batch approve ${confirmAction.ids.length} requests?`
              : isZh
                ? `确认批量拒绝 ${confirmAction.ids.length} 项审批？`
                : `Batch reject ${confirmAction.ids.length} requests?`
            : confirmAction?.kind === "cancel"
              ? isZh
                ? "确认撤销审批申请？"
                : "Cancel approval request?"
              : isZh
                ? "确认拒绝该高风险审批？"
                : "Reject high-risk request?"
        }
        message={
          confirmAction?.kind === "batch"
            ? isZh
              ? `将对已选中的 ${confirmAction.ids.length} 项中低风险审批统一执行该决定。`
              : `This decision will be applied to ${confirmAction.ids.length} selected low/medium-risk approvals.`
            : confirmAction?.kind === "cancel"
              ? isZh
                ? `撤销「${confirmAction.cardTitle}」后，下游流程将不再等待此项审批。`
                : `Cancelling "${confirmAction.cardTitle}" stops waiting workflows from resuming.`
              : confirmAction?.kind === "single"
                ? isZh
                  ? `拒绝「${confirmAction.cardTitle}」将拦截本次执行并记入安全审计。`
                  : `Rejecting "${confirmAction.cardTitle}" blocks execution and records an audit entry.`
                : undefined
        }
        confirmLabel={
          confirmAction?.kind === "cancel"
            ? isZh
              ? "确认撤销"
              : "Cancel Request"
            : confirmAction?.kind === "batch" && confirmAction.decision === "approved"
              ? isZh
                ? "确认批量批准"
                : "Batch Approve"
              : isZh
                ? "确认拒绝"
                : "Reject"
        }
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />

      {/* Lazy CollabDrawer for Approval Discussion & Backlinks */}
      {collabTarget && (
        <Suspense fallback={null}>
          <LazyCollabDrawer
            open={Boolean(collabTarget)}
            onClose={() => setCollabTarget(null)}
            spaceSlug={collabTarget.spaceSlug || selectedSpaceSlug || spaces[0]?.slug || "org-all"}
            targetUri={collabTarget.uri}
            targetTitle={collabTarget.title}
            currentUserId={currentUserId}
            onNavigateUri={(uri) => {
              setCollabTarget(null);
              onNavigateUri?.(uri);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
