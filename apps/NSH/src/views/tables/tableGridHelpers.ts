/**
 * Pure domain helpers for TablesView Excel-grade grid navigation (W19),
 * inline new row & column visibility/header menu (W22), and Row-as-Page 3-mode open (W23).
 */
import { resolvedLocale } from "../../lib/i18n";
import type { TableField, TableFieldType, TableRecord } from "../../lib/types";
import type { ToneIconName } from "../../ui";

export interface GridCellCoord {
  row: number;
  col: number;
}

export type GridNavDirection =
  | "up"
  | "down"
  | "left"
  | "right"
  | "next"
  | "prev"
  | "commitDown";

export type RowPageOpenMode = "peek" | "center" | "full";

export const ROW_PAGE_MODES: readonly RowPageOpenMode[] = ["peek", "center", "full"];

export interface GridKeyLike {
  key: string;
  modifiers?: {
    shift?: boolean;
    control?: boolean;
    alt?: boolean;
    platform?: boolean;
  };
  isComposing?: boolean;
}

/* ── W19: Grid Cell Focus & Keyboard Traversal ───────────────────────── */

/** Clamps a coordinate to valid grid bounds, or returns null if the grid is empty. */
export function clampCellCoord(
  coord: GridCellCoord | null | undefined,
  rowCount: number,
  colCount: number,
): GridCellCoord | null {
  if (!coord || rowCount <= 0 || colCount <= 0) return null;
  const row = Math.max(0, Math.min(rowCount - 1, Math.trunc(coord.row)));
  const col = Math.max(0, Math.min(colCount - 1, Math.trunc(coord.col)));
  return { row, col };
}

/**
 * Computes the next focused cell for Excel-grade keyboard traversal:
 * - `up`/`down`/`left`/`right`: clamped within visible rows/columns
 * - `next` (Tab): moves right and wraps to col 0 of the next row
 * - `prev` (Shift+Tab): moves left and wraps to last col of the previous row
 * - `commitDown` (Enter): moves down one row in the same column
 */
export function moveGridCellFocus(
  current: GridCellCoord | null,
  direction: GridNavDirection,
  rowCount: number,
  colCount: number,
): GridCellCoord | null {
  if (rowCount <= 0 || colCount <= 0) return null;
  const base = clampCellCoord(current, rowCount, colCount);
  if (!base) return { row: 0, col: 0 };

  switch (direction) {
    case "up":
      return { row: Math.max(0, base.row - 1), col: base.col };
    case "down":
    case "commitDown":
      return { row: Math.min(rowCount - 1, base.row + 1), col: base.col };
    case "left":
      return { row: base.row, col: Math.max(0, base.col - 1) };
    case "right":
      return { row: base.row, col: Math.min(colCount - 1, base.col + 1) };
    case "next": {
      if (base.col + 1 < colCount) {
        return { row: base.row, col: base.col + 1 };
      }
      if (base.row + 1 < rowCount) {
        return { row: base.row + 1, col: 0 };
      }
      return base;
    }
    case "prev": {
      if (base.col > 0) {
        return { row: base.row, col: base.col - 1 };
      }
      if (base.row > 0) {
        return { row: base.row - 1, col: colCount - 1 };
      }
      return base;
    }
  }
}

/** Guards keyboard shortcuts while CJK IME composition is active. */
export function shouldIgnoreKeyForIme(
  e: { isComposing?: boolean } | null | undefined,
  composingFlag: boolean,
): boolean {
  return Boolean(composingFlag || e?.isComposing);
}

/** Returns true when a hardware key event represents a direct printable character to begin inline edit. */
export function isPrintableDirectTypeKey(e: GridKeyLike): boolean {
  if (e.isComposing) return false;
  const mods = e.modifiers;
  if (mods?.control || mods?.alt || mods?.platform) return false;
  if (!e.key || e.key.length !== 1) return false;
  // Ignore control chars like \r, \n, \t
  const code = e.key.charCodeAt(0);
  return code >= 0x20 && code !== 0x7f;
}

