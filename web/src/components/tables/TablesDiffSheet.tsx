import { History, LocateFixed, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { isAbortError } from "@/api";

import {
  ToneDiffViewer,
  type ToneDiffHunk,
  type ToneDiffLine,
} from "@/components/tone/diff-viewer";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs } from "@/components/ui/tabs";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { apiData, type TableRevisionItem } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { useDataT } from "@/lib/api-data";
import { type AnomalyLevel, hasSourceAnchor, resolveSourceRelPath } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { BatchDiffCell, BatchProposeResponse, CellSource, TableField } from "@/types";

export interface NormalizedDiffRow {
  key: string;
  recordId?: string;
  rowLabel: string;
  action: string;
  cells: Array<BatchDiffCell & { isException: boolean; anomalyLevel: AnomalyLevel }>;
}

export interface LiveSourceCellItem {
  key: string;
  rowLabel: string;
  field: TableField;
  value: unknown;
  displayValue: string;
  source?: CellSource;
  isException: boolean;
  anomalyLevel: AnomalyLevel;
  anomalyReason?: string;
}

interface TablesDiffSheetProps {
  open: boolean;
  tableId: string;
  onClose: () => void;
  exceptionOnly: boolean;
  onChangeExceptionOnly: (next: boolean) => void;
  stagedBatch: BatchProposeResponse | null;
  pendingBatches?: BatchProposeResponse[];
  onSelectBatch?: (batchId: string) => void;
  allDiffRows: NormalizedDiffRow[];
  visibleDiffRows: NormalizedDiffRow[];
  diffStats: { total: number; exceptions: number; critical: number; warning: number };
  liveSourceCells: LiveSourceCellItem[];
  fieldMap: ReadonlyMap<string, TableField>;
  recordNumberMap?: ReadonlyMap<string, number>;
  committingBatch: boolean;
  lastCommittedBatch: { batchId: string; count: number } | null;
  undoingBatch: boolean;
  error?: string | null;
  onDismissError?: () => void;
  onDiscardBatch: () => void | Promise<void>;
  onCommitSelected: (acceptedRowKeys: ReadonlySet<string>) => Promise<void>;
  onUndoBatch: (batchId: string) => Promise<boolean | void>;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
}

