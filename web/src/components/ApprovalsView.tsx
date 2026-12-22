import {
  ArrowUpRight,
  Bot,
  Briefcase,
  Check,
  Mic,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Table2,
  Workflow,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import type { ToneApprovalRiskLevel } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { ToneSlideToConfirm } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiOps, useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing, isToneEditableTarget } from "@/lib/tone-runtime";
import type { ApprovalItem, ApprovalStatus, ImpactSummaryResponse, SpaceSummary } from "@/types";

export interface ApprovalsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug?: string;
  onApprovalsChanged?: () => void;
  onGoToTables?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type StatusFilter = "pending" | "approved" | "rejected" | "all";

const KNOWN_CTX_KEYS: Readonly<Record<string, TranslationKey>> = {
  customer: "approvals.ctx.customer",
  customer_name: "approvals.ctx.customer_name",
  margin: "approvals.ctx.margin",
  gross_margin: "approvals.ctx.gross_margin",
  margin_pct: "approvals.ctx.margin_pct",
  floor_price: "approvals.ctx.floor_price",
  historical_floor_price: "approvals.ctx.historical_floor_price",
  factory_cost: "approvals.ctx.factory_cost",
  quote_price: "approvals.ctx.quote_price",
  amount: "approvals.ctx.amount",
  affected_rows: "approvals.ctx.affected_rows",
  rows_count: "approvals.ctx.rows_count",
  reason: "approvals.ctx.reason",
  summary: "approvals.ctx.summary",
  source_uri: "approvals.ctx.source_uri",
  table_slug: "approvals.ctx.table_slug",
  sku: "approvals.ctx.sku",
  currency: "approvals.ctx.currency",
  risk: "approvals.ctx.risk",
  risk_level: "approvals.ctx.risk",
  delta: "approvals.ctx.delta",
  action: "approvals.ctx.action",
  evidence_uri: "approvals.ctx.evidence_uri",
  workflow_id: "approvals.ctx.workflow_id",
  run_id: "approvals.ctx.run_id",
  conversation_id: "approvals.ctx.conversation_id",
  project_id: "approvals.ctx.project_id",
  meeting_id: "approvals.ctx.meeting_id",
  step: "approvals.ctx.step",
  target: "approvals.ctx.target",
  description: "approvals.ctx.description",
};

const KNOWN_KIND_KEYS: Readonly<Record<string, TranslationKey>> = {
  tool_l3: "approvals.kind.tool_l3",
  workflow_gate: "approvals.kind.workflow_gate",
  extract_import: "approvals.kind.extract_import",
  dev_work_publish: "approvals.kind.dev_work_publish",
  git_write: "approvals.kind.git_write",
};

function formatHumanValue(key: string, value: unknown, yesLabel: string, noLabel: string): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") {
    const lower = key.toLowerCase();
    if (lower.includes("margin") || lower.includes("pct") || lower.includes("rate")) {
      const pct = value > -1 && value < 1 && value !== 0 ? value * 100 : value;
      return `${pct.toFixed(1)}%`;
    }
    return String(value);
  }
  if (typeof value === "boolean") return value ? yesLabel : noLabel;
  if (Array.isArray(value)) {
    const primitives = value
      .slice(0, 4)
      .map((entry) =>
        entry && typeof entry === "object"
          ? formatRecordCompact(entry as Record<string, unknown>, yesLabel, noLabel)
          : String(entry ?? ""),
      )
      .filter(Boolean);
    const suffix = value.length > 4 ? ` (+${value.length - 4})` : "";
    return primitives.length > 0 ? `${primitives.join(", ")}${suffix}` : "—";
  }
  if (typeof value === "object") {
    return formatRecordCompact(value as Record<string, unknown>, yesLabel, noLabel);
  }
  return String(value);
}

function formatRecordCompact(
  record: Record<string, unknown>,
  yesLabel: string,
  noLabel: string,
): string {
  // Handle diff-shaped objects ({ before, after } or { old, new }) cleanly
  if ("before" in record && "after" in record) {
    return `${String(record.before ?? "—")} → ${String(record.after ?? "—")}`;
  }
  if ("old" in record && "new" in record) {
    return `${String(record.old ?? "—")} → ${String(record.new ?? "—")}`;
  }
  const entries = Object.entries(record).filter(
    ([, v]) => v !== null && v !== undefined && v !== "",
  );
  if (entries.length === 0) return "—";
  return entries
    .slice(0, 4)
    .map(([k, v]) => {
      const val =
        typeof v === "boolean"
          ? v
            ? yesLabel
            : noLabel
          : typeof v === "object"
            ? Array.isArray(v)
              ? `${v.length}`
              : "…"
            : String(v);
      return `${k}: ${val}`;
    })
    .join(" · ");
}

function normalizeRiskValue(raw: unknown): ToneApprovalRiskLevel | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (v === "low" || v === "medium" || v === "high" || v === "critical") {
    return v;
  }
  return null;
}

function inferRiskLevel(item: ApprovalItem): ToneApprovalRiskLevel {
  const explicit =
    normalizeRiskValue(item.risk_level) ??
    normalizeRiskValue(item.context_summary?.risk_level) ??
    normalizeRiskValue(item.context_summary?.risk);
  if (explicit) return explicit;
  if (item.kind === "tool_l3" || item.kind === "dev_work_publish" || item.kind === "git_write") {
    return "high";
  }
  if (item.kind === "extract_import" || item.kind === "workflow_gate") return "medium";
  return "medium";
}