/** Parses inline text input into the strongly-typed cell value for a field. */
export function parseInlineCellInput(
  field: TableField,
  rawText: string,
): string | number | boolean | string[] | null {
  if (field.type === "number") {
    const trimmed = rawText.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (field.type === "multi_select") {
    return rawText
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (field.type === "boolean") {
    const low = rawText.trim().toLowerCase();
    return low === "true" || low === "1" || low === "yes" || low === "是";
  }
  return rawText;
}

/** Converts any stored cell value to an editable text string. */
export function rawCellToEditableText(
  raw: string | number | boolean | string[] | null | undefined,
): string {
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) return raw.join(", ");
  return String(raw);
}

/** Maps a TableFieldType to a crisp monochrome ToneIcon name. */
export function resolveFieldTypeIcon(type: TableFieldType): ToneIconName {
  switch (type) {
    case "number":
      return "hash";
    case "boolean":
      return "check-square";
    case "date":
      return "calendar";
    case "select":
      return "tag";
    case "multi_select":
      return "layers";
    case "url":
      return "link";
    case "email":
      return "message-square";
    case "relation":
      return "git-branch";
    default:
      return "type";
  }
}

/* ── W22: Column Visibility & Inline Bottom New Row ──────────────────── */

function toHiddenSet(hiddenKeys: ReadonlySet<string> | readonly string[]): Set<string> {
  return hiddenKeys instanceof Set ? new Set(hiddenKeys) : new Set(hiddenKeys);
}

/** Filters fields to those currently visible. */
export function getVisibleFields(
  fields: readonly TableField[],
  hiddenKeys: ReadonlySet<string> | readonly string[],
): TableField[] {
  const hidden = toHiddenSet(hiddenKeys);
  const visible = fields.filter((f) => !hidden.has(f.key));
  // Safety invariant: if every field ended up hidden, fall back to the first column
  if (visible.length === 0 && fields.length > 0) {
    return [fields[0]];
  }
  return visible;
}

/** Returns only the fields currently hidden. */
export function getHiddenFields(
  fields: readonly TableField[],
  hiddenKeys: ReadonlySet<string> | readonly string[],
): TableField[] {
  const hidden = toHiddenSet(hiddenKeys);
  const visible = getVisibleFields(fields, hidden);
  const visibleKeys = new Set(visible.map((f) => f.key));
  return fields.filter((f) => !visibleKeys.has(f.key));
}

/** Returns true only when hiding `fieldKey` leaves at least one column visible. */
export function canHideColumn(
  fields: readonly TableField[],
  hiddenKeys: ReadonlySet<string> | readonly string[],
  fieldKey: string,
): boolean {
  const visible = getVisibleFields(fields, hiddenKeys);
  if (visible.length <= 1) return false;
  return visible.some((f) => f.key === fieldKey);
}

/** Toggles a column's hidden state while guaranteeing at least one column stays visible. */
export function toggleColumnVisibility(
  fields: readonly TableField[],
  hiddenKeys: readonly string[],
  fieldKey: string,
  forceVisible?: boolean,
): string[] {
  const set = new Set(hiddenKeys);
  const isCurrentlyHidden = set.has(fieldKey);
  const shouldShow = forceVisible !== undefined ? forceVisible : isCurrentlyHidden;

  if (shouldShow) {
    set.delete(fieldKey);
    return sanitizeHiddenColumnKeys(fields, [...set]);
  }

  if (!canHideColumn(fields, set, fieldKey)) {
    return sanitizeHiddenColumnKeys(fields, [...set]);
  }
  set.add(fieldKey);
  return sanitizeHiddenColumnKeys(fields, [...set]);
}

/** Strips hidden keys for deleted fields and guarantees >= 1 visible column. */
export function sanitizeHiddenColumnKeys(
  fields: readonly TableField[],
  hiddenKeys: readonly string[],
): string[] {
  if (fields.length === 0) return [];
  const validKeys = new Set(fields.map((f) => f.key));
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const key of hiddenKeys) {
    if (validKeys.has(key) && !seen.has(key)) {
      seen.add(key);
      cleaned.push(key);
    }
  }
  if (cleaned.length >= fields.length) {
    // Keep the first field visible
    return cleaned.filter((k) => k !== fields[0].key);
  }
  return cleaned;
}

/** Restores all hidden columns. */
export function restoreAllHiddenColumns(): string[] {
  return [];
}

export function hiddenColumnsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.hiddenCols.${spaceId}.${tableId}`;
}

export function frozenColumnsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.frozenCols.${spaceId}.${tableId}`;
}