export function TablesDiffSheet({
  open,
  tableId,
  onClose,
  exceptionOnly,
  onChangeExceptionOnly,
  stagedBatch,
  pendingBatches = [],
  onSelectBatch,
  allDiffRows,
  visibleDiffRows,
  diffStats,
  liveSourceCells,
  fieldMap,
  recordNumberMap,
  committingBatch,
  lastCommittedBatch,
  undoingBatch,
  error,
  onDismissError,
  onDiscardBatch,
  onCommitSelected,
  onUndoBatch,
  onOpenSourceInspector,
}: TablesDiffSheetProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const batchId = stagedBatch?.batch_id ?? "";
  const [activeTab, setActiveTab] = useState<"diff" | "revisions">("diff");
  const [rejectedState, setRejectedState] = useState<{ batchId: string; keys: Set<string> }>({
    batchId: "",
    keys: new Set(),
  });
  const [pendingState, setPendingState] = useState<{ batchId: string; keys: Set<string> }>({
    batchId: "",
    keys: new Set(),
  });
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [pendingUndoBatchId, setPendingUndoBatchId] = useState<string | null>(null);
  const [activeUndoingBatchId, setActiveUndoingBatchId] = useState<string | null>(null);

  const rejectedKeys = useMemo(
    () => (rejectedState.batchId === batchId ? rejectedState.keys : new Set<string>()),
    [batchId, rejectedState],
  );
  const pendingDecisionKeys = useMemo(
    () => (pendingState.batchId === batchId ? pendingState.keys : new Set<string>()),
    [batchId, pendingState],
  );

  const [revisions, setRevisions] = useState<TableRevisionItem[]>([]);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [revRetryTick, setRevRetryTick] = useState(0);
  const [loadedRevKey, setLoadedRevKey] = useState<string | null>(null);
  const activeRevKey =
    open && activeTab === "revisions" && tableId ? `${tableId}:${revRetryTick}` : null;
  const loadingRevisions = activeRevKey !== null && loadedRevKey !== activeRevKey;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (!activeRevKey || !tableId) return;
    let active = true;
    const controller = new AbortController();
    apiData
      .listTableRevisions(tableId, { signal: controller.signal })
      .then((list) => {
        if (active) {
          setRevisions(list);
          setRevisionsError(null);
        }
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setRevisions([]);
          setRevisionsError(err instanceof Error ? err.message : tRef.current("tables.loadFailed"));
        }
      })
      .finally(() => {
        if (active) setLoadedRevKey(activeRevKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeRevKey, tableId]);

  // Compute accepted rows across the FULL staged batch so exception-only view never silently drops clean rows.
  const acceptedKeys = useMemo(() => {
    const out = new Set<string>();
    for (const row of allDiffRows) {
      if (!rejectedKeys.has(row.key)) out.add(row.key);
    }
    return out;
  }, [allDiffRows, rejectedKeys]);
  const selectedCount = acceptedKeys.size;
  const visibleRowKeys = useMemo(
    () => new Set(visibleDiffRows.map((row) => row.key)),
    [visibleDiffRows],
  );
  const hiddenAcceptedCount = useMemo(() => {
    let count = 0;
    for (const key of acceptedKeys) {
      if (!visibleRowKeys.has(key)) count += 1;
    }
    return count;
  }, [acceptedKeys, visibleRowKeys]);

  function handleHunkDecision(hunkId: string, decision: "accepted" | "rejected" | "pending") {
    setRejectedState((prev) => {
      const base = prev.batchId === batchId ? prev.keys : new Set<string>();
      const next = new Set(base);
      if (decision === "rejected") next.add(hunkId);
      else next.delete(hunkId);
      return { batchId, keys: next };
    });
    setPendingState((prev) => {
      const base = prev.batchId === batchId ? prev.keys : new Set<string>();
      const next = new Set(base);
      if (decision === "pending") next.add(hunkId);
      else next.delete(hunkId);
      return { batchId, keys: next };
    });
  }

  function formatRawDiffValue(val: unknown): string {
    if (val === undefined || val === null) return "—";
    if (Array.isArray(val)) return val.map((v) => String(v ?? "")).join(", ") || "—";
    return typeof val === "object" ? JSON.stringify(val) : String(val);
  }

  async function runUndoConfirmed(targetBatchId: string) {
    setPendingUndoBatchId(null);
    setActiveUndoingBatchId(targetBatchId);
    try {
      const ok = await onUndoBatch(targetBatchId);
      if (ok !== false) {
        setRevRetryTick((n) => n + 1);
      }
    } finally {
      setActiveUndoingBatchId(null);
    }
  }

  const stagedDiffHunks = useMemo<ToneDiffHunk[]>(() => {
    return visibleDiffRows.map((row) => {
      const lines: ToneDiffLine[] = [];
      const isInsert = row.action === "insert" || row.action === "create";
      const actionLabel = isInsert
        ? td("tables.ext.diffActionInsert")
        : td("tables.ext.diffActionUpdate");
      let lineNum = 1;
      for (const cell of row.cells) {
        const field = fieldMap.get(cell.field_key);
        const label = field?.name || cell.field_key;
        if (!isInsert) {
          lines.push({
            kind: "del",
            oldLine: lineNum,
            content: `${label}: ${formatRawDiffValue(cell.before)}`,
          });
        }
        lines.push({
          kind: "add",
          newLine: lineNum,
          content: `${label}: ${formatRawDiffValue(cell.after)}`,
        });
        lineNum += 1;
      }
      const decision: ToneDiffHunk["decision"] = rejectedKeys.has(row.key)
        ? "rejected"
        : pendingDecisionKeys.has(row.key)
          ? "pending"
          : "accepted";
      return {
        id: row.key,
        header: `${row.rowLabel} · ${actionLabel}`,
        lines,
        decision,
      };
    });
  }, [fieldMap, pendingDecisionKeys, rejectedKeys, td, visibleDiffRows]);

  const revisionTimelineItems = useMemo<ToneTimelineItem[]>(() => {
    const actorLabelFor = (actorType?: string) => {
      switch (actorType) {
        case "agent":
          return td("tables.ext.actorAgent");
        case "workflow":
          return td("tables.ext.actorWorkflow");
        case "import":
          return td("tables.ext.actorImport");
        case "system":
          return td("tables.ext.actorSystem");
        default:
          return td("tables.ext.actorUser");
      }
    };
    return revisions.map((rev) => {
      const revKey = String(rev.id);
      const batchIdStr = rev.batch_id ? String(rev.batch_id) : "";
      const changedKeys = Array.from(
        new Set([...Object.keys(rev.before_diff ?? {}), ...Object.keys(rev.after_diff ?? {})]),
      );
      const oldCode = changedKeys
        .map((k) => {
          const field = fieldMap.get(k);
          return `${field?.name || k}: ${formatRawDiffValue(rev.before_diff?.[k])}`;
        })
        .join("\n");
      const newCode = changedKeys
        .map((k) => {
          const field = fieldMap.get(k);
          return `${field?.name || k}: ${formatRawDiffValue(rev.after_diff?.[k])}`;
        })
        .join("\n");

      const recNum = recordNumberMap?.get(String(rev.record_id));
      const recLabel =
        recNum !== undefined ? `#${recNum}` : `rec:${String(rev.record_id).slice(0, 8)}`;

      return {
        id: revKey,
        title: `#${revKey} · v${rev.data_version}`,
        time: rev.created_at
          ? new Date(rev.created_at).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
          : "",
        icon: <History size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: <ToneBadge tone="neutral">{actorLabelFor(rev.actor_type)}</ToneBadge>,
        detail: `${recLabel}${batchIdStr ? ` · ${batchIdStr.slice(0, 10)}` : ""}`,
        meta: (
          <div className="space-y-2">
            {batchIdStr && (
              <div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={undoingBatch && activeUndoingBatchId === batchIdStr}
                  disabled={undoingBatch}
                  onClick={() => setPendingUndoBatchId(batchIdStr)}
                >
                  <RotateCcw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.undoAction")}
                </ToneButton>
              </div>
            )}
            {changedKeys.length > 0 && (
              <ToneCollapsible
                trigger={
                  <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {changedKeys
                      .slice(0, 3)
                      .map((k) => fieldMap.get(k)?.name || k)
                      .join(", ")}
                    {changedKeys.length > 3 ? ` +${changedKeys.length - 3}` : ""}
                  </span>
                }
              >
                <ToneDiffViewer
                  filename={`#${revKey}`}
                  oldCode={oldCode}
                  newCode={newCode}
                  collapseThreshold={0}
                  locale={toneLocale}
                  className="mt-1.5"
                />
              </ToneCollapsible>
            )}
          </div>
        ),
      };
    });
  }, [activeUndoingBatchId, fieldMap, recordNumberMap, revisions, t, td, toneLocale, undoingBatch]);

  const batchOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      pendingBatches.map((b, idx) => ({
        value: b.batch_id,
        label: b.summary_text || `#${idx + 1} · ${b.batch_id.slice(0, 10)}`,
      })),
    [pendingBatches],
  );

  const summaryText =
    stagedBatch?.summary_text ||
    (typeof stagedBatch?.summary === "string" ? stagedBatch.summary : "");

  const filteredLiveSourceCells = useMemo(
    () => liveSourceCells.filter((item) => (!exceptionOnly ? true : item.isException)),
    [exceptionOnly, liveSourceCells],
  );

  return (
    <>
      <ToneSheet
        open={open}
        onClose={onClose}
        closeDisabled={committingBatch || undoingBatch}
        side="right"
        title={t("tables.diffSheetTitle")}
        locale={toneLocale}
        className="max-w-xl"
        footer={
          <>
            {lastCommittedBatch && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={undoingBatch && activeUndoingBatchId === lastCommittedBatch.batchId}
                disabled={undoingBatch}
                onClick={() => setPendingUndoBatchId(lastCommittedBatch.batchId)}
              >
                <RotateCcw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {undoingBatch ? t("tables.undoing") : t("tables.undoAction")}
              </ToneButton>
            )}
            {stagedBatch && activeTab === "diff" && (
              <>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  disabled={committingBatch}
                  onClick={() => setDiscardConfirmOpen(true)}
                >
                  {t("tables.diffDiscard")}
                </ToneButton>
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={committingBatch}
                  disabled={selectedCount === 0}
                  onClick={() => void onCommitSelected(acceptedKeys)}
                  className="tone-tabular"
                >
                  {committingBatch
                    ? t("tables.diffCommitting")
                    : td("tables.ext.diffCommitSelected", { count: selectedCount })}
                </ToneButton>
              </>
            )}
          </>
        }
      >
        <div className="space-y-4">
          {error && (
            <ToneAlert
              tone="destructive"
              dismissible={Boolean(onDismissError)}
              onDismiss={onDismissError}
            >
              {error}
            </ToneAlert>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] pb-3">
            <ToneTabs<"diff" | "revisions">
              size="sm"
              aria-label={t("tables.diffSheetTitle")}
              value={activeTab}
              onChange={setActiveTab}
              locale={toneLocale}
              items={[
                { value: "diff", label: t("tables.aiDiffBtn") },
                { value: "revisions", label: td("tables.ext.revisions") },
              ]}
            />

            {activeTab === "diff" && (
              <ToneSwitch
                checked={exceptionOnly}
                onCheckedChange={onChangeExceptionOnly}
                label={t("tables.exceptionOnly")}
              />
            )}
          </div>

          {activeTab === "revisions" ? (
            loadingRevisions ? (
              <div className="py-4">
                <ToneSkeleton variant="text" lines={5} />
              </div>
            ) : revisionsError ? (
              <ToneAlert
                tone="destructive"
                action={
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={() => setRevRetryTick((n) => n + 1)}
                  >
                    {t("common.refresh")}
                  </ToneButton>
                }
              >
                {revisionsError}
              </ToneAlert>
            ) : revisions.length === 0 ? (
              <ToneEmptyState
                compact
                illustration="empty"
                title={td("tables.ext.revisionsEmpty")}
              />
            ) : (
              <ToneTimeline items={revisionTimelineItems} className="tone-tabular" />
            )
          ) : stagedBatch ? (
            <div className="space-y-3">
              {batchOptions.length > 1 && onSelectBatch && (
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={stagedBatch.batch_id}
                  options={batchOptions}
                  aria-label={td("tables.ext.batchProposalSwitch")}
                  onValueChange={onSelectBatch}
                />
              )}

              {exceptionOnly && hiddenAcceptedCount > 0 && (
                <ToneAlert tone="info">
                  <span className="tone-tabular">
                    {td("tables.ext.diffCommitNoticeFiltered", {
                      total: selectedCount,
                      hidden: hiddenAcceptedCount,
                    })}
                  </span>
                </ToneAlert>
              )}

              {summaryText && (
                <p className="tn-prose-cjk text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                  {summaryText}
                </p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                <span className="tone-tabular font-mono">
                  {t("tables.diffBatchId", { id: stagedBatch.batch_id.slice(0, 12) })}
                </span>
                <ToneBadge
                  tone={
                    diffStats.critical > 0
                      ? "destructive"
                      : diffStats.warning > 0
                        ? "warning"
                        : "success"
                  }
                  className="tone-tabular"
                >
                  {diffStats.exceptions > 0
                    ? t("tables.diffTrafficLight", {
                        critical: diffStats.critical,
                        warning: diffStats.warning,
                      })
                    : t("tables.exceptionSummary", {
                        total: diffStats.total,
                        exceptions: diffStats.exceptions,
                      })}
                </ToneBadge>
              </div>

              {stagedDiffHunks.length > 0 && (
                <ToneDiffViewer
                  filename={stagedBatch.batch_id.slice(0, 12)}
                  hunks={stagedDiffHunks}
                  collapseThreshold={0}
                  onDecision={handleHunkDecision}
                  onApplyAll={() => {
                    setRejectedState({ batchId, keys: new Set() });
                    setPendingState({ batchId, keys: new Set() });
                  }}
                  locale={toneLocale}
                />
              )}

              {visibleDiffRows.some((row) =>
                row.cells.some((c) => c.isException || hasSourceAnchor(c.source)),
              ) && (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] pt-1">
                  {visibleDiffRows.flatMap((row) =>
                    row.cells
                      .filter((cell) => cell.isException || hasSourceAnchor(cell.source))
                      .map((cell) => {
                        const field = fieldMap.get(cell.field_key);
                        const sourcePath = resolveSourceRelPath(cell.source);
                        const hasSrc = hasSourceAnchor(cell.source);
                        const isCrit = cell.anomalyLevel === "critical";
                        const isWarn = cell.anomalyLevel === "warning";
                        const afterText = formatRawDiffValue(cell.after);

                        return (
                          <div
                            key={`${row.key}:${cell.field_key}`}
                            className={toneCn(
                              "space-y-1 border-l-2 py-2.5 pl-3 text-[length:var(--tone-text-sm)]",
                              isCrit
                                ? "border-l-[var(--tone-danger)]"
                                : isWarn
                                  ? "border-l-[var(--tone-warning)]"
                                  : "border-l-[var(--tone-border)]",
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-[var(--tone-ink)]">
                                {row.rowLabel} · {field?.name || cell.field_key}
                              </span>
                              <div className="flex items-center gap-1.5">
                                {typeof cell.confidence === "number" && (
                                  <span className="tone-tabular font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                    {Math.round(cell.confidence * 100)}%
                                  </span>
                                )}
                                {cell.isException && (
                                  <ToneBadge tone={isCrit ? "destructive" : "warning"}>
                                    {isCrit
                                      ? t("tables.anomalyCriticalFlag")
                                      : t("tables.anomalyWarningFlag")}
                                  </ToneBadge>
                                )}
                              </div>
                            </div>
                            {cell.reason && (
                              <p
                                className={toneCn(
                                  "text-[length:var(--tone-text-caption)]",
                                  isCrit
                                    ? "text-[var(--tone-danger-ink)]"
                                    : "text-[var(--tone-warning-ink)]",
                                )}
                              >
                                {cell.reason}
                              </p>
                            )}
                            {hasSrc && cell.source && (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                onClick={() => {
                                  onClose();
                                  onOpenSourceInspector({
                                    rowLabel: row.rowLabel,
                                    fieldName: field?.name || cell.field_key,
                                    displayValue: afterText,
                                    source: cell.source!,
                                    anomalyLevel: cell.anomalyLevel,
                                    anomalyReason: cell.reason,
                                  });
                                }}
                                className="px-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                              >
                                <LocateFixed
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {sourcePath ||
                                  cell.source.source_uri ||
                                  t("tables.openBboxPreview")}
                                {cell.source.page ? ` · p.${cell.source.page}` : ""}
                              </ToneButton>
                            )}
                          </div>
                        );
                      }),
                  )}
                </div>
              )}

              {exceptionOnly && diffStats.exceptions === 0 && (
                <ToneAlert tone="success">{t("tables.diffNoExceptions")}</ToneAlert>
              )}
            </div>
          ) : liveSourceCells.length === 0 ? (
            <ToneEmptyState
              compact
              illustration="empty"
              title={t("tables.diffNoChanges")}
              description={td("tables.ext.diffNoChangesGuide")}
            />
          ) : (
            <div className="space-y-4">
              <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {td("tables.ext.diffNoChangesGuide")}
              </p>

              {filteredLiveSourceCells.length === 0 ? (
                <ToneEmptyState
                  compact
                  illustration="empty"
                  title={td("tables.ext.diffNoMatchingLiveCells")}
                />
              ) : (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {filteredLiveSourceCells.map((item) => {
                    const sourcePath = resolveSourceRelPath(item.source);
                    const hasSrc = hasSourceAnchor(item.source);
                    const isCrit = item.anomalyLevel === "critical";
                    const isWarn = item.anomalyLevel === "warning";
                    return (
                      <div
                        key={item.key}
                        className={toneCn(
                          "space-y-1 py-3 pl-3 text-[length:var(--tone-text-sm)]",
                          isCrit && "border-l-2 border-l-[var(--tone-danger)]",
                          isWarn && "border-l-2 border-l-[var(--tone-warning)]",
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="tone-tabular font-medium text-[var(--tone-ink)]">
                            {item.rowLabel} · {item.field.name}
                          </span>
                          {item.isException && (
                            <ToneBadge tone={isCrit ? "destructive" : "warning"}>
                              {isCrit
                                ? t("tables.anomalyCriticalFlag")
                                : t("tables.anomalyWarningFlag")}
                            </ToneBadge>
                          )}
                        </div>
                        <div className="tone-tabular font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                          {item.displayValue}
                        </div>
                        {hasSrc && item.source && (
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            className="px-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                            onClick={() => {
                              onClose();
                              onOpenSourceInspector({
                                rowLabel: item.rowLabel,
                                fieldName: item.field.name,
                                displayValue: item.displayValue,
                                source: item.source!,
                                anomalyLevel: item.anomalyLevel,
                                anomalyReason: item.anomalyReason,
                              });
                            }}
                          >
                            <LocateFixed
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {sourcePath || t("tables.openBboxPreview")}
                          </ToneButton>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </ToneSheet>

      <ToneConfirmDialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          void onDiscardBatch();
        }}
        title={td("tables.ext.diffDiscardConfirmTitle")}
        message={td("tables.ext.diffDiscardConfirmMsg")}
        confirmLabel={t("tables.diffDiscard")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={pendingUndoBatchId !== null}
        onClose={() => {
          if (!undoingBatch) setPendingUndoBatchId(null);
        }}
        onConfirm={() => {
          if (pendingUndoBatchId) void runUndoConfirmed(pendingUndoBatchId);
        }}
        title={td("tables.ext.undoBatchConfirmTitle")}
        message={
          pendingUndoBatchId
            ? td("tables.ext.undoBatchConfirmMsg", { id: pendingUndoBatchId.slice(0, 12) })
            : undefined
        }
        confirmLabel={t("tables.undoAction")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={undoingBatch}
        locale={toneLocale}
      />
    </>
  );
}
