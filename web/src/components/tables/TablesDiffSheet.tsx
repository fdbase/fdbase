import { ArrowRight, Check, Cpu, History, LocateFixed, Pencil, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { isAbortError } from "@/api";
import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { ToneInlineReview } from "@/components/tone/inline-review";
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
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs } from "@/components/ui/tabs";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData, type TableRevisionItem, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type AnomalyLevel, hasSourceAnchor } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type {
  BatchDiffCell,
  BatchProposeResponse,
  CellSource,
  TableField,
  TableRecord,
} from "@/types";
import { TableCellDisplay } from "./table-cells";
import { extractFriendlySourceName, formatCellValue, isFormulaField } from "./table-format";
import { TableFieldEditor } from "./TableFieldEditor";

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

const EMPTY_RECORD_STUB = {
  id: "",
  auto_number: 0,
  data: {},
  data_version: 0,
} as TableRecord;

function formatCompactValue(field: TableField | undefined, val: unknown, locale: string): string {
  if (val === undefined || val === null || val === "") return "—";
  if (field) return formatCellValue(field, val, EMPTY_RECORD_STUB, locale);
  if (Array.isArray(val)) return val.map((v) => String(v ?? "")).join(", ") || "—";
  return typeof val === "object" ? JSON.stringify(val) : String(val);
}

interface GroupedRevisionBatch {
  id: string;
  batchId?: string;
  actorType: string;
  actorName?: string;
  createdAt: string;
  items: TableRevisionItem[];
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
  const td = useDataT();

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

  // Group revisions by batch_id so a multi-row AI/import batch renders as one clean entry with a single Undo button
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

    const grouped: GroupedRevisionBatch[] = [];
    const batchGroupMap = new Map<string, GroupedRevisionBatch>();

    for (const rev of revisions) {
      const bId = rev.batch_id ? String(rev.batch_id).trim() : "";
      if (bId) {
        const existing = batchGroupMap.get(bId);
        if (existing) {
          existing.items.push(rev);
          continue;
        }
        const entry: GroupedRevisionBatch = {
          id: `batch-${bId}`,
          batchId: bId,
          actorType: rev.actor_type,
          actorName: rev.actor_name,
          createdAt: rev.created_at,
          items: [rev],
        };
        batchGroupMap.set(bId, entry);
        grouped.push(entry);
      } else {
        grouped.push({
          id: `rev-${rev.id}`,
          actorType: rev.actor_type,
          actorName: rev.actor_name,
          createdAt: rev.created_at,
          items: [rev],
        });
      }
    }