function isBatchEligible(item: ApprovalItem): boolean {
  if (item.status !== "pending") return false;
  const risk = inferRiskLevel(item);
  return risk === "low" || risk === "medium";
}

function isHighRiskLevel(risk: ToneApprovalRiskLevel): boolean {
  return risk === "high" || risk === "critical";
}

function getStatusBadgeProps(
  status: ApprovalStatus,
  t: (key: TranslationKey) => string,
): { label: string; tone: "success" | "neutral" | "warning" } {
  switch (status) {
    case "approved":
      return { label: t("approvals.status.approved"), tone: "success" };
    case "cancelled":
      return { label: t("approvals.status.cancelled"), tone: "neutral" };
    case "expired":
      return { label: t("approvals.status.expired"), tone: "neutral" };
    default:
      return { label: t("approvals.status.rejected"), tone: "neutral" };
  }
}

type PendingConfirmAction =
  | {
      kind: "single";
      item: ApprovalItem;
      cardTitle: string;
      riskLevel: ToneApprovalRiskLevel;
      decision: "approved" | "rejected";
      overrideNote?: string;
    }
  | {
      kind: "batch";
      decision: "approved" | "rejected";
      ids: string[];
    }
  | {
      kind: "cancel";
      item: ApprovalItem;
      cardTitle: string;
    };

type RetryIntent =
  | { kind: "reload" }
  | {
      kind: "decide";
      item: ApprovalItem;
      decision: "approved" | "rejected";
      overrideNote?: string;
    }
  | { kind: "batch"; decision: "approved" | "rejected"; ids: string[] }
  | { kind: "cancel"; item: ApprovalItem };