export function propertyOrderStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.propOrder.${spaceId}.${tableId}`;
}

/** Toggles whether a column key is pinned/frozen at the left edge of Grid view. */
export function toggleFrozenColumn(frozenKeys: readonly string[], fieldKey: string): string[] {
  if (frozenKeys.includes(fieldKey)) {
    return frozenKeys.filter((k) => k !== fieldKey);
  }
  return [...frozenKeys, fieldKey];
}

/** Orders visible columns so frozen columns sit pinned on the left edge while preserving relative order. */
export function applyFrozenColumnOrder(
  fields: readonly TableField[],
  frozenKeys: readonly string[],
): TableField[] {
  if (frozenKeys.length === 0) return [...fields];
  const frozenSet = new Set(frozenKeys);
  const frozen = fields.filter((f) => frozenSet.has(f.key));
  const unfrozen = fields.filter((f) => !frozenSet.has(f.key));
  return [...frozen, ...unfrozen];
}

/** Orders fields according to user-customized Row-as-Page property order. */
export function orderFieldsByPropertyOrder(
  fields: readonly TableField[],
  orderKeys: readonly string[],
): TableField[] {
  if (orderKeys.length === 0) return [...fields];
  const byKey = new Map<string, TableField>();
  for (const f of fields) byKey.set(f.key, f);
  const out: TableField[] = [];
  const seen = new Set<string>();
  for (const key of orderKeys) {
    const f = byKey.get(key);
    if (f && !seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  }
  for (const f of fields) {
    if (!seen.has(f.key)) {
      seen.add(f.key);
      out.push(f);
    }
  }
  return out;
}

/** Moves a property key up (-1) or down (+1) in the Row-as-Page property order. */
export function movePropertyOrder(
  fields: readonly TableField[],
  currentOrder: readonly string[],
  fieldKey: string,
  delta: -1 | 1,
): string[] {
  const ordered = orderFieldsByPropertyOrder(fields, currentOrder).map((f) => f.key);
  const idx = ordered.indexOf(fieldKey);
  if (idx < 0) return ordered;
  const target = idx + delta;
  if (target < 0 || target >= ordered.length) return ordered;
  const next = [...ordered];
  const [moved] = next.splice(idx, 1);
  next.splice(target, 0, moved);
  return next;
}

/** Resolves the primary text field (or first field) and builds initial cells for inline `+ New row`. */
export function buildInlineNewRowCells(
  fields: readonly TableField[],
  primaryValue: string,
): { cells: TableRecord["cells"]; primaryField: TableField | null } {
  const primaryField = fields.find((f) => f.type === "text") ?? fields[0] ?? null;
  const trimmed = primaryValue.trim();
  if (!primaryField || !trimmed) {
    return { cells: {}, primaryField };
  }
  return {
    cells: {
      [primaryField.key]: parseInlineCellInput(primaryField, trimmed),
    },
    primaryField,
  };
}

/* ── W23: Row-as-Page 3-Mode Open ────────────────────────────────────── */

/** Normalizes any persisted or external open mode string to a valid `RowPageOpenMode`. */
export function normalizeRowPageMode(raw: unknown): RowPageOpenMode {
  if (raw === "peek" || raw === "center" || raw === "full") return raw;
  return "peek";
}

/** Cycles through `peek -> center -> full -> peek`. */
export function cycleRowPageMode(current: RowPageOpenMode): RowPageOpenMode {
  const idx = ROW_PAGE_MODES.indexOf(current);
  return ROW_PAGE_MODES[(idx + 1) % ROW_PAGE_MODES.length];
}

export function rowPageModeStorageKey(spaceId: string): string {
  return `fdbase.table.rowPageMode.${spaceId}`;
}

/* ── Bilingual UI Copy (local to tables/ — zero edits to src/lib/i18n) ─ */

export interface TablesGridCopy {
  // W22 inline new row
  newRowLabel: string;
  newRowPlaceholder: string;
  newRowEnterHint: string;
  // W22 column header menu
  colMenuA11y: string;
  sortAsc: string;
  sortDesc: string;
  clearSort: string;
  editField: string;
  insertLeft: string;
  insertRight: string;
  freezeColumn: string;
  unfreezeColumn: string;
  hideColumn: string;
  deleteColumn: string;
  confirmDeleteInline: string;
  cancelDeleteInline: string;
  deleteColumnTitle: string;
  deleteColumnDesc: string;
  confirmDeleteColumn: string;
  columnsButton: string;
  hiddenColumnsCount: (n: number) => string;
  showAllColumns: string;
  visibleLabel: string;
  hiddenLabel: string;
  // W19 grid inline edit
  openRowBtn: string;
  cellEditHint: string;
  // W23 Row-as-Page 3 modes
  modePeek: string;
  modeCenter: string;
  modeFull: string;
  propertiesSection: string;
  hideProperties: string;
  showProperties: string;
  resetPropertyOrder: string;
  movePropertyUp: string;
  movePropertyDown: string;
  backToTable: string;
  untitledRecord: string;
  liveSynced: string;
  saving: string;
}

export function tablesGridCopy(): TablesGridCopy {
  const zh = resolvedLocale() === "zh-CN";
  if (zh) {
    return {
      newRowLabel: "新建一行",
      newRowPlaceholder: "输入内容后按 Enter 立即创建，继续录入下一行…",
      newRowEnterHint: "Enter 创建",
      colMenuA11y: "列操作菜单",
      sortAsc: "升序排列",
      sortDesc: "降序排列",
      clearSort: "清除排序",
      editField: "重命名 / 修改字段类型",
      insertLeft: "在左侧插入列",
      insertRight: "在右侧插入列",
      freezeColumn: "冻结此列",
      unfreezeColumn: "取消冻结",
      hideColumn: "隐藏此列",
      deleteColumn: "删除列",
      confirmDeleteInline: "再次点击确认删除",
      cancelDeleteInline: "取消",
      deleteColumnTitle: "删除字段列",
      deleteColumnDesc: "删除该列将从表结构中移除此字段及其单元格数据，操作不可撤销。",
      confirmDeleteColumn: "确认删除",
      columnsButton: "列显隐",
      hiddenColumnsCount: (n: number) => `已隐藏 ${n} 列`,
      showAllColumns: "全部显示",
      visibleLabel: "显示中",
      hiddenLabel: "已隐藏",
      openRowBtn: "打开",
      cellEditHint: "双击或直接键入编辑",
      modePeek: "侧边预览",
      modeCenter: "居中弹窗",
      modeFull: "全屏文档",
      propertiesSection: "属性",
      hideProperties: "收起属性",
      showProperties: "展开属性",
      resetPropertyOrder: "恢复默认顺序",
      movePropertyUp: "上移属性",
      movePropertyDown: "下移属性",
      backToTable: "返回多维表",
      untitledRecord: "未命名记录",
      liveSynced: "已实时同步",
      saving: "同步中…",
    };
  }
  return {
    newRowLabel: "New row",
    newRowPlaceholder: "Type a title and press Enter to add, keep typing for next row…",
    newRowEnterHint: "Enter to add",
    colMenuA11y: "Column menu",
    sortAsc: "Sort ascending",
    sortDesc: "Sort descending",
    clearSort: "Clear sort",
    editField: "Rename / Change type",
    insertLeft: "Insert column left",
    insertRight: "Insert column right",
    freezeColumn: "Freeze column",
    unfreezeColumn: "Unfreeze column",
    hideColumn: "Hide column",
    deleteColumn: "Delete column",
    confirmDeleteInline: "Confirm delete?",
    cancelDeleteInline: "Cancel",
    deleteColumnTitle: "Delete column",
    deleteColumnDesc: "Deleting this column removes the field and its cell values from the table. This cannot be undone.",
    confirmDeleteColumn: "Delete column",
    columnsButton: "Columns",
    hiddenColumnsCount: (n: number) => `${n} hidden`,
    showAllColumns: "Show all",
    visibleLabel: "Visible",
    hiddenLabel: "Hidden",
    openRowBtn: "Open",
    cellEditHint: "Double-click or type to edit",
    modePeek: "Side peek",
    modeCenter: "Center modal",
    modeFull: "Full page",
    propertiesSection: "Properties",
    hideProperties: "Hide properties",
    showProperties: "Show properties",
    resetPropertyOrder: "Reset order",
    movePropertyUp: "Move property up",
    movePropertyDown: "Move property down",
    backToTable: "Back to table",
    untitledRecord: "Untitled record",
    liveSynced: "Synced",
    saving: "Syncing…",
  };
}
