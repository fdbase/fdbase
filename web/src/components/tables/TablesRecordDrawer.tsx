import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  History,
  Link2,
  LocateFixed,
  Lock,
  MessageSquarePlus,
  RotateCcw,
  Save,
  Send,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneButtonGroup } from "@/components/ui/button-group";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLabel } from "@/components/ui/label";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData, type TableRevisionItem } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, buildFdbUri, formatFdbUriLabel } from "@/lib/navigation";
import {
  type AnomalyLevel,
  classifyCellAnomaly,
  getRecordFieldValue,
  hasSourceAnchor,
} from "@/lib/tables-ux";
import { isImeComposing } from "@/lib/tone-runtime";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { BacklinkItem, CellSource, CommentItem, TableField, TableRecord } from "@/types";
import {
  extractFriendlySourceName,
  formatCellValue,
  isFormulaField,
  normalizeCellSource,
} from "./table-format";
import { TableFieldEditor } from "./TableFieldEditor";
import { TablePluginSlotHost } from "./TablePluginSlotHost";

export interface TablesRecordDrawerProps {
  open: boolean;
  tableId?: string;
  spaceSlug?: string;
  tableName?: string;
  record: TableRecord | null;
  fields: TableField[];
  saving: boolean;
  deleting: boolean;
  duplicating?: boolean;
  error?: string | null;
  hasPrev?: boolean;
  hasNext?: boolean;
  onPrevRecord?: () => void;
  onNextRecord?: () => void;
  onDismissError?: () => void;
  onClose: () => void;
  onSavePatch: (record: TableRecord, patch: Record<string, unknown>) => Promise<void>;
  onDeleteRecord: (record: TableRecord) => void | Promise<void>;
  onDuplicateRecord?: (record: TableRecord) => void | Promise<void>;
  onUndoBatch?: (batchId: string) => Promise<boolean | void>;
  onAskAiRecord?: (record: TableRecord) => void;
  onRunAiCell?: (record: TableRecord, field: TableField) => Promise<void>;
  aiRunningCells?: ReadonlySet<string>;
  onOpenCollabRecord?: (record: TableRecord) => void;
  onNavigateUri?: FdbNavigateHandler;
  onOpenSourceInspector: (params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) => void;
}

type DrawerTab = "details" | "revisions" | "collab";

const EMPTY_RECORD_STUB = {
  id: "",
  auto_number: 0,
  data: {},
  data_version: 0,
} as TableRecord;

