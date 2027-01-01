/**
 * tableCanvasState — Reactive signal store & rich-editor session factory for `TableCanvas`.
 *
 * Centralizes all table workbench signals into a single typed `TableCanvasState` bag so
 * derived computeds, action controllers, and modular view overlays share signals directly
 * without prop-drilling 60+ individual parameters.
 */
import { signal } from "nsh";
import {
  CodeBlockHighlight,
  createRichEditor,
  type DataTableRef,
  type DataTableSelection,
  type DataTableSort,
  type RichEditorSession,
  RichLink,
  StarterKit,
  TaskList,
} from "nsh/base";
import type {
  TableDashboardConfig,
  TableField,
  TableFormConfig,
  TableRecord,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import type {
  TableFilterGroup,
  TableGroupByConfig,
  TableSortRule,
  TableStarterPreset,
} from "../workspace/workspaceData";
import type {
  ExtendedFieldKind,
  ExtendedFieldMeta,
  ExtendedTableSavedView,
  RollupAggregateOp,
  SelectOptionItem,
  SpaceMemberOption,
} from "./tableContract";
import {
  createDefaultFeishuFieldDraft,
  type FeishuFieldDraftState,
} from "./TableFieldExtraConfig";
import type { GridCellRange } from "./TableGridCellEditor";
import type { GridCellCoord, RowPageOpenMode } from "./tableGridHelpers";

export function createRowBodySession(initialMarkdown: string): RichEditorSession {
  return createRichEditor({
    content: initialMarkdown,
    format: "markdown",
    editable: true,
    extensions: [
      StarterKit.configure({
        codeBlockHighlight: false,
        taskList: false,
        link: false,
        image: { inline: true },
      }),
      CodeBlockHighlight,
      TaskList,
      RichLink,
    ],
  });
}

export function createTableCanvasState() {
  const tables = signal<TableSchema[]>([]);
  const activeTableId = signal<string | null>(null);
  const records = signal<TableRecord[]>([]);
  const recordsTotal = signal<number>(0);
  const loading = signal<boolean>(true);
  const loadingMore = signal<boolean>(false);
  const viewMode = signal<TableViewMode>("grid");

  // Filter, sort, grouping & view-specific selectors
  const filterBarOpen = signal<boolean>(false);
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const filterFieldKey = signal<string>("__all__");
  const filterValueRaw = signal<string>("");
  const filterValueCommitted = signal<string>("");
  const tableSort = signal<DataTableSort | null>(null);
  const tableSelection = signal<DataTableSelection | null>(null);
  const columnWidths = signal<Record<string, number>>({});
  const kanbanGroupByField = signal<string | null>(null);
  const calendarDateField = signal<string | null>(null);
  const ganttEndDateField = signal<string | null>(null);
  const hierarchyEnabled = signal<boolean>(false);
  const viewLocked = signal<boolean>(false);
  const viewOwnerUserId = signal<string | null>(null);
  const activeFormConfig = signal<TableFormConfig | null>(null);
  const activeDashboardConfig = signal<TableDashboardConfig | null>(null);

  // Saved Views (unified with first-class `dashboard`)
  const savedViews = signal<ExtendedTableSavedView[]>([]);
  const activeSavedViewId = signal<string | null>(null);
  const saveViewDialogOpen = signal<boolean>(false);
  const saveViewName = signal<string>("");
  const saveViewError = signal<string | null>(null);
  const advancedFilterGroup = signal<TableFilterGroup | null>(null);
  const advancedSorts = signal<TableSortRule[]>([]);
  const groupByConfig = signal<TableGroupByConfig | null>(null);

  // W20: Extended field metadata, sibling table record cache & space members
  const fieldMetaByKey = signal<Record<string, ExtendedFieldMeta>>({});
  const relatedRecordsByTable = signal<Record<string, TableRecord[]>>({});
  const spaceMembers = signal<SpaceMemberOption[]>([]);

  // Local fallback chrome state (when standalone without external `nodeMeta`)
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

  // Opt-in inline edit bar + W19 cell focus/edit/range signals
  const inlineBarOpen = signal<boolean>(false);
  const selectedRowIndex = signal<number | null>(null);
  const focusedCell = signal<GridCellCoord | null>(null);
  const selectionRange = signal<GridCellRange | null>(null);
  const editingCell = signal<GridCellCoord | null>(null);
  const editSeedText = signal<string | null>(null);
  const gridImeComposing = signal<boolean>(false);
  const inlineFieldKey = signal<string>("");
  const inlineEditValue = signal<string>("");
  const inlineBoolValue = signal<boolean>(false);
  const inlineSaving = signal<boolean>(false);

  // W22: Hidden/frozen columns & inline bottom `+ New Row`
  const hiddenColumnKeys = signal<string[]>([]);
  const frozenColumnKeys = signal<string[]>([]);
  const inlineCreatingRow = signal<boolean>(false);
  const deleteFieldTarget = signal<TableField | null>(null);
  const deletingField = signal<boolean>(false);

  // W23: Row-as-Page 3-mode viewer & reorderable property order
  const drawerRecord = signal<TableRecord | null>(null);
  const drawerDraftCells = signal<TableRecord["cells"]>({});
  const drawerSaving = signal<boolean>(false);
  const drawerLiveSyncing = signal<boolean>(false);
  const drawerComposing = signal<boolean>(false);
  const rowPageMode = signal<RowPageOpenMode>("peek");
  const propertyOrder = signal<string[]>([]);

  // Dialog signals
  const createTableOpen = signal<boolean>(false);
  const createTableName = signal<string>("");
  const createTablePreset = signal<TableStarterPreset["key"]>("tasks");
  const createTableError = signal<string | null>(null);
  const creatingTable = signal<boolean>(false);

  const renameTableOpen = signal<boolean>(false);
  const renameTableName = signal<string>("");
  const renameTableError = signal<string | null>(null);
  const renamingTable = signal<boolean>(false);
  const deleteTableTarget = signal<TableSchema | null>(null);
  const deletingTable = signal<boolean>(false);

  const fieldDialogOpen = signal<boolean>(false);
  const editingFieldId = signal<string | null>(null);
  const newFieldName = signal<string>("");
  const newFieldType = signal<ExtendedFieldKind>("text");
  const newFieldOptionItems = signal<SelectOptionItem[]>([]);
  const newFieldRelationTarget = signal<string>("");
  const newFieldReminderEnabled = signal<boolean>(false);
  const newFieldAllowMultipleMembers = signal<boolean>(false);
  const newFieldRollupRelationKey = signal<string>("");
  const newFieldRollupTargetKey = signal<string>("");
  const newFieldRollupOp = signal<RollupAggregateOp>("count");
  const newFieldFormulaExpr = signal<string>("");
  const feishuFieldDraft = signal<FeishuFieldDraftState>(createDefaultFeishuFieldDraft());
  const insertFieldPosition = signal<number | null>(null);
  const fieldError = signal<string | null>(null);
  const savingField = signal<boolean>(false);

  const createRecOpen = signal<boolean>(false);
  const createRecTitle = signal<string>("");
  const createRecStatus = signal<string>("");
  const createRecError = signal<string | null>(null);
  const creatingRec = signal<boolean>(false);

  const importDialogOpen = signal<boolean>(false);
  const importingRecords = signal<boolean>(false);

  const rowEditorSession = createRowBodySession("");
  const dataTableRef: { current: DataTableRef | null } = { current: null };

  return {
    tables,
    activeTableId,
    records,
    recordsTotal,
    loading,
    loadingMore,
    viewMode,
    filterBarOpen,
    searchRaw,
    searchCommitted,
    filterFieldKey,
    filterValueRaw,
    filterValueCommitted,
    tableSort,
    tableSelection,
    columnWidths,
    kanbanGroupByField,
    calendarDateField,
    ganttEndDateField,
    hierarchyEnabled,
    viewLocked,
    viewOwnerUserId,
    activeFormConfig,
    activeDashboardConfig,
    savedViews,
    activeSavedViewId,
    saveViewDialogOpen,
    saveViewName,
    saveViewError,
    advancedFilterGroup,
    advancedSorts,
    groupByConfig,
    fieldMetaByKey,
    relatedRecordsByTable,
    spaceMembers,
    localIcon,
    localCoverUrl,
    localCoverPosition,
    localIsPinned,
    inlineBarOpen,
    selectedRowIndex,
    focusedCell,
    selectionRange,
    editingCell,
    editSeedText,
    gridImeComposing,
    inlineFieldKey,
    inlineEditValue,
    inlineBoolValue,
    inlineSaving,
    hiddenColumnKeys,
    frozenColumnKeys,
    inlineCreatingRow,
    deleteFieldTarget,
    deletingField,
    drawerRecord,
    drawerDraftCells,
    drawerSaving,
    drawerLiveSyncing,
    drawerComposing,
    rowPageMode,
    propertyOrder,
    createTableOpen,
    createTableName,
    createTablePreset,
    createTableError,
    creatingTable,
    renameTableOpen,
    renameTableName,
    renameTableError,
    renamingTable,
    deleteTableTarget,
    deletingTable,
    fieldDialogOpen,
    editingFieldId,
    newFieldName,
    newFieldType,
    newFieldOptionItems,
    newFieldRelationTarget,
    newFieldReminderEnabled,
    newFieldAllowMultipleMembers,
    newFieldRollupRelationKey,
    newFieldRollupTargetKey,
    newFieldRollupOp,
    newFieldFormulaExpr,
    feishuFieldDraft,
    insertFieldPosition,
    fieldError,
    savingField,
    createRecOpen,
    createRecTitle,
    createRecStatus,
    createRecError,
    creatingRec,
    importDialogOpen,
    importingRecords,
    rowEditorSession,
    dataTableRef,
  };
}

export type TableCanvasState = ReturnType<typeof createTableCanvasState>;
