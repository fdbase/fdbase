import { Check, Cpu, LocateFixed, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { ToneAlert } from "@/components/ui/alert";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs } from "@/components/ui/tabs";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData, type TableRevisionItem } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type AnomalyLevel, hasSourceAnchor } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { BatchDiffCell, BatchProposeResponse, CellSource, TableField } from "@/types";

import { extractFriendlySourceName } from "./table-format";
import { TablesDiffRecordCard } from "./TablesDiffRecordCard";
import { TablesRevisionsTab } from "./TablesRevisionsTab";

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

export type StagedBatchWithMeta = BatchProposeResponse & {
  extract_mode?: string;
};

export interface TablesDiffSheetProps {
  open: boolean;
  tableId: string;
  onClose: () => void;
  exceptionOnly: boolean;
  onChangeExceptionOnly: (next: boolean) => void;
  stagedBatch: StagedBatchWithMeta | null;
  pendingBatches?: StagedBatchWithMeta[];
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
  onOpenAiExtract?: () => void;
  onDiscardBatch: () => void | Promise<void>;
  onCommitSelected: (
    acceptedRowKeys: ReadonlySet<string>,
    cellOverrides?: ReadonlyMap<string, Record<string, unknown>>,
  ) => Promise<void>;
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
  onOpenAiExtract,
  onDiscardBatch,
  onCommitSelected,
  onUndoBatch,
  onOpenSourceInspector,
}: TablesDiffSheetProps) {
  const { locale, toneLocale, t } = useI18n();

  const batchId = stagedBatch?.batch_id ?? "";
  const [activeTab, setActiveTab] = useState<"diff" | "revisions">("diff");
  const [rejectedState, setRejectedState] = useState<{ batchId: string; keys: Set<string> }>({
    batchId: "",
    keys: new Set(),
  });
  const [overrideState, setOverrideState] = useState<{
    batchId: string;
    map: Map<string, Record<string, unknown>>;
  }>({ batchId: "", map: new Map() });
  const [editingCellId, setEditingCellId] = useState<string | null>(null);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [pendingUndoBatchId, setPendingUndoBatchId] = useState<string | null>(null);
  const [activeUndoingBatchId, setActiveUndoingBatchId] = useState<string | null>(null);

  const rejectedKeys = useMemo(
    () => (rejectedState.batchId === batchId ? rejectedState.keys : new Set<string>()),
    [batchId, rejectedState],
  );

  const cellOverrides = useMemo(
    () =>
      overrideState.batchId === batchId
        ? overrideState.map
        : new Map<string, Record<string, unknown>>(),
    [batchId, overrideState],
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
          setRevisionsError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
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

  const allVisibleAccepted =
    visibleDiffRows.length > 0 && visibleDiffRows.every((r) => !rejectedKeys.has(r.key));

  const rowActionCounts = useMemo(() => {
    let inserts = 0;
    let updates = 0;
    for (const row of allDiffRows) {
      if (row.action === "insert" || row.action === "create") inserts += 1;
      else updates += 1;
    }
    return { inserts, updates };
  }, [allDiffRows]);

  function toggleRowAccepted(rowKey: string, checked: boolean) {
    setRejectedState((prev) => {
      const base = prev.batchId === batchId ? prev.keys : new Set<string>();
      const next = new Set(base);
      if (checked) next.delete(rowKey);
      else next.add(rowKey);
      return { batchId, keys: next };
    });
  }

  function toggleAllVisible(checked: boolean) {
    setRejectedState((prev) => {
      const base = prev.batchId === batchId ? prev.keys : new Set<string>();
      const next = new Set(base);
      for (const row of visibleDiffRows) {
        if (checked) next.delete(row.key);
        else next.add(row.key);
      }
      return { batchId, keys: next };
    });
  }

  function updateCellOverride(rowKey: string, fieldKey: string, nextVal: unknown) {
    setOverrideState((prev) => {
      const nextMap = new Map(prev.batchId === batchId ? prev.map : []);
      const rowPatch = { ...nextMap.get(rowKey), [fieldKey]: nextVal };
      nextMap.set(rowKey, rowPatch);
      return { batchId, map: nextMap };
    });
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

  const batchOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      pendingBatches.map((b, idx) => ({
        value: b.batch_id,
        label: b.summary_text || `${t("tables.aiDiffBtn")} #${idx + 1}`,
      })),
    [pendingBatches, t],
  );

  const summaryText =
    stagedBatch?.summary_text ||
    (typeof stagedBatch?.summary === "string" ? stagedBatch.summary : "");

  const filteredLiveSourceCells = useMemo(
    () => liveSourceCells.filter((item) => (!exceptionOnly ? true : item.isException)),
    [exceptionOnly, liveSourceCells],
  );

  const isFallbackExtract = stagedBatch?.extract_mode === "heuristic_fallback";

  const structuredBatchDiff = useMemo(() => {
    if (!stagedBatch || allDiffRows.length === 0) return null;
    const beforeObj: Record<string, Record<string, unknown>> = {};
    const afterObj: Record<string, Record<string, unknown>> = {};
    for (const row of allDiffRows) {
      const bRow: Record<string, unknown> = {};
      const aRow: Record<string, unknown> = {};
      const overrides = cellOverrides.get(row.key);
      for (const cell of row.cells) {
        if (cell.before !== undefined) bRow[cell.field_key] = cell.before;
        aRow[cell.field_key] =
          overrides && Object.prototype.hasOwnProperty.call(overrides, cell.field_key)
            ? overrides[cell.field_key]
            : cell.after;
      }
      beforeObj[row.rowLabel] = bRow;
      afterObj[row.rowLabel] = aRow;
    }
    return {
      oldCode: JSON.stringify(beforeObj, null, 2),
      newCode: JSON.stringify(afterObj, null, 2),
    };
  }, [allDiffRows, cellOverrides, stagedBatch]);

  return (
    <>
      <ToneSheet
        open={open}
        onClose={onClose}
        closeDisabled={committingBatch || undoingBatch}
        side="right"
        title={t("tables.diffSheetTitle")}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-2xl"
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
            <div className="flex-1" />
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
                <ToneStatefulButton
                  variant="primary"
                  size="sm"
                  locale={toneLocale}
                  status={committingBatch ? "loading" : "idle"}
                  disabled={selectedCount === 0}
                  idleIcon={
                    <Check
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  idleLabel={t("tables.ext.diffCommitSelected", { count: selectedCount })}
                  loadingLabel={t("tables.diffCommitting")}
                  onClick={() =>
                    void onCommitSelected(
                      acceptedKeys,
                      cellOverrides.size > 0 ? cellOverrides : undefined,
                    )
                  }
                  className="tone-tabular"
                />
              </>
            )}
          </>
        }
      >
        <div className="space-y-4">
          {error && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={t("tables.diff.reviewFailedTitle")}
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
                { value: "revisions", label: t("tables.ext.revisions") },
              ]}
            />

            <div className="flex flex-wrap items-center gap-2">
              {activeTab === "diff" && onOpenAiExtract && stagedBatch && (
                <ToneButton variant="secondary" size="xs" onClick={onOpenAiExtract}>
                  <Cpu className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  {t("tables.diff.newExtract")}
                </ToneButton>
              )}
              {activeTab === "diff" && (
                <ToneSwitch
                  checked={exceptionOnly}
                  onCheckedChange={onChangeExceptionOnly}
                  label={t("tables.exceptionOnly")}
                />
              )}
            </div>
          </div>

          <ToneTransitionPanel activeKey={activeTab} direction={activeTab === "diff" ? -1 : 1}>
            {activeTab === "revisions" ? (
              <TablesRevisionsTab
                loadingRevisions={loadingRevisions}
                revisionsError={revisionsError}
                revisions={revisions}
                fieldMap={fieldMap}
                recordNumberMap={recordNumberMap}
                undoingBatch={undoingBatch}
                activeUndoingBatchId={activeUndoingBatchId}
                onRetry={() => setRevRetryTick((n) => n + 1)}
                onRequestUndoBatch={setPendingUndoBatchId}
              />
            ) : stagedBatch ? (
              <div className="space-y-3">
                {batchOptions.length > 1 && onSelectBatch && (
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={stagedBatch.batch_id}
                    options={batchOptions}
                    aria-label={t("tables.ext.batchProposalSwitch")}
                    onValueChange={onSelectBatch}
                  />
                )}

                {isFallbackExtract && (
                  <ToneAlert
                    tone="warning"
                    locale={toneLocale}
                    title={t("tables.diff.fallbackTitle")}
                  >
                    {t("tables.extract.fallbackNotice")}
                  </ToneAlert>
                )}

                {exceptionOnly && hiddenAcceptedCount > 0 && (
                  <ToneAlert
                    tone="info"
                    locale={toneLocale}
                    title={t("tables.diff.normalHiddenTitle")}
                  >
                    <span className="tone-tabular">
                      {t("tables.ext.diffCommitNoticeFiltered", {
                        total: selectedCount,
                        hidden: hiddenAcceptedCount,
                      })}
                    </span>
                  </ToneAlert>
                )}

                <ToneApprovalCard
                  title={summaryText || t("tables.diffSheetTitle")}
                  riskLevel={
                    diffStats.critical > 0 ? "high" : diffStats.warning > 0 ? "medium" : "low"
                  }
                  scope={[
                    ...(rowActionCounts.inserts > 0
                      ? [t("tables.diff.summaryInsert", { count: rowActionCounts.inserts })]
                      : []),
                    ...(rowActionCounts.updates > 0
                      ? [t("tables.diff.summaryUpdate", { count: rowActionCounts.updates })]
                      : []),
                    ...(stagedBatch.extract_mode
                      ? [
                          isFallbackExtract
                            ? t("tables.extract.modeFallback")
                            : t("tables.extract.modeLlm"),
                        ]
                      : []),
                  ]}
                  parameters={[
                    {
                      key: t("tables.diff.selectedRows", {
                        selected: selectedCount,
                        total: allDiffRows.length,
                      }),
                      value:
                        diffStats.exceptions > 0
                          ? t("tables.diffTrafficLight", {
                              critical: diffStats.critical,
                              warning: diffStats.warning,
                            })
                          : t("tables.exceptionSummary", {
                              total: diffStats.total,
                              exceptions: diffStats.exceptions,
                            }),
                    },
                  ]}
                  status="pending"
                  loading={committingBatch}
                  onApprove={() => {
                    if (selectedCount > 0) {
                      void onCommitSelected(
                        acceptedKeys,
                        cellOverrides.size > 0 ? cellOverrides : undefined,
                      );
                    }
                  }}
                  onReject={() => setDiscardConfirmOpen(true)}
                  locale={toneLocale}
                />

                {structuredBatchDiff && (
                  <ToneCollapsible
                    trigger={
                      <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                        {t("tables.diff.viewStructuredJson")}
                      </span>
                    }
                  >
                    <ToneDiffViewer
                      filename={`proposal-${stagedBatch.batch_id.slice(0, 8)}.json`}
                      oldCode={structuredBatchDiff.oldCode}
                      newCode={structuredBatchDiff.newCode}
                      collapseThreshold={0}
                      locale={toneLocale}
                      className="mt-1.5"
                    />
                  </ToneCollapsible>
                )}

                {visibleDiffRows.length > 0 && (
                  <div className="flex items-center justify-between gap-2 px-0.5 text-[length:var(--tone-text-xs)]">
                    <ToneCheckbox
                      size="sm"
                      checked={allVisibleAccepted}
                      onCheckedChange={(checked) => toggleAllVisible(checked)}
                      label={t("tables.diff.selectAll")}
                    />
                    <span className="tone-tabular text-[var(--tone-ink-muted)]">
                      {t("tables.diff.selectedRows", {
                        selected: selectedCount,
                        total: allDiffRows.length,
                      })}
                    </span>
                  </div>
                )}

                <div className="space-y-3">
                  {visibleDiffRows.map((row) => (
                    <TablesDiffRecordCard
                      key={row.key}
                      tableId={tableId}
                      row={row}
                      isAccepted={!rejectedKeys.has(row.key)}
                      fieldMap={fieldMap}
                      rowOverrides={cellOverrides.get(row.key)}
                      editingCellId={editingCellId}
                      onToggleRowAccepted={toggleRowAccepted}
                      onSetEditingCellId={setEditingCellId}
                      onUpdateCellOverride={updateCellOverride}
                      onOpenSourceInspector={onOpenSourceInspector}
                    />
                  ))}
                </div>

                {exceptionOnly && diffStats.exceptions === 0 && (
                  <ToneAlert
                    tone="success"
                    locale={toneLocale}
                    title={t("tables.diff.noAnomaliesTitle")}
                  >
                    {t("tables.diffNoExceptions")}
                  </ToneAlert>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <ToneEmptyState
                  compact
                  illustration="empty"
                  title={t("tables.diffNoChanges")}
                  description={t("tables.ext.diffNoChangesGuide")}
                  action={
                    onOpenAiExtract ? (
                      <ToneButton variant="primary" size="sm" onClick={onOpenAiExtract}>
                        <Cpu
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("tables.diff.emptyAction")}
                      </ToneButton>
                    ) : undefined
                  }
                />

                {filteredLiveSourceCells.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                      {t("tables.diffRowCellsReview")}
                    </h4>
                    <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]">
                      {filteredLiveSourceCells.map((item) => {
                        const friendlyName = extractFriendlySourceName(item.source, locale);
                        const hasSrc = hasSourceAnchor(item.source);
                        const isCrit = item.anomalyLevel === "critical";
                        const isWarn = item.anomalyLevel === "warning";
                        return (
                          <div
                            key={item.key}
                            className={toneCn(
                              "space-y-1 px-3 py-2.5 text-[length:var(--tone-text-sm)]",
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
                            <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                              {item.displayValue}
                            </div>
                            {hasSrc && item.source && (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                className="h-6 px-0 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                                onClick={() =>
                                  onOpenSourceInspector({
                                    rowLabel: item.rowLabel,
                                    fieldName: item.field.name,
                                    displayValue: item.displayValue,
                                    source: item.source!,
                                    anomalyLevel: item.anomalyLevel,
                                    anomalyReason: item.anomalyReason,
                                  })
                                }
                              >
                                <LocateFixed
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {friendlyName}
                                {item.source.page ? ` · p.${item.source.page}` : ""}
                              </ToneButton>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </ToneTransitionPanel>
        </div>
      </ToneSheet>

      <ToneConfirmDialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          void onDiscardBatch();
        }}
        title={t("tables.ext.diffDiscardConfirmTitle")}
        message={t("tables.ext.diffDiscardConfirmMsg")}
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
        title={t("tables.ext.undoBatchConfirmTitle")}
        message={
          pendingUndoBatchId
            ? t("tables.ext.undoBatchConfirmMsg", { id: pendingUndoBatchId.slice(0, 8) })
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