export function ApprovalsView({
  spaces,
  onApprovalsChanged,
  onGoToTables,
  onNavigateUri,
  initialTargetId,
}: ApprovalsViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    initialTargetId ? "all" : "pending",
  );

  const [impact, setImpact] = useState<ImpactSummaryResponse>({
    docs_processed: 0,
    exceptions_blocked: 0,
    approvals_decided: 0,
    estimated_hours_saved: 0,
  });
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [retryIntent, setRetryIntent] = useState<RetryIntent | null>(null);

  const [notes, setNotes] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);

  // Batch triage & keyboard focus state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchNote, setBatchNote] = useState("");
  const [batchBusy, setBatchBusy] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const queryKey = `${statusFilter}\0${refreshTick}`;
  const loading = loadedKey !== queryKey;

  const statusOptions = useMemo<ReadonlyArray<ToneSegmentedOption<StatusFilter>>>(
    () => [
      { value: "pending", label: t("approvals.filter.pending") },
      { value: "approved", label: t("approvals.filter.approved") },
      { value: "rejected", label: t("approvals.filter.rejected") },
      { value: "all", label: t("approvals.filter.all") },
    ],
    [t],
  );

  const triggerReload = useCallback(() => {
    setError(null);
    setRetryIntent(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${statusFilter}\0${refreshTick}`;
    Promise.all([
      api.listApprovals({
        status: statusFilter === "all" ? "" : statusFilter,
        signal: controller.signal,
      }),
      api.getImpactSummary(7, { signal: controller.signal }).catch(() => ({
        docs_processed: 0,
        exceptions_blocked: 0,
        approvals_decided: 0,
        estimated_hours_saved: 0,
      })),
    ])
      .then(([approvalsList, impactData]) => {
        if (!active) return;
        setItems(approvalsList);
        setImpact(impactData);
        setSelectedIds(new Set());
        if (initialTargetId) {
          const idx = approvalsList.findIndex((item) => item.id === initialTargetId);
          setFocusedIndex(idx >= 0 ? idx : 0);
        } else {
          setFocusedIndex(0);
        }
        setError(null);
        setRetryIntent(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("approvals.loadFailed"));
        setRetryIntent({ kind: "reload" });
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialTargetId, refreshTick, statusFilter]);

  const eligibleItems = useMemo(() => items.filter(isBatchEligible), [items]);
  const pendingCount = useMemo(
    () => items.filter((item) => item.status === "pending").length,
    [items],
  );
  const pendingDisplayCount = statusFilter === "pending" ? items.length : pendingCount;

  const resolveCardTitle = useCallback(
    (item: ApprovalItem): string => {
      const ctx = item.context_summary ?? {};
      const kindKey = KNOWN_KIND_KEYS[item.kind];
      const kindLabel = kindKey ? t(kindKey) : item.kind;
      return (
        item.title ||
        (typeof ctx.title === "string" && ctx.title) ||
        (typeof ctx.summary === "string" && ctx.summary) ||
        kindLabel
      );
    },
    [t],
  );

  const handleDecide = useCallback(
    async (item: ApprovalItem, decision: "approved" | "rejected", overrideNote?: string) => {
      if (submittingId || batchBusy) return;
      setSubmittingId(item.id);
      setError(null);
      setRetryIntent(null);
      const note = (overrideNote ?? notes[item.id] ?? "").trim();

      try {
        const updated = await api.decideApproval(item.id, { decision, note });
        setItems((prev) =>
          prev.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  ...updated,
                  status: updated.status || decision,
                  decision_note: updated.decision_note ?? note,
                  decided_at: updated.decided_at ?? new Date().toISOString(),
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
          decision === "approved" ? t("approvals.approvedToast") : t("approvals.rejectedToast"),
        );
        onApprovalsChanged?.();
        api
          .getImpactSummary(7)
          .then((nextImpact) => setImpact(nextImpact))
          .catch(() => {});
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          toneToast.warning(t("approvals.conflictToast"));
          triggerReload();
          onApprovalsChanged?.();
        } else {
          setError(err instanceof Error ? err.message : t("approvals.decideFailed"));
          setRetryIntent({ kind: "decide", item, decision, overrideNote });
        }
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, notes, onApprovalsChanged, submittingId, t, triggerReload],
  );

  const requestDecide = useCallback(
    (item: ApprovalItem, decision: "approved" | "rejected", overrideNote?: string) => {
      if (submittingId || batchBusy) return;
      const riskLevel = inferRiskLevel(item);
      if (isHighRiskLevel(riskLevel)) {
        setConfirmAction({
          kind: "single",
          item,
          cardTitle: resolveCardTitle(item),
          riskLevel,
          decision,
          overrideNote,
        });
        return;
      }
      void handleDecide(item, decision, overrideNote);
    },
    [batchBusy, handleDecide, resolveCardTitle, submittingId],
  );

  const handleBatchDecide = useCallback(
    async (decision: "approved" | "rejected", explicitIds?: string[]) => {
      const ids = explicitIds ?? Array.from(selectedIds);
      if (ids.length === 0 || batchBusy) return;
      setBatchBusy(true);
      setError(null);
      setRetryIntent(null);
      try {
        const res = await apiOps.batchDecideApprovals({
          ids,
          decision,
          note: batchNote.trim() || undefined,
        });
        const succeededSet = new Set(res.succeeded);
        const now = new Date().toISOString();
        setItems((prev) =>
          prev.map((row) =>
            succeededSet.has(row.id)
              ? {
                  ...row,
                  status: decision,
                  decision_note: batchNote.trim() || row.decision_note,
                  decided_at: now,
                }
              : row,
          ),
        );
        if (res.failed.length === 0) {
          setSelectedIds(new Set());
          setBatchNote("");
          toneToast.success(tOps("ops.approvals.batchDoneToast", { count: res.succeeded.length }));
        } else {
          const failedIds = res.failed.map((entry) => entry.id);
          setSelectedIds(new Set(failedIds));
          const firstReason = res.failed[0]?.error;
          const partialMsg = tOps("ops.approvals.batchPartialToast", {
            succeeded: res.succeeded.length,
            failed: res.failed.length,
          });
          toneToast.warning(partialMsg);
          setError(firstReason ? `${partialMsg}：${firstReason}` : partialMsg);
          setRetryIntent({ kind: "batch", decision, ids: failedIds });
        }
        onApprovalsChanged?.();
        api
          .getImpactSummary(7)
          .then((nextImpact) => setImpact(nextImpact))
          .catch(() => {});
      } catch (err) {
        setError(err instanceof Error ? err.message : t("approvals.decideFailed"));
        setRetryIntent({ kind: "batch", decision, ids });
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy, batchNote, onApprovalsChanged, selectedIds, t, tOps],
  );

  const handleCancelApproval = useCallback(
    async (item: ApprovalItem) => {
      if (submittingId || batchBusy) return;
      setSubmittingId(item.id);
      setError(null);
      setRetryIntent(null);
      try {
        const updated = await apiOps.cancelApproval(item.id);
        setItems((prev) =>
          prev.map((row) =>
            row.id === item.id
              ? {
                  ...row,
                  ...updated,
                  status: updated.status || "cancelled",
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
        toneToast.success(tOps("ops.approvals.cancelledToast"));
        onApprovalsChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("approvals.decideFailed"));
        setRetryIntent({ kind: "cancel", item });
      } finally {
        setSubmittingId(null);
      }
    },
    [batchBusy, onApprovalsChanged, submittingId, t, tOps],
  );

  const handleExecuteRetry = useCallback(() => {
    if (!retryIntent) return;
    if (retryIntent.kind === "reload") {
      triggerReload();
    } else if (retryIntent.kind === "decide") {
      void handleDecide(retryIntent.item, retryIntent.decision, retryIntent.overrideNote);
    } else if (retryIntent.kind === "batch") {
      void handleBatchDecide(retryIntent.decision, retryIntent.ids);
    } else {
      void handleCancelApproval(retryIntent.item);
    }
  }, [handleBatchDecide, handleCancelApproval, handleDecide, retryIntent, triggerReload]);

  const handleConfirmPendingAction = useCallback(async () => {
    if (!confirmAction) return;
    const action = confirmAction;
    if (action.kind === "single") {
      await handleDecide(action.item, action.decision, action.overrideNote);
    } else if (action.kind === "batch") {
      await handleBatchDecide(action.decision, action.ids);
    } else {
      await handleCancelApproval(action.item);
    }
    setConfirmAction(null);
  }, [confirmAction, handleBatchDecide, handleCancelApproval, handleDecide]);

  // Keyboard triage: j/k navigate, a approve, r reject (guarded against inputs, IME, and modals)
  useEffect(() => {
    if (items.length === 0) return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || isImeComposing(e)) return;
      if (isToneEditableTarget(e.target)) return;
      if (confirmAction || document.querySelector('[aria-modal="true"]')) return;

      const key = e.key.toLowerCase();
      if (key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = Math.min(items.length - 1, prev + 1);
          const targetId = items[next]?.id;
          if (targetId) cardRefs.current[targetId]?.scrollIntoView({ block: "nearest" });
          return next;
        });
      } else if (key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        setFocusedIndex((prev) => {
          const next = Math.max(0, prev - 1);
          const targetId = items[next]?.id;
          if (targetId) cardRefs.current[targetId]?.scrollIntoView({ block: "nearest" });
          return next;
        });
      } else if (key === "a") {
        const current = items[focusedIndex];
        if (current && current.status === "pending") {
          e.preventDefault();
          requestDecide(current, "approved");
        }
      } else if (key === "r") {
        const current = items[focusedIndex];
        if (current && current.status === "pending") {
          e.preventDefault();
          requestDecide(current, "rejected");
        }
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmAction, focusedIndex, items, requestDecide]);

  function toggleSelectItem(id: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleSelectAllEligible() {
    if (selectedIds.size === eligibleItems.length && eligibleItems.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(eligibleItems.map((item) => item.id)));
    }
  }

  const yesLabel = tOps("ops.approvals.boolYes");
  const noLabel = tOps("ops.approvals.boolNo");
  const retryLabel = toneLocale === "zh" ? "重试" : "Retry";
  const showErrorEmptyState = Boolean(!loading && error && items.length === 0);
  const confirmBusy = Boolean(submittingId || batchBusy);

  const confirmDialogProps = useMemo(() => {
    if (!confirmAction) return null;
    const isZh = toneLocale === "zh";
    if (confirmAction.kind === "single") {
      const isApprove = confirmAction.decision === "approved";
      const isCritical = confirmAction.riskLevel === "critical";
      const noteText = (confirmAction.overrideNote ?? notes[confirmAction.item.id] ?? "").trim();
      const noteSuffix = noteText
        ? isZh
          ? ` 附带意见：「${noteText}」。`
          : ` Note: "${noteText}".`
        : "";
      return {
        title: isApprove
          ? isZh
            ? `确认批准${isCritical ? "高危" : "高风险"}操作`
            : `Approve ${isCritical ? "critical" : "high-risk"} request`
          : isZh
            ? `确认驳回${isCritical ? "高危" : "高风险"}操作`
            : `Decline ${isCritical ? "critical" : "high-risk"} request`,
        message: isApprove
          ? isZh
            ? `批准「${confirmAction.cardTitle}」后将立即放行并执行对应外部或写库操作，此决定记录后无法撤销。${noteSuffix}`
            : `Approving "${confirmAction.cardTitle}" immediately executes the guarded action and cannot be undone.${noteSuffix}`
          : isZh
            ? `驳回「${confirmAction.cardTitle}」后将阻止本次操作执行，并永久记入审批日志。${noteSuffix}`
            : `Declining "${confirmAction.cardTitle}" blocks this action and records the decision permanently.${noteSuffix}`,
        confirmLabel: isApprove ? t("approvals.approve") : t("approvals.reject"),
        destructive: !isApprove || isCritical,
      };
    }
    if (confirmAction.kind === "batch") {
      const isApprove = confirmAction.decision === "approved";
      const count = confirmAction.ids.length;
      const noteSuffix = batchNote.trim()
        ? isZh
          ? ` 批量备注：「${batchNote.trim()}」。`
          : ` Batch note: "${batchNote.trim()}".`
        : "";
      return {
        title: isApprove
          ? isZh
            ? `批量批准 ${count} 项审批`
            : `Approve ${count} selected requests`
          : isZh
            ? `批量驳回 ${count} 项审批`
            : `Decline ${count} selected requests`,
        message: isApprove
          ? isZh
            ? `将一次性批准已选中的 ${count} 项低/中风险审批单并放行对应操作，执行后无法撤销。${noteSuffix}`
            : `This approves ${count} selected low/medium-risk requests immediately and cannot be undone.${noteSuffix}`
          : isZh
            ? `将一次性驳回已选中的 ${count} 项审批单并阻止对应操作执行。${noteSuffix}`
            : `This declines ${count} selected requests and blocks their pending actions.${noteSuffix}`,
        confirmLabel: isApprove
          ? tOps("ops.approvals.batchApprove")
          : tOps("ops.approvals.batchReject"),
        destructive: !isApprove,
      };
    }
    return {
      title: isZh ? "确认撤销审批单" : "Cancel approval request",
      message: isZh
        ? `撤销「${confirmAction.cardTitle}」后该审批单将关闭，关联操作不会被执行且无法重新打开。`
        : `Cancelling "${confirmAction.cardTitle}" closes this request permanently without executing the pending action.`,
      confirmLabel: tOps("ops.approvals.cancelBtn"),
      destructive: true,
    };
  }, [batchNote, confirmAction, notes, t, tOps, toneLocale]);

  return (
    <div className={toneCn("space-y-5", selectedIds.size > 0 && "pb-20")}>
      <TonePageHeader
        title={t("approvals.title")}
        status={
          pendingDisplayCount > 0 ? (
            <ToneBadge tone="warning" className="tone-tabular">
              {pendingDisplayCount}
            </ToneBadge>
          ) : undefined
        }
        meta={tOps("ops.approvals.summaryLine", {
          pending: pendingDisplayCount,
          decided: impact.approvals_decided,
          days: 7,
        })}
        actions={
          <>
            {items.length > 0 && (
              <div className="hidden items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] lg:flex">
                <ToneKbd>J</ToneKbd>
                <ToneKbd>K</ToneKbd>
                <span>{tOps("ops.approvals.kbdNavigate")}</span>
                {pendingCount > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <ToneKbd>A</ToneKbd>
                    <span>{tOps("ops.approvals.kbdApprove")}</span>
                    <span aria-hidden="true">·</span>
                    <ToneKbd>R</ToneKbd>
                    <span>{tOps("ops.approvals.kbdReject")}</span>
                  </>
                )}
              </div>
            )}

            {eligibleItems.length > 1 && (
              <ToneButton
                variant="secondary"
                size="sm"
                className="tone-tabular"
                onClick={toggleSelectAllEligible}
              >
                {selectedIds.size === eligibleItems.length
                  ? tOps("ops.approvals.clearSelection")
                  : tOps("ops.approvals.selectEligible", { count: eligibleItems.length })}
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
          </>
        }
      />

      {/* Flat Filter Strip */}
      <div className="flex flex-wrap items-center gap-3">
        <ToneSegmentedControl
          size="sm"
          options={statusOptions}
          value={statusFilter}
          onChange={setStatusFilter}
          aria-label={t("approvals.title")}
        />
      </div>

      {error && !showErrorEmptyState && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => {
            setError(null);
            setRetryIntent(null);
          }}
          action={
            retryIntent ? (
              <ToneButton variant="secondary" size="xs" onClick={handleExecuteRetry}>
                {retryLabel}
              </ToneButton>
            ) : undefined
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Approvals List */}
      {loading ? (
        <div className="grid items-start gap-3 xl:grid-cols-2">
          {[0, 1, 2, 3].map((idx) => (
            <ToneCard key={idx} className="space-y-4 p-5">
              <div className="flex items-center justify-between gap-3">
                <ToneSkeleton className="h-4 w-48" />
                <ToneSkeleton className="h-5 w-16" rounded="full" />
              </div>
              <ToneSkeleton variant="text" lines={3} />
              <div className="flex items-center justify-end gap-2 pt-1">
                <ToneSkeleton className="h-8 w-20" />
                <ToneSkeleton className="h-8 w-20" />
              </div>
            </ToneCard>
          ))}
        </div>
      ) : showErrorEmptyState ? (
        <div className="pt-8">
          <ToneEmptyState
            illustration="error"
            title={t("approvals.loadFailed")}
            description={error ?? undefined}
            action={
              <ToneButton variant="primary" size="sm" onClick={triggerReload}>
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {retryLabel}
              </ToneButton>
            }
          />
        </div>
      ) : items.length === 0 ? (
        <div className="pt-8">
          <ToneEmptyState
            illustration="empty"
            title={
              statusFilter === "pending" ? t("approvals.emptyTitle") : t("approvals.emptyAllTitle")
            }
            description={t("approvals.emptyDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {statusFilter !== "pending" && (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setStatusFilter("pending");
                    }}
                  >
                    {toneLocale === "zh" ? "查看待我拍板" : "View pending"}
                  </ToneButton>
                )}
                {onGoToTables && (
                  <ToneButton variant="secondary" size="sm" onClick={onGoToTables}>
                    <Table2
                      aria-hidden="true"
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
        <ToneAnimatedList className="grid items-start gap-3.5 xl:grid-cols-2">
          {items.map((item, idx) => {
            const ctx = item.context_summary ?? {};
            const kindKey = KNOWN_KIND_KEYS[item.kind];
            const kindLabel = kindKey ? t(kindKey) : item.kind;
            const riskLevel = inferRiskLevel(item);
            const isHighRisk = isHighRiskLevel(riskLevel);
            const eligible = isBatchEligible(item);
            const isFocused = idx === focusedIndex && items.length > 1;
            const isPending = item.status === "pending";

            const cardTitle =
              item.title ||
              (typeof ctx.title === "string" && ctx.title) ||
              (typeof ctx.summary === "string" && ctx.summary) ||
              kindLabel;

            const effectiveSpace = item.space_slug || spaces[0]?.slug || "org-all";
            const pickCtxStr = (key: string): string =>
              typeof ctx[key] === "string" ? ctx[key].trim() : "";

            const sourceUri = pickCtxStr("source_uri");
            const evidenceUri = pickCtxStr("evidence_uri");
            const tableSlug = pickCtxStr("table_slug");
            const workflowId = pickCtxStr("workflow_id");
            const conversationId =
              (typeof item.conversation_id === "string" && item.conversation_id.trim()) ||
              pickCtxStr("conversation_id");
            const projectId = pickCtxStr("project_id");
            const meetingId = pickCtxStr("meeting_id");

            const riskConfig = {
              low: {
                label: t("approvals.risk.low"),
                badgeTone: "neutral" as const,
                iconColor: "text-[var(--tone-ink-secondary)]",
                borderClass: "",
              },
              medium: {
                label: t("approvals.risk.medium"),
                badgeTone: "warning" as const,
                iconColor: "text-[var(--tone-warning)]",
                borderClass: "",
              },
              high: {
                label: t("approvals.risk.high"),
                badgeTone: "destructive" as const,
                iconColor: "text-[var(--tone-danger)]",
                borderClass: "border-[var(--tone-danger-border)]",
              },
              critical: {
                label: t("approvals.risk.critical"),
                badgeTone: "destructive" as const,
                iconColor: "text-[var(--tone-danger)]",
                borderClass: "border-[var(--tone-danger-border)]",
              },
            }[riskLevel];

            const metaParts: string[] = [];
            if (kindLabel) metaParts.push(kindLabel);
            if (item.space_slug) metaParts.push(item.space_slug);
            if (item.created_at) {
              try {
                metaParts.push(
                  new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(item.created_at)),
                );
              } catch {
                metaParts.push(item.created_at);
              }
            }

            // Build clickable cross-module source links (deduplicated by URI)
            const contextLinks: Array<{
              key: string;
              label: string;
              uri: string;
              kind: "uri" | "table" | "workflow" | "conversation" | "project" | "meeting";
            }> = [];
            const seenLinkUris = new Set<string>();
            const pushLink = (
              key: string,
              label: string,
              uri: string,
              kind: "uri" | "table" | "workflow" | "conversation" | "project" | "meeting",
            ) => {
              const norm = uri.trim();
              if (!norm || seenLinkUris.has(norm)) return;
              seenLinkUris.add(norm);
              contextLinks.push({ key, label, uri: norm, kind });
            };

            if (sourceUri && sourceUri.startsWith("fdb://")) {
              pushLink("source", formatFdbUriLabel(sourceUri), sourceUri, "uri");
            }
            if (evidenceUri && evidenceUri.startsWith("fdb://")) {
              pushLink("evidence", formatFdbUriLabel(evidenceUri), evidenceUri, "uri");
            }
            if (tableSlug) {
              pushLink(
                "table",
                tableSlug,
                buildFdbUri({ spaceSlug: effectiveSpace, kind: "table", target: tableSlug }),
                "table",
              );
            }
            if (workflowId) {
              pushLink(
                "workflow",
                t("approvals.jump.workflow"),
                buildFdbUri({ spaceSlug: effectiveSpace, kind: "workflow", target: workflowId }),
                "workflow",
              );
            }
            if (conversationId) {
              pushLink(
                "conversation",
                t("approvals.jump.conversation"),
                buildFdbUri({
                  spaceSlug: effectiveSpace,
                  kind: "conversation",
                  target: conversationId,
                }),
                "conversation",
              );
            }
            if (projectId) {
              pushLink(
                "project",
                t("approvals.jump.project"),
                buildFdbUri({ spaceSlug: effectiveSpace, kind: "project", target: projectId }),
                "project",
              );
            }
            if (meetingId) {
              pushLink(
                "meeting",
                t("approvals.jump.meeting"),
                buildFdbUri({ spaceSlug: effectiveSpace, kind: "meeting", target: meetingId }),
                "meeting",
              );
            }

            const hiddenKeys = new Set([
              "title",
              "risk_level",
              "risk",
              "source_uri",
              "table_slug",
              "workflow_id",
              "conversation_id",
              "project_id",
              "meeting_id",
            ]);

            const parameterRows = Object.entries(ctx)
              .filter(
                ([k, v]) =>
                  !hiddenKeys.has(k) &&
                  v !== null &&
                  v !== undefined &&
                  v !== "" &&
                  !(k === "summary" && typeof v === "string" && v.trim() === cardTitle.trim()),
              )
              .map(([k, v]) => {
                const labelKey = KNOWN_CTX_KEYS[k];
                const rawStr = typeof v === "string" ? v.trim() : "";
                const isFdbLink = rawStr.startsWith("fdb://");
                return {
                  rawKey: k,
                  label: labelKey ? t(labelKey) : k.replace(/_/g, " "),
                  value: formatHumanValue(k, v, yesLabel, noLabel),
                  uri: isFdbLink ? rawStr : undefined,
                };
              });

            const decisionParts: string[] = [];
            if (item.decision_note) {
              decisionParts.push(`${t("approvals.decisionNotePrefix")}${item.decision_note}`);
            }
            if (item.decided_at) {
              try {
                const formatted = new Intl.DateTimeFormat(locale, {
                  dateStyle: "short",
                  timeStyle: "short",
                }).format(new Date(item.decided_at));
                decisionParts.push(`${t("approvals.decidedAtPrefix")}${formatted}`);
              } catch {
                decisionParts.push(`${t("approvals.decidedAtPrefix")}${item.decided_at}`);
              }
            }

            const statusBadge = !isPending ? getStatusBadgeProps(item.status, t) : null;

            return (
              <ToneAnimatedItem
                key={item.id}
                ref={(el) => {
                  cardRefs.current[item.id] = el;
                }}
              >
                <ToneCard
                  onClick={() => setFocusedIndex(idx)}
                  className={toneCn(
                    "space-y-3 p-[var(--tone-card-p)] transition-colors duration-[var(--tone-dur-control)]",
                    isPending ? riskConfig.borderClass : "",
                    isFocused && !isHighRisk && "border-[var(--tone-border-strong)]",
                  )}
                >
                  {/* Single-line Header: checkbox/icon + truncated H3 + non-wrapping risk/status badges */}
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {eligible ? (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="inline-flex shrink-0 items-center"
                        >
                          <ToneCheckbox
                            checked={selectedIds.has(item.id)}
                            onCheckedChange={(checked) => toggleSelectItem(item.id, checked)}
                            label={cardTitle}
                            className="[&>span:last-child]:sr-only"
                            locale={toneLocale}
                          />
                        </div>
                      ) : isHighRisk ? (
                        <ShieldAlert
                          aria-hidden="true"
                          className={toneCn(
                            "h-4 w-4 shrink-0",
                            isPending ? riskConfig.iconColor : "text-[var(--tone-ink-muted)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <ShieldCheck
                          aria-hidden="true"
                          className={toneCn(
                            "h-4 w-4 shrink-0",
                            isPending ? riskConfig.iconColor : "text-[var(--tone-ink-muted)]",
                          )}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      <h3
                        title={cardTitle}
                        className="min-w-0 flex-1 truncate text-[length:var(--tone-text-base)] font-semibold text-[var(--tone-ink)]"
                      >
                        {cardTitle}
                      </h3>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                      <ToneBadge tone={riskConfig.badgeTone} className="shrink-0 whitespace-nowrap">
                        {riskConfig.label}
                      </ToneBadge>
                      {statusBadge && (
                        <ToneBadge tone={statusBadge.tone} className="shrink-0 whitespace-nowrap">
                          {statusBadge.label}
                        </ToneBadge>
                      )}
                    </div>
                  </div>

                  {/* Subtle Metadata Line (regular 400 weight for calm visual hierarchy) */}
                  {(metaParts.length > 0 || (isPending && !eligible)) && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                      {metaParts.map((part, i) => (
                        <span key={`${part}-${i}`} className="inline-flex items-center gap-2">
                          {i > 0 && <span aria-hidden="true">·</span>}
                          <span className="tone-tabular">{part}</span>
                        </span>
                      ))}
                      {isPending && !eligible && (
                        <span className="inline-flex items-center gap-2">
                          {metaParts.length > 0 && <span aria-hidden="true">·</span>}
                          <span>{tOps("ops.approvals.highRiskManualOnly")}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {/* Context Parameters Table (regular 400 weight + clickable fdb:// links) */}
                  {parameterRows.length > 0 && (
                    <dl className="divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-sm)] font-normal">
                      {parameterRows.map((param) => (
                        <div
                          key={param.rawKey}
                          className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3 py-2"
                        >
                          <dt className="shrink-0 text-[var(--tone-ink-muted)]">{param.label}</dt>
                          <dd className="min-w-0 text-right text-[var(--tone-ink)]">
                            {param.uri && onNavigateUri ? (
                              <ToneButton
                                variant="link"
                                size="xs"
                                title={param.uri}
                                className="h-auto max-w-full justify-end p-0 font-mono text-[length:var(--tone-text-xs)] font-normal"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onNavigateUri(param.uri!);
                                }}
                              >
                                <span className="truncate">{formatFdbUriLabel(param.uri)}</span>
                                <ArrowUpRight
                                  aria-hidden="true"
                                  className="h-3 w-3 shrink-0"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </ToneButton>
                            ) : (
                              <span className="tone-tabular break-words">{param.value}</span>
                            )}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}

                  {/* Cross-module Source & Evidence Quick Links */}
                  {contextLinks.length > 0 && (onNavigateUri || onGoToTables) && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {contextLinks.map((lnk) => {
                        const LinkIcon =
                          lnk.kind === "table"
                            ? Table2
                            : lnk.kind === "workflow"
                              ? Workflow
                              : lnk.kind === "conversation"
                                ? Bot
                                : lnk.kind === "project"
                                  ? Briefcase
                                  : lnk.kind === "meeting"
                                    ? Mic
                                    : ArrowUpRight;
                        return (
                          <ToneButton
                            key={lnk.key}
                            variant="secondary"
                            size="xs"
                            title={lnk.uri}
                            className="max-w-full gap-1 font-normal"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (onNavigateUri) {
                                onNavigateUri(lnk.uri);
                              } else if (lnk.kind === "table") {
                                onGoToTables?.();
                              }
                            }}
                          >
                            <LinkIcon
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="truncate">{lnk.label}</span>
                          </ToneButton>
                        );
                      })}
                    </div>
                  )}

                  {/* Action Footer (Pending vs Decided) */}
                  {isPending ? (
                    <div className="space-y-2.5 pt-1">
                      <ToneInput
                        size="sm"
                        type="text"
                        value={notes[item.id] ?? ""}
                        disabled={submittingId === item.id}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) =>
                          setNotes((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        placeholder={t("approvals.notePlaceholder")}
                        aria-label={t("approvals.noteLabel")}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <ToneButton
                            variant={riskLevel === "critical" ? "destructive" : "primary"}
                            size="sm"
                            loading={submittingId === item.id}
                            disabled={submittingId === item.id || batchBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              requestDecide(item, "approved");
                            }}
                          >
                            <Check
                              aria-hidden="true"
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span>{t("approvals.approve")}</span>
                          </ToneButton>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            disabled={submittingId === item.id || batchBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              requestDecide(item, "rejected");
                            }}
                          >
                            <span>{t("approvals.reject")}</span>
                          </ToneButton>
                        </div>

                        <ToneButton
                          variant="ghost"
                          size="xs"
                          className="tone-touch-target text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                          disabled={submittingId === item.id || batchBusy}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmAction({
                              kind: "cancel",
                              item,
                              cardTitle,
                            });
                          }}
                        >
                          {tOps("ops.approvals.cancelBtn")}
                        </ToneButton>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1 border-t border-[var(--tone-border-subtle)] pt-2.5 text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                      <div className="flex items-center gap-1.5">
                        {item.status === "approved" ? (
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-success)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <XCircle
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        <span>
                          {item.status === "approved"
                            ? toneLocale === "zh"
                              ? "已确认并放行该操作"
                              : "Action approved and recorded"
                            : toneLocale === "zh"
                              ? "已暂缓或关闭该操作，未产生变更"
                              : "Action declined or closed — no changes applied"}
                        </span>
                      </div>
                      {decisionParts.length > 0 && (
                        <p className="tn-prose-cjk text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-secondary)]">
                          {decisionParts.join(" · ")}
                        </p>
                      )}
                    </div>
                  )}
                </ToneCard>
              </ToneAnimatedItem>
            );
          })}
        </ToneAnimatedList>
      )}

      {/* Floating Batch Triage Bar */}
      <ToneFloatingBar
        open={selectedIds.size > 0}
        position="fixed"
        count={selectedIds.size}
        label={toneLocale === "zh" ? "已选" : "selected"}
        onClear={() => {
          if (!batchBusy) setSelectedIds(new Set());
        }}
        locale={toneLocale}
        className="max-w-[calc(100vw-2rem)]"
      >
        <span className="sr-only">
          {tOps("ops.approvals.selectedCount", { count: selectedIds.size })}
        </span>
        <div className="w-48 sm:w-56">
          <ToneInput
            size="sm"
            value={batchNote}
            onChange={(e) => setBatchNote(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
            }}
            placeholder={tOps("ops.approvals.batchNotePlaceholder")}
            aria-label={tOps("ops.approvals.batchNotePlaceholder")}
          />
        </div>
        <ToneButton
          variant="secondary"
          size="sm"
          loading={batchBusy}
          onClick={() =>
            setConfirmAction({
              kind: "batch",
              decision: "rejected",
              ids: Array.from(selectedIds),
            })
          }
        >
          <X
            aria-hidden="true"
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {tOps("ops.approvals.batchReject")}
        </ToneButton>
        <ToneButton
          variant="primary"
          size="sm"
          loading={batchBusy}
          onClick={() =>
            setConfirmAction({
              kind: "batch",
              decision: "approved",
              ids: Array.from(selectedIds),
            })
          }
        >
          <Check
            aria-hidden="true"
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {tOps("ops.approvals.batchApprove")}
        </ToneButton>
      </ToneFloatingBar>

      {/* High-Risk Approve Slide-to-Confirm Dialog */}
      <ToneDialog
        open={Boolean(
          confirmAction?.kind === "single" &&
          confirmAction.decision === "approved" &&
          confirmDialogProps,
        )}
        onClose={() => {
          if (!confirmBusy) setConfirmAction(null);
        }}
        closeDisabled={confirmBusy}
        title={confirmDialogProps?.title ?? ""}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <ToneButton
            variant="secondary"
            size="sm"
            disabled={confirmBusy}
            onClick={() => setConfirmAction(null)}
          >
            {t("common.cancel")}
          </ToneButton>
        }
      >
        <div className="space-y-4">
          {confirmDialogProps?.message && (
            <p className="text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {confirmDialogProps.message}
            </p>
          )}
          <ToneSlideToConfirm
            size="md"
            disabled={confirmBusy}
            locale={toneLocale}
            ariaLabel={confirmDialogProps?.title}
            label={
              toneLocale === "zh" ? "向右滑动放行高危操作" : "Slide to approve high-risk action"
            }
            onConfirm={handleConfirmPendingAction}
          />
        </div>
      </ToneDialog>

      {/* High-Risk Reject / Batch / Cancel Consequence Confirmation */}
      <ToneConfirmDialog
        open={Boolean(
          confirmAction &&
          confirmDialogProps &&
          !(confirmAction.kind === "single" && confirmAction.decision === "approved"),
        )}
        onClose={() => {
          if (!confirmBusy) setConfirmAction(null);
        }}
        onConfirm={() => void handleConfirmPendingAction()}
        loading={confirmBusy}
        destructive={confirmDialogProps?.destructive}
        title={confirmDialogProps?.title ?? ""}
        message={confirmDialogProps?.message}
        confirmLabel={confirmDialogProps?.confirmLabel}
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />
    </div>
  );
}
