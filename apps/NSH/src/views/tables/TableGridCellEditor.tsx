/**
 * TableGridCellEditor (W19) — Excel-grade inline cell editing, keyboard traversal,
 * multi-cell range selection, and TSV copy/paste helpers.
 *
 * - Single-click focuses a cell with crisp Tone UI focus ring
 * - Double-click or direct typing enters inline edit mode inside the cell (no modal friction)
 * - Tab moves right, Shift+Tab moves left, Enter commits and moves down, Esc cancels edit
 * - Read-only computed fields (`rollup`, `formula`) render cleanly without editing friction
 * - Pure TSV serialize/parse/patch helpers power Cmd/Ctrl+C and Cmd/Ctrl+V multi-cell copy/paste
 */
import { effect, type InputRef, type JSX, type KeyEvent, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import type { TableField, TableRecord } from "../../lib/types";
import { MOTION, ToneIcon } from "../../ui";
import { formatCellValue, type RelationLinkItem } from "../workspace/workspaceData";
import {
  type ExtendedFieldMeta,
  getTagToneSpec,
  isReadOnlyFieldKind,
  resolveExtendedFieldKind,
  TableFieldCellBadge,
} from "./TableFieldWidgets";
import {
  type GridCellCoord,
  parseInlineCellInput,
  rawCellToEditableText,
  shouldIgnoreKeyForIme,
  tablesGridCopy,
} from "./tableGridHelpers";

export interface GridCellRange {
  start: GridCellCoord;
  end: GridCellCoord;
}

export interface NormalizedGridCellRange {
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

export interface TsvRecordPatch {
  recordId: string;
  cells: TableRecord["cells"];
  changedCells: number;
}

/** Normalizes any anchor/focus coordinate pair into inclusive min/max bounds. */
export function normalizeCellRange(range: GridCellRange | null | undefined): NormalizedGridCellRange | null {
  if (!range) return null;
  return {
    minRow: Math.min(range.start.row, range.end.row),
    maxRow: Math.max(range.start.row, range.end.row),
    minCol: Math.min(range.start.col, range.end.col),
    maxCol: Math.max(range.start.col, range.end.col),
  };
}

/** Returns true if `(row, col)` falls within the normalized range. */
export function isCellInRange(
  row: number,
  col: number,
  range: GridCellRange | null | undefined,
): boolean {
  const norm = normalizeCellRange(range);
  if (!norm) return false;
  return row >= norm.minRow && row <= norm.maxRow && col >= norm.minCol && col <= norm.maxCol;
}

/** Serializes a rectangular range of table cells into clipboard TSV (tab-separated, newline rows). */
export function serializeCellsToTsv(
  records: readonly TableRecord[],
  fields: readonly TableField[],
  range: GridCellRange,
): string {
  const norm = normalizeCellRange(range);
  if (!norm || records.length === 0 || fields.length === 0) return "";
  const lines: string[] = [];
  const maxRow = Math.min(records.length - 1, norm.maxRow);
  const maxCol = Math.min(fields.length - 1, norm.maxCol);

  for (let r = Math.max(0, norm.minRow); r <= maxRow; r += 1) {
    const rec = records[r];
    if (!rec) continue;
    const cols: string[] = [];
    for (let c = Math.max(0, norm.minCol); c <= maxCol; c += 1) {
      const field = fields[c];
      if (!field) continue;
      const raw = rec.cells[field.key];
      const text = rawCellToEditableText(raw).replace(/\t/g, " ").replace(/\r?\n/g, " ");
      cols.push(text);
    }
    lines.push(cols.join("\t"));
  }
  return lines.join("\n");
}

/** Parses TSV clipboard text into a 2D string matrix, ignoring a single trailing blank newline. */
export function parseTsvClipboard(text: string): string[][] {
  if (!text) return [];
  const cleaned = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = cleaned.endsWith("\n") ? cleaned.slice(0, -1).split("\n") : cleaned.split("\n");
  if (lines.length === 0) return [];
  return lines.map((line) => line.split("\t"));
}

/**
 * Computes per-record cell patches for pasting a TSV matrix starting at `startCoord`.
 * Automatically skips read-only computed columns (`rollup`, `formula`) and parses typed values.
 */
export function computeTsvPastePatches(
  records: readonly TableRecord[],
  fields: readonly TableField[],
  startCoord: GridCellCoord,
  matrix: readonly (readonly string[])[],
  metaByKey?: Readonly<Record<string, ExtendedFieldMeta>>,
): TsvRecordPatch[] {
  if (matrix.length === 0 || records.length === 0 || fields.length === 0) return [];
  const patches: TsvRecordPatch[] = [];

  for (let rOff = 0; rOff < matrix.length; rOff += 1) {
    const targetRow = startCoord.row + rOff;
    if (targetRow < 0 || targetRow >= records.length) break;
    const rec = records[targetRow];
    const rowValues = matrix[rOff];
    if (!rec || !rowValues) continue;

    let changedCells = 0;
    const nextCells: TableRecord["cells"] = { ...rec.cells };

    for (let cOff = 0; cOff < rowValues.length; cOff += 1) {
      const targetCol = startCoord.col + cOff;
      if (targetCol < 0 || targetCol >= fields.length) break;
      const field = fields[targetCol];
      if (!field) continue;
      const kind = resolveExtendedFieldKind(field, metaByKey?.[field.key]);
      if (isReadOnlyFieldKind(kind)) continue;

      const rawText = rowValues[cOff] ?? "";
      const parsed = parseInlineCellInput(field, rawText);
      const prevText = rawCellToEditableText(rec.cells[field.key]);
      const nextText = rawCellToEditableText(parsed);
      if (prevText !== nextText) {
        nextCells[field.key] = parsed;
        changedCells += 1;
      }
    }

    if (changedCells > 0) {
      patches.push({ recordId: rec.id, cells: nextCells, changedCells });
    }
  }

  return patches;
}

export interface TableGridCellEditorProps {
  row: number;
  column: number;
  field: TableField;
  record: TableRecord;
  allFields: readonly TableField[];
  fieldMeta?: ExtendedFieldMeta | null;
  relatedRecordsByTable?: Readonly<Record<string, readonly TableRecord[]>>;
  isPrimaryColumn: boolean;
  focusedCell: () => GridCellCoord | null;
  selectionRange?: () => GridCellRange | null;
  editingCell: () => GridCellCoord | null;
  editSeedText: () => string | null;
  onFocusCell: (row: number, col: number) => void;
  onStartEdit: (row: number, col: number, seedText?: string | null) => void;
  onCommitEdit: (
    record: TableRecord,
    field: TableField,
    nextVal: string | number | boolean | string[] | null,
    navAfter?: "commitDown" | "next" | "prev" | "stay",
  ) => void;
  onCancelEdit: (row: number, col: number) => void;
  onToggleBoolean: (record: TableRecord, field: TableField, nextVal: boolean) => void;
  onOpenRowPage: (record: TableRecord) => void;
  onOpenRelation?: (link: RelationLinkItem) => void;
  onImeChange?: (composing: boolean) => void;
}

export function TableGridCellEditor(props: TableGridCellEditorProps): JSX.Element {
  const hovered = signal<boolean>(false);
  const draft = signal<string>("");
  const composing = signal<boolean>(false);
  let inputRef: InputRef | null = null;
  let committedForSession = false;

  const fieldKind = () => resolveExtendedFieldKind(props.field, props.fieldMeta);
  const isReadOnly = () => isReadOnlyFieldKind(fieldKind());

  const isFocused = () => {
    const f = props.focusedCell();
    return Boolean(f && f.row === props.row && f.col === props.column);
  };

  const inRange = () => isCellInRange(props.row, props.column, props.selectionRange?.() ?? null);

  const isEditing = () => {
    if (isReadOnly()) return false;
    const e = props.editingCell();
    return Boolean(e && e.row === props.row && e.col === props.column);
  };

  effect(() => {
    if (isEditing()) {
      committedForSession = false;
      const seed = props.editSeedText();
      const nextDraft =
        seed !== null ? seed : rawCellToEditableText(props.record.cells[props.field.key]);
      void Promise.resolve().then(() => {
        draft.set(nextDraft);
        inputRef?.focus();
      });
    }
  });

  const commitCurrentDraft = (navAfter: "commitDown" | "next" | "prev" | "stay") => {
    if (committedForSession) return;
    committedForSession = true;
    const parsed = parseInlineCellInput(props.field, draft());
    props.onCommitEdit(props.record, props.field, parsed, navAfter);
  };

  const handleEditorKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, composing())) return;
    if (e.key === "Escape") {
      committedForSession = true;
      props.onCancelEdit(props.row, props.column);
      return;
    }
    if (e.key === "Tab") {
      commitCurrentDraft(e.modifiers.shift ? "prev" : "next");
      return;
    }
    if (e.key === "Enter") {
      commitCurrentDraft("commitDown");
    }
  };

  const formattedText = () => formatCellValue(props.field, props.record.cells[props.field.key]);
  const rawVal = () => props.record.cells[props.field.key];
  const isNumber = () => fieldKind() === "number";
  const isBool = () => fieldKind() === "boolean";
  const isSelect = () => fieldKind() === "select";
  const isDate = () => fieldKind() === "date";
  const isLink = () => fieldKind() === "url" || fieldKind() === "email";
  const usesRichWidgetBadge = () => {
    const k = fieldKind();
    return (
      k === "multi_select" ||
      k === "date_range" ||
      k === "member" ||
      k === "relation" ||
      k === "rollup" ||
      k === "formula"
    );
  };

  return (
    <View
      testID={`tables-cell-${props.row}-${props.field.key}`}
      class={`flex-1 h-full flex-row items-center px-2.5 min-w-0 rounded-[4px] ${
        isEditing()
          ? "bg-composer outline-2 outline-ring"
          : isFocused()
            ? "outline-2 outline-ring bg-tint-field/60"
            : inRange()
              ? "bg-cobalt/10"
              : ""
      }`}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
    >
      <If
        when={isEditing() && !isBool()}
        else={
          <View class="flex-1 flex-row items-center justify-between gap-1.5 min-w-0 h-full">
            <If when={isBool()}>
              <Button
                testID={`tables-cell-bool-${props.row}-${props.field.key}`}
                accessibilityLabel={props.field.name}
                style={MOTION.press}
                class={`h-4 w-4 rounded-[4px] border items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                  Boolean(rawVal())
                    ? "bg-foreground border-foreground"
                    : "bg-background border-outline hover:border-foreground"
                }`}
                onPress={() => {
                  props.onFocusCell(props.row, props.column);
                  props.onToggleBoolean(props.record, props.field, !Boolean(rawVal()));
                }}
              >
                <If when={Boolean(rawVal())}>
                  <ToneIcon name="check" size={11} class="tint-background" />
                </If>
              </Button>
            </If>

            <If when={isSelect()}>
              <View class="flex-1 flex-row items-center min-w-0">
                <If
                  when={Boolean(formattedText())}
                  else={<Text class="text-xs text-ink-tertiary"> </Text>}
                >
                  {(() => {
                    const tone = () =>
                      getTagToneSpec(formattedText(), props.fieldMeta?.optionColors);
                    return (
                      <View class={`px-2 py-0.5 rounded-[6px] max-w-full ${tone().badgeClass}`}>
                        <Text class={`text-xs font-medium truncate ${tone().textClass}`}>
                          {formattedText()}
                        </Text>
                      </View>
                    );
                  })()}
                </If>
              </View>
            </If>

            <If when={usesRichWidgetBadge()}>
              <TableFieldCellBadge
                field={props.field}
                record={props.record}
                meta={props.fieldMeta}
                allFields={props.allFields}
                relatedRecordsByTable={props.relatedRecordsByTable}
                onOpenRelation={props.onOpenRelation}
              />
            </If>

            <If when={!isBool() && !isSelect() && !usesRichWidgetBadge()}>
              <Text
                class={`flex-1 text-sm truncate ${
                  isNumber()
                    ? "text-right tabular-nums text-foreground"
                    : isDate()
                      ? "tabular-nums text-ink-secondary"
                      : isLink()
                        ? "text-cobalt"
                        : props.isPrimaryColumn
                          ? "font-medium text-foreground"
                          : "text-foreground"
                }`}
              >
                {formattedText()}
              </Text>
            </If>

            {/* Primary-column hover/focus Notion-style Open button for Row-as-Page */}
            <If when={props.isPrimaryColumn && (hovered() || isFocused())}>
              <Button
                testID={`tables-cell-open-row-${props.record.id}`}
                accessibilityLabel={t("tables.rowAsPage")}
                style={MOTION.press}
                class="h-6 px-1.5 rounded-[5px] bg-surface border border-border flex-row items-center gap-1 shrink-0 hover:bg-tint-strong active:scale-[0.95]"
                onPress={() => props.onOpenRowPage(props.record)}
              >
                <ToneIcon name="panel-right" size={11} class="tint-ink-secondary" />
                <Text class="text-xs font-medium text-ink-secondary">
                  {tablesGridCopy().openRowBtn}
                </Text>
              </Button>
            </If>
          </View>
        }
      >
        {/* Active Inline Cell Editor */}
        <View class="flex-1 flex-row items-center gap-1 min-w-0">
          <Input
            ref={(node) => {
              inputRef = node;
            }}
            testID={`tables-cell-editor-${props.row}-${props.field.key}`}
            value={draft()}
            autoFocus={true}
            autoCorrect={false}
            spellCheck={false}
            submitBehavior="submit"
            accessibilityLabel={props.field.name}
            placeholder={
              fieldKind() === "date"
                ? "YYYY-MM-DD"
                : fieldKind() === "date_range"
                  ? "YYYY-MM-DD ~ YYYY-MM-DD"
                  : fieldKind() === "select" && (props.field.options?.length ?? 0) > 0
                    ? (props.field.options ?? []).join(" / ")
                    : ""
            }
            class={`flex-1 text-sm text-foreground placeholder:text-ink-tertiary ${
              isNumber() ? "text-right tabular-nums" : ""
            }`}
            onCompositionChange={({ composing: isComp }) => {
              composing.set(isComp);
              props.onImeChange?.(isComp);
            }}
            onChange={({ value }) => draft.set(value)}
            onKeyDown={handleEditorKeyDown}
            onSubmit={() => {
              if (composing()) return;
              commitCurrentDraft("commitDown");
            }}
            onBlur={() => {
              if (composing()) return;
              commitCurrentDraft("stay");
            }}
          />
        </View>
      </If>
    </View>
  );
}