    return grouped.map((group) => {
      const first = group.items[0]!;
      const actorBadgeTone = group.actorType === "agent" ? "ai" : "neutral";
      const actorTitle = group.actorName?.trim() || actorLabelFor(group.actorType);
      const recordIds = Array.from(new Set(group.items.map((i) => String(i.record_id))));
      const recSummary =
        recordIds.length === 1
          ? (() => {
              const num = recordNumberMap?.get(recordIds[0]!);
              return num !== undefined
                ? `#${num} · v${first.data_version}`
                : `v${first.data_version}`;
            })()
          : t("tables.diff.batchRecordsCount", { count: recordIds.length });

      return {
        id: group.id,
        title: `${actorTitle} · ${recSummary}`,
        time: group.createdAt
          ? new Date(group.createdAt).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
          : "",
        icon: <History size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: <ToneBadge tone={actorBadgeTone}>{actorLabelFor(group.actorType)}</ToneBadge>,
        meta: (
          <div className="space-y-2">
            {group.batchId && (
              <div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={undoingBatch && activeUndoingBatchId === group.batchId}
                  disabled={undoingBatch}
                  onClick={() => setPendingUndoBatchId(group.batchId!)}
                >
                  <RotateCcw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.diff.undoBatch")}
                </ToneButton>
              </div>
            )}
            <ToneCollapsible
              defaultOpen={
                group.items.length === 1 && Object.keys(first.after_diff ?? {}).length <= 3
              }
              trigger={
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {group.items
                    .flatMap((rev) =>
                      Array.from(
                        new Set([
                          ...Object.keys(rev.before_diff ?? {}),
                          ...Object.keys(rev.after_diff ?? {}),
                        ]),
                      ),
                    )
                    .filter((k, idx, arr) => arr.indexOf(k) === idx)
                    .slice(0, 4)
                    .map((k) => fieldMap.get(k)?.name || k)
                    .join("、")}
                </span>
              }
            >
              <div className="mt-1.5 space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 p-2.5 text-[length:var(--tone-text-xs)]">
                {group.items.map((rev) => {
                  const recNum = recordNumberMap?.get(String(rev.record_id));
                  const changedKeys = Array.from(
                    new Set([
                      ...Object.keys(rev.before_diff ?? {}),
                      ...Object.keys(rev.after_diff ?? {}),
                    ]),
                  );
                  return (
                    <div key={rev.id} className="space-y-1">
                      {group.items.length > 1 && (
                        <div className="tone-tabular font-mono font-medium text-[var(--tone-ink-muted)]">
                          {recNum !== undefined ? `#${recNum}` : `v${rev.data_version}`}
                        </div>
                      )}
                      {changedKeys.map((fk) => {
                        const field = fieldMap.get(fk);
                        const beforeTxt = formatCompactValue(field, rev.before_diff?.[fk], locale);
                        const afterTxt = formatCompactValue(field, rev.after_diff?.[fk], locale);
                        return (
                          <div
                            key={`${rev.id}:${fk}`}
                            className="flex flex-wrap items-baseline justify-between gap-2"
                          >
                            <span className="text-[var(--tone-ink-muted)]">
                              {field?.name || fk}
                            </span>
                            <span className="tone-tabular inline-flex flex-wrap items-center gap-1.5">
                              {beforeTxt !== "—" && (
                                <>
                                  <span className="text-[var(--tone-ink-faint)] line-through">
                                    {beforeTxt}
                                  </span>
                                  <ArrowRight
                                    className="h-3 w-3 text-[var(--tone-ink-faint)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                </>
                              )}
                              <span className="font-medium text-[var(--tone-ink)]">{afterTxt}</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </ToneCollapsible>
          </div>
        ),
      };
    });
  }, [
    activeUndoingBatchId,
    fieldMap,
    locale,
    recordNumberMap,
    revisions,
    t,
    td,
    toneLocale,
    undoingBatch,
  ]);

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
                  idleLabel={td("tables.ext.diffCommitSelected", { count: selectedCount })}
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
              title={toneLocale === "zh" ? "变更审查操作失败" : "Change review failed"}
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
              loadingRevisions ? (
                <div className="py-4">
                  <ToneSkeleton variant="text" lines={5} />
                </div>
              ) : revisionsError ? (
                <ToneAlert
                  tone="destructive"
                  locale={toneLocale}
                  title={toneLocale === "zh" ? "加载版本历史失败" : "Failed to load revisions"}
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

                {isFallbackExtract && (
                  <ToneAlert
                    tone="warning"
                    locale={toneLocale}
                    title={toneLocale === "zh" ? "已使用兜底规则抽取" : "Fallback extraction used"}
                  >
                    {t("tables.extract.fallbackNotice")}
                  </ToneAlert>
                )}

                {exceptionOnly && hiddenAcceptedCount > 0 && (
                  <ToneAlert
                    tone="info"
                    locale={toneLocale}
                    title={toneLocale === "zh" ? "已隐藏正常变更项" : "Normal changes hidden"}
                  >
                    <span className="tone-tabular">
                      {td("tables.ext.diffCommitNoticeFiltered", {
                        total: selectedCount,
                        hidden: hiddenAcceptedCount,
                      })}
                    </span>
                  </ToneAlert>
                )}

                {/* Official ToneApprovalCard summarizing the staged AI proposal */}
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
                        {toneLocale === "zh"
                          ? "查看结构化 JSON 变更对比"
                          : "View structured JSON diff"}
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

                {/* Select-all header */}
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

                {/* Business-Grade Record Review Cards */}
                <div className="space-y-3">
                  {visibleDiffRows.map((row) => {
                    const isAccepted = !rejectedKeys.has(row.key);
                    const isInsert = row.action === "insert" || row.action === "create";
                    const rowHasCritical = row.cells.some((c) => c.anomalyLevel === "critical");
                    const rowHasWarning = row.cells.some((c) => c.anomalyLevel === "warning");

                    const dataCells = row.cells.filter((cell) => {
                      const fld = fieldMap.get(cell.field_key);
                      return !fld || !isFormulaField(fld);
                    });
                    const computedCells = row.cells.filter((cell) => {
                      const fld = fieldMap.get(cell.field_key);
                      return Boolean(fld && isFormulaField(fld));
                    });

                    return (
                      <div
                        key={row.key}
                        className={toneCn(
                          "rounded-[var(--tone-radius-md)] border bg-[var(--tone-bg-surface)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                          !isAccepted
                            ? "border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]"
                            : rowHasCritical
                              ? "border-[var(--tone-danger-border)]"
                              : rowHasWarning
                                ? "border-[var(--tone-warning-border)]"
                                : "border-[var(--tone-border)]",
                        )}
                      >
                        {/* Card Header */}
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-3 py-2">
                          <div className="flex items-center gap-2">
                            <ToneCheckbox
                              size="sm"
                              checked={isAccepted}
                              onCheckedChange={(checked) => toggleRowAccepted(row.key, checked)}
                              aria-label={`${row.rowLabel} ${isInsert ? t("tables.diff.actionInsert") : t("tables.diff.actionUpdate")}`}
                            />
                            <span className="tone-tabular text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                              {row.rowLabel}
                            </span>
                            <ToneBadge tone={isInsert ? "success" : "info"}>
                              {isInsert
                                ? t("tables.diff.actionInsert")
                                : t("tables.diff.actionUpdate")}
                            </ToneBadge>
                          </div>
                          {(rowHasCritical || rowHasWarning) && (
                            <ToneBadge tone={rowHasCritical ? "destructive" : "warning"}>
                              {rowHasCritical
                                ? t("tables.anomalyCriticalFlag")
                                : t("tables.anomalyWarningFlag")}
                            </ToneBadge>
                          )}
                        </div>

                        {/* Extracted / Modified Data Fields */}
                        <div className="divide-y divide-[var(--tone-border-subtle)] px-3">
                          {dataCells.map((cell) => {
                            const field = fieldMap.get(cell.field_key);
                            const cellUniqueId = `${row.key}:${cell.field_key}`;
                            const isEditingThis = editingCellId === cellUniqueId;
                            const rowOverrides = cellOverrides.get(row.key);
                            const hasOverride = Boolean(
                              rowOverrides &&
                              Object.prototype.hasOwnProperty.call(rowOverrides, cell.field_key),
                            );
                            const effectiveAfter = hasOverride
                              ? rowOverrides![cell.field_key]
                              : cell.after;
                            const hasSrc = hasSourceAnchor(cell.source);
                            const friendlyDoc = extractFriendlySourceName(cell.source, locale);
                            const isCrit = cell.anomalyLevel === "critical";
                            const isWarn = cell.anomalyLevel === "warning";

                            return (
                              <div key={cellUniqueId} className="space-y-1.5 py-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                                      {field?.name || cell.field_key}
                                    </span>
                                    {hasOverride && (
                                      <ToneBadge tone="neutral">
                                        {t("tables.diff.tweakedBadge")}
                                      </ToneBadge>
                                    )}
                                    {cell.isException && (
                                      <ToneBadge tone={isCrit ? "destructive" : "warning"}>
                                        {isCrit
                                          ? t("tables.anomalyCriticalFlag")
                                          : t("tables.anomalyWarningFlag")}
                                      </ToneBadge>
                                    )}
                                  </div>

                                  <div className="flex items-center gap-1.5">
                                    {typeof cell.confidence === "number" && (
                                      <span
                                        className={toneCn(
                                          "tone-tabular text-[length:var(--tone-text-xs)]",
                                          cell.confidence < 0.75
                                            ? "text-[var(--tone-danger-ink)]"
                                            : cell.confidence < 0.85
                                              ? "text-[var(--tone-warning-ink)]"
                                              : "text-[var(--tone-ink-muted)]",
                                        )}
                                      >
                                        {Math.round(cell.confidence * 100)}%
                                      </span>
                                    )}
                                    {hasSrc && cell.source && (
                                      <ToneButton
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        onClick={() =>
                                          onOpenSourceInspector({
                                            rowLabel: row.rowLabel,
                                            fieldName: field?.name || cell.field_key,
                                            displayValue: formatCompactValue(
                                              field,
                                              effectiveAfter,
                                              locale,
                                            ),
                                            source: cell.source!,
                                            anomalyLevel: cell.anomalyLevel,
                                            anomalyReason: cell.reason,
                                          })
                                        }
                                        className="h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                                      >
                                        <LocateFixed
                                          className="h-3 w-3 shrink-0"
                                          strokeWidth={TONE_ICON_STROKE}
                                          absoluteStrokeWidth
                                        />
                                        <span className="max-w-[140px] truncate">
                                          {friendlyDoc}
                                          {cell.source.page ? ` · p.${cell.source.page}` : ""}
                                        </span>
                                      </ToneButton>
                                    )}
                                    {field &&
                                      !isFormulaField(field) &&
                                      field.type !== "auto_number" && (
                                        <ToneButton
                                          type="button"
                                          variant="ghost"
                                          size="xs"
                                          aria-label={
                                            isEditingThis
                                              ? t("tables.diff.doneTweak")
                                              : t("tables.diff.tweakCell")
                                          }
                                          onClick={() =>
                                            setEditingCellId(isEditingThis ? null : cellUniqueId)
                                          }
                                          className="h-6 px-1.5 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                                        >
                                          {isEditingThis ? (
                                            <Check
                                              className="h-3 w-3"
                                              strokeWidth={TONE_ICON_STROKE}
                                              absoluteStrokeWidth
                                            />
                                          ) : (
                                            <Pencil
                                              className="h-3 w-3"
                                              strokeWidth={TONE_ICON_STROKE}
                                              absoluteStrokeWidth
                                            />
                                          )}
                                        </ToneButton>
                                      )}
                                  </div>
                                </div>

                                {isEditingThis && field ? (
                                  <div className="pt-0.5">
                                    <TableFieldEditor
                                      tableId={tableId}
                                      field={field}
                                      value={effectiveAfter}
                                      size="sm"
                                      onChange={(nextVal) =>
                                        updateCellOverride(row.key, cell.field_key, nextVal)
                                      }
                                      onEnterSubmit={() => setEditingCellId(null)}
                                    />
                                  </div>
                                ) : !isInsert &&
                                  cell.before !== undefined &&
                                  cell.before !== null &&
                                  cell.before !== "" ? (
                                  <ToneInlineReview
                                    original={formatCompactValue(field, cell.before, locale)}
                                    proposed={formatCompactValue(field, effectiveAfter, locale)}
                                    confidence={cell.confidence}
                                    source={
                                      hasSrc && cell.source
                                        ? {
                                            label: `${friendlyDoc}${cell.source.page ? ` · p.${cell.source.page}` : ""}`,
                                          }
                                        : undefined
                                    }
                                    status={isAccepted ? "accepted" : "reverted"}
                                    onAccept={() => toggleRowAccepted(row.key, true)}
                                    onRevert={() => toggleRowAccepted(row.key, false)}
                                    rationale={cell.reason}
                                    compact
                                    locale={toneLocale}
                                  />
                                ) : (
                                  <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-sm)]">
                                    <div className="min-w-0 font-medium text-[var(--tone-ink)]">
                                      {field ? (
                                        <TableCellDisplay
                                          field={field}
                                          value={effectiveAfter}
                                          record={EMPTY_RECORD_STUB}
                                          locale={locale}
                                          isCritical={isCrit}
                                          isWarning={isWarn}
                                          wrapLines
                                        />
                                      ) : (
                                        <span className="tone-tabular break-words">
                                          {formatCompactValue(undefined, effectiveAfter, locale)}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {cell.reason &&
                                  (isInsert ||
                                    cell.before === undefined ||
                                    cell.before === null ||
                                    cell.before === "") && (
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
                              </div>
                            );
                          })}
                        </div>

                        {/* Formula Dry-Run Preview Section (clearly separated with FX badge) */}
                        {computedCells.length > 0 && (
                          <div className="space-y-1.5 rounded-b-[var(--tone-radius-md)] border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/60 px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              <ToneBadge tone="ai">FX</ToneBadge>
                              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                                {t("tables.diff.computedSection")}
                              </span>
                            </div>
                            <div className="space-y-1">
                              {computedCells.map((cell) => {
                                const field = fieldMap.get(cell.field_key)!;
                                const isCrit = cell.anomalyLevel === "critical";
                                const isWarn = cell.anomalyLevel === "warning";
                                return (
                                  <div
                                    key={`${row.key}:fx:${cell.field_key}`}
                                    className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)]"
                                  >
                                    <span className="text-[var(--tone-ink-muted)]">
                                      {field.name}
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {!isInsert &&
                                        cell.before !== undefined &&
                                        cell.before !== null && (
                                          <>
                                            <span className="tone-tabular text-[var(--tone-ink-faint)] line-through">
                                              {formatCompactValue(field, cell.before, locale)}
                                            </span>
                                            <ArrowRight
                                              className="h-3 w-3 text-[var(--tone-ink-faint)]"
                                              strokeWidth={TONE_ICON_STROKE}
                                              absoluteStrokeWidth
                                            />
                                          </>
                                        )}
                                      <TableCellDisplay
                                        field={field}
                                        value={cell.after}
                                        record={EMPTY_RECORD_STUB}
                                        locale={locale}
                                        isCritical={isCrit}
                                        isWarning={isWarn}
                                        compact
                                      />
                                      {cell.reason && (
                                        <span
                                          className={
                                            isCrit
                                              ? "text-[var(--tone-danger-ink)]"
                                              : "text-[var(--tone-warning-ink)]"
                                          }
                                        >
                                          ({cell.reason})
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {exceptionOnly && diffStats.exceptions === 0 && (
                  <ToneAlert
                    tone="success"
                    locale={toneLocale}
                    title={toneLocale === "zh" ? "未发现异常变更" : "No anomalies found"}
                  >
                    {t("tables.diffNoExceptions")}
                  </ToneAlert>
                )}
              </div>
            ) : (
              /* No active staged batch -> Direct CTA to launch AI Extract + optional live source cells */
              <div className="space-y-4">
                <ToneEmptyState
                  compact
                  illustration="empty"
                  title={t("tables.diffNoChanges")}
                  description={td("tables.ext.diffNoChangesGuide")}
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
            ? td("tables.ext.undoBatchConfirmMsg", { id: pendingUndoBatchId.slice(0, 8) })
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