export function TablesRecordDrawer({
  open,
  tableId = "",
  spaceSlug = "",
  tableName,
  record,
  fields,
  saving,
  deleting,
  duplicating = false,
  error,
  hasPrev = false,
  hasNext = false,
  onPrevRecord,
  onNextRecord,
  onDismissError,
  onClose,
  onSavePatch,
  onDeleteRecord,
  onDuplicateRecord,
  onUndoBatch,
  onAskAiRecord,
  onRunAiCell,
  aiRunningCells,
  onOpenCollabRecord,
  onNavigateUri,
  onOpenSourceInspector,
}: TablesRecordDrawerProps) {
  const { locale, toneLocale, t } = useI18n();
  const recordKey = record ? `${record.id}:${record.data_version ?? 0}` : "";

  const [activeTab, setActiveTab] = useState<DrawerTab>("details");
  const [overrideState, setOverrideState] = useState<{
    key: string;
    values: Record<string, unknown>;
  }>({ key: "", values: {} });
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);

  // Per-record revisions state
  const [revisions, setRevisions] = useState<TableRevisionItem[]>([]);
  const [revLoadedKey, setRevLoadedKey] = useState<string | null>(null);
  const [revError, setRevError] = useState<string | null>(null);
  const [revTick, setRevTick] = useState(0);
  const [undoingBatchId, setUndoingBatchId] = useState<string | null>(null);

  // Embedded collab state (backlinks & comments for this record)
  const [inbound, setInbound] = useState<BacklinkItem[]>([]);
  const [outbound, setOutbound] = useState<BacklinkItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);
  const [collabLoadedKey, setCollabLoadedKey] = useState<string | null>(null);
  const [collabError, setCollabError] = useState<string | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [provenanceByKey, setProvenanceByKey] = useState<{
    key: string;
    cells: Record<string, CellSource>;
  }>({ key: "", cells: {} });

  const hasAiFields = useMemo(() => fields.some((f) => f.type === "ai"), [fields]);
  const provenanceCells = useMemo(
    () => (provenanceByKey.key === recordKey ? provenanceByKey.cells : {}),
    [provenanceByKey, recordKey],
  );

  useEffect(() => {
    if (!open || !record || !tableId || !hasAiFields) return;
    let active = true;
    const controller = new AbortController();
    apiData
      .getTableRecordProvenance(tableId, record.id, { signal: controller.signal })
      .then((res) => {
        if (active && res?.cells) {
          setProvenanceByKey({ key: recordKey, cells: res.cells });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [hasAiFields, open, record, recordKey, tableId]);

  const recordUri = useMemo(() => {
    if (!record || !spaceSlug || !tableId) return "";
    return buildFdbUri({
      spaceSlug,
      kind: "record",
      target: tableId,
      subTarget: record.id,
    });
  }, [record, spaceSlug, tableId]);

  const fieldMap = useMemo(() => {
    const map = new Map<string, TableField>();
    for (const f of fields) map.set(f.field_key, f);
    return map;
  }, [fields]);

  const baseValues = useMemo(() => {
    const out: Record<string, unknown> = {};
    if (!record) return out;
    for (const f of fields) {
      out[f.field_key] = getRecordFieldValue(record, f);
    }
    return out;
  }, [fields, record]);

  const draftValues = useMemo(
    () =>
      overrideState.key === recordKey ? { ...baseValues, ...overrideState.values } : baseValues,
    [baseValues, overrideState, recordKey],
  );

  const isDirty = useMemo(() => {
    if (!record || record.locked || overrideState.key !== recordKey) return false;
    return Object.entries(overrideState.values).some(
      ([k, val]) => JSON.stringify(baseValues[k] ?? null) !== JSON.stringify(val ?? null),
    );
  }, [baseValues, overrideState, record, recordKey]);

  const { isExtensionEnabled } = useShellCapabilities();
  const collabEnabled = isExtensionEnabled("mod-collab", ["ext-collab", "collab"]);
  const effectiveTab: DrawerTab = !collabEnabled && activeTab === "collab" ? "details" : activeTab;

  const revFetchKey =
    open && record && tableId && effectiveTab === "revisions"
      ? `${tableId}:${record.id}:${record.data_version}:${revTick}`
      : null;
  const loadingRevisions = revFetchKey !== null && revLoadedKey !== revFetchKey;

  const collabFetchKey =
    collabEnabled && open && record && spaceSlug && recordUri ? `${spaceSlug}:${recordUri}` : null;
  const loadingCollab =
    collabEnabled &&
    effectiveTab === "collab" &&
    collabFetchKey !== null &&
    collabLoadedKey !== collabFetchKey;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (!revFetchKey || !record || !tableId) return;
    let active = true;
    const controller = new AbortController();
    apiData
      .listTableRevisions(tableId, { recordId: record.id, limit: 50, signal: controller.signal })
      .then((list) => {
        if (active) {
          setRevisions(list);
          setRevError(null);
        }
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setRevisions([]);
          setRevError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
        }
      })
      .finally(() => {
        if (active) setRevLoadedKey(revFetchKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [record, revFetchKey, tableId]);

  useEffect(() => {
    if (!collabFetchKey || !spaceSlug || !recordUri) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      api.listBacklinks(spaceSlug, recordUri, { signal: controller.signal }).catch(() => ({
        inbound: [],
        outbound: [],
      })),
      api.listComments(spaceSlug, recordUri, { signal: controller.signal }).catch(() => []),
    ])
      .then(([linksRes, commentsRes]) => {
        if (!active) return;
        setInbound(linksRes.inbound ?? []);
        setOutbound(linksRes.outbound ?? []);
        setComments(commentsRes ?? []);
        setCollabError(null);
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) {
          setCollabError(formatHumanError(err, tRef.current, "collab.loadFailed").message);
        }
      })
      .finally(() => {
        if (active) setCollabLoadedKey(collabFetchKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [collabFetchKey, recordUri, spaceSlug]);

  function handleRequestClose() {
    if (saving || deleting) return;
    if (isDirty) {
      setDiscardConfirmOpen(true);
      return;
    }
    onClose();
  }

  function handleConfirmDiscard() {
    setDiscardConfirmOpen(false);
    setOverrideState({ key: "", values: {} });
    onClose();
  }

  function updateFieldDraft(fieldKey: string, nextVal: unknown) {
    setOverrideState((prev) => ({
      key: recordKey,
      values:
        prev.key === recordKey ? { ...prev.values, [fieldKey]: nextVal } : { [fieldKey]: nextVal },
    }));
  }

  function handleSave() {
    if (!record || saving) return;
    const patch: Record<string, unknown> = {};
    for (const f of fields) {
      if (isFormulaField(f) || f.type === "auto_number") continue;
      if (
        overrideState.key === recordKey &&
        Object.prototype.hasOwnProperty.call(overrideState.values, f.field_key)
      ) {
        const nextVal = overrideState.values[f.field_key];
        const prevVal = record.data?.[f.field_key];
        if (JSON.stringify(nextVal ?? null) !== JSON.stringify(prevVal ?? null)) {
          patch[f.field_key] = nextVal;
        }
      }
    }
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    void onSavePatch(record, patch);
  }

  async function handlePostComment() {
    if (!spaceSlug || !recordUri || postingComment) return;
    const body = commentBody.trim();
    if (!body) return;
    setPostingComment(true);
    setCollabError(null);
    try {
      const created = await api.createComment(spaceSlug, {
        target_uri: recordUri,
        body,
      });
      setComments((prev) => [created, ...prev]);
      setCommentBody("");
      toneToast.success(t("collab.commentPostedToast"));
    } catch (err) {
      setCollabError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setPostingComment(false);
    }
  }

  async function handleResolveComment(commentId: string) {
    if (resolvingId) return;
    setResolvingId(commentId);
    try {
      const updated = await api.resolveComment(commentId);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId
            ? { ...c, ...updated, resolved_at: updated.resolved_at || new Date().toISOString() }
            : c,
        ),
      );
      toneToast.success(t("collab.resolvedToast"));
    } catch (err) {
      setCollabError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setResolvingId(null);
    }
  }

  const recordTitle = useMemo(() => {
    if (!record) return "";
    const primary = fields.find((f) => f.type === "text" && !f.sensitive && !isFormulaField(f));
    const primaryVal = primary
      ? formatCellValue(primary, getRecordFieldValue(record, primary), record, locale)
      : "";
    if (primaryVal && primaryVal !== "—") {
      return `${primaryVal} · #${record.auto_number}`;
    }
    return t("tables.ext.recordDetailTitle", { num: record.auto_number });
  }, [fields, locale, record, t]);

  const actorLabelFor = useCallback(
    (actorType?: string) => {
      switch (actorType) {
        case "agent":
          return t("tables.ext.actorAgent");
        case "workflow":
          return t("tables.ext.actorWorkflow");
        case "import":
          return t("tables.ext.actorImport");
        case "system":
          return t("tables.ext.actorSystem");
        default:
          return t("tables.ext.actorUser");
      }
    },
    [t],
  );

  const revisionTimelineItems = useMemo<ToneTimelineItem[]>(() => {
    return revisions.map((rev) => {
      const changedKeys = Array.from(
        new Set([...Object.keys(rev.before_diff ?? {}), ...Object.keys(rev.after_diff ?? {})]),
      );
      const actorTitle = rev.actor_name?.trim() || actorLabelFor(rev.actor_type);
      const bId = rev.batch_id ? String(rev.batch_id).trim() : "";

      return {
        id: String(rev.id),
        title: `${actorTitle} · v${rev.data_version}`,
        time: rev.created_at
          ? new Date(rev.created_at).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
          : "",
        icon: <History size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: (
          <ToneBadge tone={rev.actor_type === "agent" ? "ai" : "neutral"}>
            {actorLabelFor(rev.actor_type)}
          </ToneBadge>
        ),
        meta: (
          <div className="space-y-1.5">
            {changedKeys.length > 0 && (
              <div className="space-y-1 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50 p-2 text-[length:var(--tone-text-xs)]">
                {changedKeys.map((fk) => {
                  const field = fieldMap.get(fk);
                  const beforeStr = field
                    ? formatCellValue(field, rev.before_diff?.[fk], EMPTY_RECORD_STUB, locale)
                    : String(rev.before_diff?.[fk] ?? "—");
                  const afterStr = field
                    ? formatCellValue(field, rev.after_diff?.[fk], EMPTY_RECORD_STUB, locale)
                    : String(rev.after_diff?.[fk] ?? "—");
                  return (
                    <div
                      key={`${rev.id}:${fk}`}
                      className="flex flex-wrap items-baseline justify-between gap-2"
                    >
                      <span className="text-[var(--tone-ink-muted)]">{field?.name || fk}</span>
                      <span className="tone-tabular inline-flex flex-wrap items-center gap-1.5">
                        {beforeStr !== "—" && (
                          <>
                            <span className="text-[var(--tone-ink-faint)] line-through">
                              {beforeStr}
                            </span>
                            <ArrowRight
                              className="h-3 w-3 text-[var(--tone-ink-faint)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </>
                        )}
                        <span className="font-medium text-[var(--tone-ink)]">{afterStr}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            {bId && onUndoBatch && (
              <ToneButton
                variant="secondary"
                size="xs"
                loading={undoingBatchId === bId}
                disabled={Boolean(undoingBatchId)}
                onClick={async () => {
                  setUndoingBatchId(bId);
                  try {
                    const ok = await onUndoBatch(bId);
                    if (ok !== false) setRevTick((n) => n + 1);
                  } finally {
                    setUndoingBatchId(null);
                  }
                }}
              >
                <RotateCcw className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.diff.undoBatch")}
              </ToneButton>
            )}
          </div>
        ),
      };
    });
  }, [actorLabelFor, fieldMap, locale, onUndoBatch, revisions, t, toneLocale, undoingBatchId]);

  const collabCount = inbound.length + outbound.length + comments.length;
  const openCommentsCount = comments.filter((c) => !c.resolved_at).length;

  return (
    <>
      <ToneSheet
        open={open && Boolean(record)}
        onClose={handleRequestClose}
        closeDisabled={saving || deleting}
        side="right"
        title={recordTitle}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-xl"
        footer={
          record && activeTab === "details" ? (
            <>
              {!record.locked && (
                <ToneButton
                  variant="destructive"
                  size="sm"
                  loading={deleting}
                  disabled={saving}
                  onClick={() => void onDeleteRecord(record)}
                >
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.ext.deleteRow")}
                </ToneButton>
              )}
              <div className="flex-1" />
              <ToneButton
                variant="secondary"
                size="sm"
                onClick={handleRequestClose}
                disabled={saving || deleting}
              >
                {t("common.cancel")}
              </ToneButton>
              {!record.locked && (
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={saving}
                  disabled={deleting}
                  onClick={handleSave}
                >
                  <Save
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("common.save")}
                </ToneButton>
              )}
            </>
          ) : undefined
        }
      >
        {record && (
          <div className="space-y-4">
            {error && (
              <ToneAlert
                tone="destructive"
                locale={toneLocale}
                title={toneLocale === "zh" ? "保存记录失败" : "Failed to save record"}
                dismissible={Boolean(onDismissError)}
                onDismiss={onDismissError}
              >
                {error}
              </ToneAlert>
            )}

            {/* Compact Top Action & Record Meta Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-3">
              <div className="flex items-center gap-1">
                {(onPrevRecord || onNextRecord) && (
                  <ToneButtonGroup attached size="icon-sm">
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      disabled={!hasPrev || saving || isDirty}
                      aria-label={t("tables.record.prev")}
                      onClick={onPrevRecord}
                      className="tone-touch-target h-7 w-7"
                    >
                      <ChevronUp
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      disabled={!hasNext || saving || isDirty}
                      aria-label={t("tables.record.next")}
                      onClick={onNextRecord}
                      className="tone-touch-target h-7 w-7"
                    >
                      <ChevronDown
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </ToneButtonGroup>
                )}
                <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  #{record.auto_number} · v{record.data_version ?? 1}
                </span>
                {record.updated_by_type && (
                  <ToneBadge tone={record.updated_by_type === "agent" ? "ai" : "neutral"}>
                    {actorLabelFor(record.updated_by_type)}
                  </ToneBadge>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {onDuplicateRecord && !record.locked && (
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    loading={duplicating}
                    disabled={saving || deleting}
                    onClick={() => void onDuplicateRecord(record)}
                  >
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.record.duplicate")}
                  </ToneButton>
                )}
                {onAskAiRecord && (
                  <ToneButton variant="secondary" size="xs" onClick={() => onAskAiRecord(record)}>
                    <MessageSquarePlus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.ext.askAiRecord")}
                  </ToneButton>
                )}
              </div>
            </div>

            {record.locked && (
              <ToneAlert
                tone="warning"
                locale={toneLocale}
                title={toneLocale === "zh" ? "记录已锁定" : "Record locked"}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Lock
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span>{t("tables.ext.recordLockedNotice")}</span>
                </span>
              </ToneAlert>
            )}

            {/* 3-Tab Navigation: Details / Revisions / Collab (collab gated on mod-collab) */}
            <ToneTabs<DrawerTab>
              size="sm"
              aria-label={tableName || t("tables.title")}
              value={effectiveTab}
              onChange={setActiveTab}
              locale={toneLocale}
              items={[
                { value: "details", label: t("tables.record.tabDetails") },
                { value: "revisions", label: t("tables.record.tabRevisions") },
                ...(collabEnabled
                  ? [
                      {
                        value: "collab" as const,
                        label: t("tables.record.tabCollab"),
                        badge:
                          openCommentsCount > 0
                            ? openCommentsCount
                            : collabCount > 0
                              ? collabCount
                              : undefined,
                      },
                    ]
                  : []),
              ]}
            />

            <ToneTransitionPanel activeKey={effectiveTab}>
              {/* Tab 1: Details */}
              {effectiveTab === "details" && (
                <div className="space-y-4">
                  {fields.map((field) => {
                    const isFx = isFormulaField(field);
                    const isReadOnly =
                      isFx || field.type === "auto_number" || Boolean(record.locked);
                    const value = draftValues[field.field_key];
                    const savedValue = getRecordFieldValue(record, field);
                    const displayValue = formatCellValue(field, savedValue, record, locale);
                    const source = normalizeCellSource(record.cell_sources?.[field.field_key]);
                    const hasSrc = hasSourceAnchor(source);
                    const friendlySource = extractFriendlySourceName(source, locale);
                    const anomaly = classifyCellAnomaly(field, savedValue, source, locale);
                    const helpDesc =
                      typeof field.options?.description === "string"
                        ? field.options.description.trim()
                        : "";

                    return (
                      <div key={field.id} className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <ToneLabel
                            htmlFor={`rec-detail-${field.field_key}`}
                            required={Boolean(field.options?.required)}
                          >
                            {field.name}
                            {field.sensitive && (
                              <span className="ml-1.5 text-[var(--tone-warning-ink)]">
                                ({t("tables.ext.sensitiveTag")})
                              </span>
                            )}
                          </ToneLabel>

                          <div className="flex items-center gap-1.5">
                            {isFx && <ToneBadge tone="ai">FX()</ToneBadge>}
                            {anomaly.isAnomaly && (
                              <ToneBadge
                                tone={anomaly.level === "critical" ? "destructive" : "warning"}
                              >
                                {anomaly.level === "critical"
                                  ? t("tables.anomalyCriticalFlag")
                                  : t("tables.anomalyWarningFlag")}
                              </ToneBadge>
                            )}
                            {hasSrc && source && (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                onClick={() =>
                                  onOpenSourceInspector({
                                    rowLabel: `#${record.auto_number}`,
                                    fieldName: field.name,
                                    displayValue,
                                    source,
                                    anomalyLevel: anomaly.level,
                                    anomalyReason: anomaly.reason,
                                  })
                                }
                                aria-label={`${field.name}: ${friendlySource}`}
                                className="tone-touch-target h-6 px-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                              >
                                <LocateFixed
                                  className="h-3 w-3 shrink-0"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                <span className="max-w-[160px] truncate">
                                  {friendlySource}
                                  {source.page ? ` · p.${source.page}` : ""}
                                </span>
                              </ToneButton>
                            )}
                          </div>
                        </div>

                        <TableFieldEditor
                          id={`rec-detail-${field.field_key}`}
                          tableId={tableId}
                          spaceSlug={spaceSlug}
                          field={field}
                          value={value}
                          record={record}
                          readOnly={isReadOnly}
                          disabled={saving || deleting}
                          size="sm"
                          onChange={(next) => updateFieldDraft(field.field_key, next)}
                          onEnterSubmit={handleSave}
                          aiRunning={Boolean(
                            aiRunningCells?.has(`${record.id}:${field.field_key}`),
                          )}
                          aiProvenance={provenanceCells[field.field_key]}
                          onRunAiCell={
                            field.type === "ai" && onRunAiCell
                              ? () => onRunAiCell(record, field)
                              : undefined
                          }
                          onInspectSource={(src) =>
                            onOpenSourceInspector({
                              rowLabel: `#${record.auto_number}`,
                              fieldName: field.name,
                              displayValue,
                              source: src,
                              anomalyLevel: anomaly.level,
                              anomalyReason: anomaly.reason,
                            })
                          }
                          onNavigateRecord={
                            onNavigateUri && spaceSlug
                              ? (targetTblId, targetRecId) =>
                                  onNavigateUri(
                                    buildFdbUri({
                                      spaceSlug,
                                      kind: "record",
                                      target: targetTblId,
                                      subTarget: targetRecId,
                                    }),
                                  )
                              : undefined
                          }
                        />

                        {helpDesc && (
                          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            {helpDesc}
                          </p>
                        )}

                        {anomaly.isAnomaly && anomaly.reason && (
                          <p
                            className={`flex items-center gap-1 text-[length:var(--tone-text-caption)] ${
                              anomaly.level === "critical"
                                ? "text-[var(--tone-danger-ink)]"
                                : "text-[var(--tone-warning-ink)]"
                            }`}
                          >
                            <AlertTriangle
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span>{anomaly.reason}</span>
                          </p>
                        )}
                      </div>
                    );
                  })}

                  <TablePluginSlotHost
                    slot="table.recordSidebar"
                    context={{
                      tableId,
                      spaceSlug,
                      record,
                      fields,
                    }}
                  />
                </div>
              )}

              {/* Tab 2: Single-Record Revision History */}
              {effectiveTab === "revisions" && (
                <div>
                  {loadingRevisions ? (
                    <div className="py-3">
                      <ToneSkeleton variant="text" lines={5} />
                    </div>
                  ) : revError ? (
                    <ToneAlert
                      tone="destructive"
                      locale={toneLocale}
                      title={toneLocale === "zh" ? "加载修改记录失败" : "Failed to load revisions"}
                      action={
                        <ToneButton
                          variant="secondary"
                          size="xs"
                          onClick={() => setRevTick((n) => n + 1)}
                        >
                          {t("common.refresh")}
                        </ToneButton>
                      }
                    >
                      {revError}
                    </ToneAlert>
                  ) : revisions.length === 0 ? (
                    <ToneEmptyState
                      compact
                      illustration="empty"
                      title={t("tables.record.revisionsEmpty")}
                    />
                  ) : (
                    <ToneTimeline items={revisionTimelineItems} className="tone-tabular" />
                  )}
                </div>
              )}

              {/* Tab 3: Embedded Collab (Backlinks & Comments — no stacked sheet!) */}
              {collabEnabled && effectiveTab === "collab" && (
                <div className="space-y-4">
                  {collabError && (
                    <ToneAlert
                      tone="destructive"
                      locale={toneLocale}
                      title={toneLocale === "zh" ? "协作加载失败" : "Collaboration error"}
                      dismissible
                      onDismiss={() => setCollabError(null)}
                    >
                      {collabError}
                    </ToneAlert>
                  )}

                  {loadingCollab ? (
                    <div className="py-3">
                      <ToneSkeleton variant="text" lines={4} />
                    </div>
                  ) : (
                    <>
                      {/* Backlinks summary + link to full CollabDrawer */}
                      <ToneCard radius="md" className="space-y-2 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                            <Link2
                              className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("collab.tab.backlinks")} ({inbound.length + outbound.length})
                          </span>
                          {onOpenCollabRecord && (
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              onClick={() => onOpenCollabRecord(record)}
                            >
                              {t("tables.record.openFullCollab")}
                            </ToneButton>
                          )}
                        </div>

                        {inbound.length + outbound.length === 0 ? (
                          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            {t("collab.noOutbound")}
                          </p>
                        ) : (
                          <div className="divide-y divide-[var(--tone-border-subtle)]">
                            {[
                              ...inbound.map((l) => ({ link: l, dir: "in" as const })),
                              ...outbound.map((l) => ({ link: l, dir: "out" as const })),
                            ].map(({ link, dir }) => {
                              const peerUri = dir === "in" ? link.from_uri : link.to_uri;
                              return (
                                <div
                                  key={link.id || `${dir}-${peerUri}`}
                                  className="flex items-center justify-between gap-2 py-1.5 text-[length:var(--tone-text-xs)]"
                                >
                                  <span className="flex min-w-0 items-center gap-1.5">
                                    {dir === "in" ? (
                                      <ArrowDownLeft
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    ) : (
                                      <ArrowUpRight
                                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                    )}
                                    {onNavigateUri && peerUri.startsWith("fdb://") ? (
                                      <ToneButton
                                        variant="link"
                                        size="xs"
                                        onClick={() => {
                                          onNavigateUri(peerUri);
                                          onClose();
                                        }}
                                        className="h-auto min-w-0 truncate px-0 py-0 text-[length:var(--tone-text-xs)]"
                                      >
                                        {formatFdbUriLabel(peerUri)}
                                      </ToneButton>
                                    ) : (
                                      <span className="truncate font-mono">
                                        {formatFdbUriLabel(peerUri)}
                                      </span>
                                    )}
                                  </span>
                                  <span className="shrink-0 text-[var(--tone-ink-faint)]">
                                    {link.relation || "references"}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </ToneCard>

                      {/* Inline Comment Composer */}
                      <div className="space-y-2">
                        <ToneTextarea
                          rows={2}
                          value={commentBody}
                          onChange={(e) => setCommentBody(e.target.value)}
                          placeholder={t("collab.commentPlaceholder")}
                          onKeyDown={(e) => {
                            if (
                              (e.metaKey || e.ctrlKey) &&
                              e.key === "Enter" &&
                              !isImeComposing(e)
                            ) {
                              e.preventDefault();
                              void handlePostComment();
                            }
                          }}
                        />
                        <div className="flex justify-end">
                          <ToneButton
                            variant="primary"
                            size="xs"
                            loading={postingComment}
                            disabled={!commentBody.trim()}
                            onClick={() => void handlePostComment()}
                          >
                            <Send
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("collab.postCommentBtn")}
                          </ToneButton>
                        </div>
                      </div>

                      {/* Comment Thread */}
                      {comments.length === 0 ? (
                        <ToneEmptyState
                          compact
                          illustration="empty"
                          title={t("collab.commentsEmpty")}
                        />
                      ) : (
                        <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)]">
                          {comments.map((c) => (
                            <div
                              key={c.id}
                              className="space-y-1.5 p-3 text-[length:var(--tone-text-sm)]"
                            >
                              <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                <span className="font-medium text-[var(--tone-ink-secondary)]">
                                  {c.author_name || c.author_id || t("collab.defaultMember")}
                                </span>
                                <div className="flex items-center gap-1.5">
                                  {c.created_at && (
                                    <span className="tone-tabular">
                                      {new Date(c.created_at).toLocaleString(
                                        toneLocale === "zh" ? "zh-CN" : "en-US",
                                        {
                                          month: "short",
                                          day: "numeric",
                                          hour: "2-digit",
                                          minute: "2-digit",
                                        },
                                      )}
                                    </span>
                                  )}
                                  {c.resolved_at ? (
                                    <ToneBadge tone="success">
                                      {t("collab.resolvedBadge")}
                                    </ToneBadge>
                                  ) : (
                                    <ToneButton
                                      variant="ghost"
                                      size="xs"
                                      loading={resolvingId === c.id}
                                      onClick={() => void handleResolveComment(c.id)}
                                      className="h-6 px-1.5"
                                    >
                                      <CheckCircle2
                                        className="h-3 w-3"
                                        strokeWidth={TONE_ICON_STROKE}
                                        absoluteStrokeWidth
                                      />
                                      {t("collab.resolveBtn")}
                                    </ToneButton>
                                  )}
                                </div>
                              </div>
                              <p className="tn-prose-cjk whitespace-pre-wrap break-words text-[var(--tone-ink)]">
                                {c.body}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </ToneTransitionPanel>
          </div>
        )}
      </ToneSheet>

      <ToneConfirmDialog
        open={discardConfirmOpen}
        onClose={() => setDiscardConfirmOpen(false)}
        onConfirm={handleConfirmDiscard}
        title={t("tables.ext.unsavedRecordTitle")}
        message={t("tables.ext.unsavedRecordMessage")}
        confirmLabel={t("tables.ext.discardChanges")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </>
  );
}
