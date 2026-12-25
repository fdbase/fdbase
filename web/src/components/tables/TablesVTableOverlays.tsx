import {
  ArrowDownAZ,
  ArrowUpAZ,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Link2,
  Pencil,
  Play,
  Sigma,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useRef } from "react";
import { createPortal } from "react-dom";

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { useI18n } from "@/lib/i18n";
import {
  type ColumnSummaryFn,
  resolveInlineEditKeyAction,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import type { TableField, TableRecord } from "@/types";
import { InlineSelectCellPopover } from "./table-cells";
import { isMultiSelectField, isRelationField, isSingleSelectField } from "./table-format";
import type { TableSortState } from "./table-grid-utils";
import type { ActiveCellDraft } from "./table-realtime-utils";
import { isAttachmentField, isUserField } from "./table-rich-fields";
import { TableFieldEditor } from "./TableFieldEditor";

export interface VTableFloatingEditorState {
  record: TableRecord;
  field: TableField;
  rowIndex: number;
  colIndex: number;
  vCol: number;
  vRow: number;
  fixedLeft: number;
  fixedTop: number;
  width: number;
  height: number;
  draftText: string;
  draftRich: unknown;
}

export type VTableCanvasContextMenuState =
  | { kind: "column"; field: TableField; x: number; y: number }
  | { kind: "row"; record: TableRecord; x: number; y: number };

const SUMMARY_FNS: ReadonlyArray<ColumnSummaryFn> = ["none", "count", "sum", "avg", "min", "max"];

export function clampFixedOverlayCoords(
  x: number,
  y: number,
  w: number,
  h: number,
): { left: number; top: number } {
  if (typeof window === "undefined") return { left: Math.max(8, x), top: Math.max(8, y) };
  const maxL = Math.max(8, window.innerWidth - w - 12);
  const maxT = Math.max(8, window.innerHeight - h - 12);
  return {
    left: Math.max(8, Math.min(x, maxL)),
    top: Math.max(8, Math.min(y, maxT)),
  };
}

export interface TablesVTableOverlaysProps {
  tableId: string;
  spaceSlug: string;
  floatingEditor: VTableFloatingEditorState | null;
  setFloatingEditor: React.Dispatch<React.SetStateAction<VTableFloatingEditorState | null>>;
  closeFloatingEditor: () => void;
  commitFloatingText: () => Promise<void>;
  contextMenu: VTableCanvasContextMenuState | null;
  setContextMenu: React.Dispatch<React.SetStateAction<VTableCanvasContextMenuState | null>>;
  summaries?: Readonly<Record<string, ColumnSummaryFn>>;
  onChangeSort: (next: TableSortState | null) => void;
  onChangeColumnSummary?: (fieldKey: string, fn: ColumnSummaryFn) => void;
  onHideField?: (fieldKey: string) => void;
  onEditField: (field: TableField) => void;
  onDeleteField: (field: TableField) => void;
  onRunAiColumn?: (field: TableField, mode: "all" | "empty_only") => Promise<void> | void;
  onCommitCell: (
    record: TableRecord,
    field: TableField,
    nextRaw: string,
  ) => Promise<boolean | void>;
  onCommitCellValue?: (
    record: TableRecord,
    field: TableField,
    nextValue: unknown,
  ) => Promise<boolean | void>;
  onCommitMultiSelect?: (
    record: TableRecord,
    field: TableField,
    nextValues: string[],
  ) => Promise<boolean | void>;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
  onActiveDraftChange?: (draft: ActiveCellDraft | null) => void;
}

export function TablesVTableOverlays({
  tableId,
  spaceSlug,
  floatingEditor,
  setFloatingEditor,
  closeFloatingEditor,
  commitFloatingText,
  contextMenu,
  setContextMenu,
  summaries,
  onChangeSort,
  onChangeColumnSummary,
  onHideField,
  onEditField,
  onDeleteField,
  onRunAiColumn,
  onCommitCell,
  onCommitCellValue,
  onCommitMultiSelect,
  onOpenRecordDetail,
  onDuplicateRecord,
  onCopyRecordRef,
  onDeleteRecord,
  onActiveDraftChange,
}: TablesVTableOverlaysProps) {
  const { t } = useI18n();
  const imeComposingRef = useRef(false);
  const imeEndAtRef = useRef(0);

  if (typeof document === "undefined") return null;

  const menuCoords = contextMenu
    ? clampFixedOverlayCoords(contextMenu.x, contextMenu.y, 224, 280)
    : null;

  return (
    <>
      {floatingEditor &&
        createPortal(
          <div
            data-testid="vtable-floating-editor"
            style={{
              left: `${floatingEditor.fixedLeft}px`,
              top: `${floatingEditor.fixedTop}px`,
              minWidth: `${floatingEditor.width}px`,
              minHeight: `${floatingEditor.height}px`,
            }}
            className="fixed z-50 flex items-center rounded-[var(--tone-radius-sm)] border-2 border-[var(--tone-accent)] bg-[var(--tone-bg-popover)] p-1 shadow-[var(--tone-shadow-lg)]"
          >
            {isSingleSelectField(floatingEditor.field) ||
            isMultiSelectField(floatingEditor.field) ? (
              <InlineSelectCellPopover
                field={floatingEditor.field}
                mode={isMultiSelectField(floatingEditor.field) ? "multi" : "single"}
                value={floatingEditor.draftRich}
                open
                onOpenChange={(open) => {
                  if (!open) closeFloatingEditor();
                }}
                onCommitSingle={(nextVal) => {
                  void onCommitCell(floatingEditor.record, floatingEditor.field, nextVal);
                  closeFloatingEditor();
                }}
                onCommitMulti={(nextVals) => {
                  setFloatingEditor((prev) => (prev ? { ...prev, draftRich: nextVals } : null));
                  onActiveDraftChange?.({
                    recordId: floatingEditor.record.id,
                    fieldKey: floatingEditor.field.field_key,
                    localValue: nextVals,
                    baseVersion: floatingEditor.record.data_version,
                  });
                  if (onCommitMultiSelect) {
                    void onCommitMultiSelect(floatingEditor.record, floatingEditor.field, nextVals);
                  }
                }}
                trigger={
                  <ToneButton variant="secondary" size="xs" className="w-full justify-between">
                    <span className="truncate">{floatingEditor.field.name}</span>
                  </ToneButton>
                }
              />
            ) : isUserField(floatingEditor.field) ||
              isAttachmentField(floatingEditor.field) ||
              isRelationField(floatingEditor.field) ? (
              <div className="w-72 space-y-2 p-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                    {floatingEditor.field.name}
                  </span>
                  <ToneButton
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.close")}
                    onClick={closeFloatingEditor}
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </div>
                <TableFieldEditor
                  tableId={tableId}
                  spaceSlug={spaceSlug}
                  field={floatingEditor.field}
                  value={floatingEditor.draftRich}
                  record={floatingEditor.record}
                  onChange={(nextVal) => {
                    setFloatingEditor((prev) => (prev ? { ...prev, draftRich: nextVal } : null));
                    onActiveDraftChange?.({
                      recordId: floatingEditor.record.id,
                      fieldKey: floatingEditor.field.field_key,
                      localValue: nextVal,
                      baseVersion: floatingEditor.record.data_version,
                    });
                    if (onCommitCellValue) {
                      void onCommitCellValue(floatingEditor.record, floatingEditor.field, nextVal);
                    }
                  }}
                />
              </div>
            ) : (
              <ToneInput
                size="sm"
                autoFocus
                value={floatingEditor.draftText}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeEndAtRef.current = Date.now();
                }}
                onChange={(e) => {
                  const nextText = e.target.value;
                  setFloatingEditor((prev) => (prev ? { ...prev, draftText: nextText } : null));
                  onActiveDraftChange?.({
                    recordId: floatingEditor.record.id,
                    fieldKey: floatingEditor.field.field_key,
                    localValue: nextText,
                    baseVersion: floatingEditor.record.data_version,
                  });
                }}
                onBlur={() => void commitFloatingText()}
                onKeyDown={(e) => {
                  if (shouldIgnoreEnterForIME(e, imeComposingRef.current, imeEndAtRef.current)) {
                    return;
                  }
                  const action = resolveInlineEditKeyAction(
                    e,
                    imeComposingRef.current,
                    imeEndAtRef.current,
                  );
                  if (action === "commit") {
                    e.preventDefault();
                    void commitFloatingText();
                  } else if (action === "cancel") {
                    e.preventDefault();
                    closeFloatingEditor();
                  }
                }}
                className="h-8 w-full border-0 bg-transparent shadow-none focus-visible:ring-0"
              />
            )}
          </div>,
          document.body,
        )}

      {contextMenu &&
        menuCoords &&
        createPortal(
          <div
            role="menu"
            onMouseDown={(e) => e.stopPropagation()}
            style={{ left: `${menuCoords.left}px`, top: `${menuCoords.top}px` }}
            className="fixed z-50 w-52 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-popover)] p-1 shadow-[var(--tone-shadow-lg)]"
          >
            {contextMenu.kind === "column" ? (
              <div className="space-y-0.5 text-[length:var(--tone-text-xs)]">
                <div className="truncate px-2 py-1 font-medium text-[var(--tone-ink-muted)]">
                  {contextMenu.field.name}
                </div>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    onChangeSort({ fieldKey: contextMenu.field.field_key, dir: "asc" });
                    setContextMenu(null);
                  }}
                >
                  <ArrowUpAZ
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.ext.sortAsc")}
                </ToneButton>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    onChangeSort({ fieldKey: contextMenu.field.field_key, dir: "desc" });
                    setContextMenu(null);
                  }}
                >
                  <ArrowDownAZ
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.ext.sortDesc")}
                </ToneButton>
                {contextMenu.field.type === "ai" && onRunAiColumn && (
                  <div className="border-t border-[var(--tone-border-subtle)] pt-1">
                    <div className="flex items-center gap-1 px-2 py-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-info-ink)]">
                      <Cpu className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      {t("tables.aiFill.sectionHeader")}
                    </div>
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="w-full justify-start gap-2"
                      onClick={() => {
                        void onRunAiColumn(contextMenu.field, "all");
                        setContextMenu(null);
                      }}
                    >
                      <Play
                        className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.aiFill.runAllRows")}
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="w-full justify-start gap-2"
                      onClick={() => {
                        void onRunAiColumn(contextMenu.field, "empty_only");
                        setContextMenu(null);
                      }}
                    >
                      <Sparkles
                        className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.aiFill.fillEmptyRows")}
                    </ToneButton>
                  </div>
                )}
                {onChangeColumnSummary && (
                  <div className="border-t border-[var(--tone-border-subtle)] pt-1">
                    <div className="flex items-center gap-1 px-2 py-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      <Sigma
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.vtable.columnSummaryLabel")}
                    </div>
                    <div className="grid grid-cols-3 gap-0.5 px-1 pb-1">
                      {SUMMARY_FNS.map((fn) => (
                        <ToneButton
                          key={fn}
                          variant={
                            summaries?.[contextMenu.field.field_key] === fn ? "secondary" : "ghost"
                          }
                          size="xs"
                          className="h-6 px-1.5 text-[length:var(--tone-text-caption)]"
                          onClick={() => {
                            onChangeColumnSummary(contextMenu.field.field_key, fn);
                            setContextMenu(null);
                          }}
                        >
                          {fn}
                        </ToneButton>
                      ))}
                    </div>
                  </div>
                )}
                <div className="border-t border-[var(--tone-border-subtle)] pt-1">
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start gap-2"
                    onClick={() => {
                      onEditField(contextMenu.field);
                      setContextMenu(null);
                    }}
                  >
                    <Pencil
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.ext.editField")}
                  </ToneButton>
                  {onHideField && (
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="w-full justify-start gap-2"
                      onClick={() => {
                        onHideField(contextMenu.field.field_key);
                        setContextMenu(null);
                      }}
                    >
                      <EyeOff
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.ext.hideField")}
                    </ToneButton>
                  )}
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start gap-2 text-[var(--tone-danger-ink)]"
                    onClick={() => {
                      onDeleteField(contextMenu.field);
                      setContextMenu(null);
                    }}
                  >
                    <Trash2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.ext.deleteField")}
                  </ToneButton>
                </div>
              </div>
            ) : (
              <div className="space-y-0.5 text-[length:var(--tone-text-xs)]">
                <div className="tone-tabular px-2 py-1 font-medium text-[var(--tone-ink-muted)]">
                  #{contextMenu.record.auto_number}
                </div>
                <ToneButton
                  variant="ghost"
                  size="xs"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    onOpenRecordDetail(contextMenu.record);
                    setContextMenu(null);
                  }}
                >
                  <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  {t("tables.ext.openDetails")}
                </ToneButton>
                {onDuplicateRecord && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start gap-2"
                    onClick={() => {
                      onDuplicateRecord(contextMenu.record);
                      setContextMenu(null);
                    }}
                  >
                    <Copy
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.ext.duplicateRow")}
                  </ToneButton>
                )}
                {onCopyRecordRef && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="w-full justify-start gap-2"
                    onClick={() => {
                      onCopyRecordRef(contextMenu.record);
                      setContextMenu(null);
                    }}
                  >
                    <Link2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("vault.ext.copyUri")}
                  </ToneButton>
                )}
                {onDeleteRecord && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    disabled={Boolean(contextMenu.record.locked)}
                    className="w-full justify-start gap-2 text-[var(--tone-danger-ink)]"
                    onClick={() => {
                      onDeleteRecord(contextMenu.record);
                      setContextMenu(null);
                    }}
                  >
                    <Trash2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.ext.deleteRow")}
                  </ToneButton>
                )}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
