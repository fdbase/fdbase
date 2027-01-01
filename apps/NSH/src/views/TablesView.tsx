/**
 * TablesView — Real `core.tables` 4-view Data Workbench (Grid / Kanban / Gallery / Calendar).
 *
 * Motion & E2E Craft:
 * - Native sliding `Tabs` indicator (`indicatorClass`) for smooth top-aligned view transitions
 * - Real Table create/rename/delete, Field add/rename/delete/resize persistence (exact 8 server types)
 * - Real inline quick-edit strip for selected grid row + Kanban one-click status movement
 * - Full-width virtualized `DataTable` (`grow` columns, `40px` rows) + Row-as-Page `ToneSheet` (`RichEditor`)
 */
import { cleanup, Clipboard, computed, effect, type JSX, type KeyEvent, Scroll, signal, Storage, Text, View } from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  DataTable,
  type DataTableColumn,
  type DataTableRef,
  type DataTableSelection,
  type DataTableSort,
  type DataTableSortDirection,
  type RichEditorSession,
  RichLink,
  type SelectItem,
  StarterKit,
  TaskList,
} from "nsh/base";
import { apiClient } from "../lib/api";
import {
  activeRouteParams,
  activeSpaceId,
  currentUser,
  dataRefreshTick,
  navigate,
  newItemRequest,
  openDeepLink,
  pushToast,
  toastUndo,
  typographyPrefs,
} from "../lib/store";
import type {
  TableField,
  TableFieldType,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneEmpty,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { resolvedBcp47, t } from "../lib/i18n";
import { chromeCopy } from "./workspace/chrome/chromeI18n";
import { galleryCardBackdropForId } from "./workspace/chrome/coverPresets";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import { StyledSelect } from "./workspace/StyledSelect";
import {
  HiddenColumnsPopover,
  TableColumnHeaderCell,
} from "./tables/TableColumnHeaderMenu";
import { TableDashboardView } from "./tables/TableDashboardView";
import {
  buildFieldOptionsJson,
  evaluateFormulaExpression,
  evaluateRollupValue,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  extendedFieldTypeSelectItems,
  extractExtendedFieldMetaFromOptions,
  isReadOnlyFieldKind,
  resolveExtendedFieldKind,
  type RollupAggregateOp,
  type SpaceMemberOption,
  toServerCompatibleFieldType,
} from "./tables/TableFieldWidgets";
import {
  type ExtendedTableSavedView,
  groupRecordsByConfig,
  normalizeExtendedSavedView,
  TableFilterSortBar,
  toggleGroupCollapsed,
} from "./tables/TableFilterSortBar";
import {
  computeTsvPastePatches,
  type GridCellRange,
  parseTsvClipboard,
  serializeCellsToTsv,
  TableGridCellEditor,
} from "./tables/TableGridCellEditor";
import { TableInlineNewRowFooter } from "./tables/TableInlineCell";
import {
  applyFrozenColumnOrder,
  buildInlineNewRowCells,
  canHideColumn,
  clampCellCoord,
  frozenColumnsStorageKey,
  getVisibleFields,
  type GridCellCoord,
  hiddenColumnsStorageKey,
  isPrintableDirectTypeKey,
  moveGridCellFocus,
  normalizeRowPageMode,
  parseInlineCellInput,
  propertyOrderStorageKey,
  rawCellToEditableText,
  restoreAllHiddenColumns,
  type RowPageOpenMode,
  rowPageModeStorageKey,
  sanitizeHiddenColumnKeys,
  shouldIgnoreKeyForIme,
  tablesGridCopy,
  toggleColumnVisibility,
  toggleFrozenColumn,
} from "./tables/tableGridHelpers";
import { RowAsPageModal } from "./tables/RowAsPageModal";
import {
  applyAdvancedTableQuery,
  buildRecordMarkdownProjection,
  type ColumnAggregationSummary,
  computeTableAggregations,
  formatCellValue,
  getRecordTitle,
  getTableStarterPresets,
  groupRecordsByCalendar,
  groupRecordsByKanban,
  parseRelationLinks,
  parseTargetUri,
  type RelationLinkItem,
  slugifyFieldKey,
  stripMarkdownSummary,
  type TableFilterGroup,
  type TableGroupByConfig,
  type TableSortRule,
  type TableStarterPreset,
} from "./workspace/workspaceData";

type TablesWorkbenchViewMode = TableViewMode | "dashboard";

function dashboardViewLabel(): string {
  const translated = (t as (key: string) => string)("tables.view.dashboard");
  if (translated && translated !== "tables.view.dashboard") return translated;
  return resolvedBcp47().toLowerCase().startsWith("zh") ? "仪表盘" : "Dashboard";
}

const viewSegments = (): readonly ToneSegmentedItem<TablesWorkbenchViewMode>[] => [
  { value: "grid", label: t("tables.view.grid"), testID: "tables-view-tab-grid" },
  { value: "kanban", label: t("tables.view.kanban"), testID: "tables-view-tab-kanban" },
  { value: "gallery", label: t("tables.view.gallery"), testID: "tables-view-tab-gallery" },
  { value: "calendar", label: t("tables.view.calendar"), testID: "tables-view-tab-calendar" },
  { value: "dashboard", label: dashboardViewLabel(), testID: "tables-view-tab-dashboard" },
];

const fieldTypeItems = (): SelectItem[] => extendedFieldTypeSelectItems();

function fieldMetaStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.fieldMeta.${spaceId}.${tableId}`;
}

function formatAggNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString(resolvedBcp47());
}

function savedViewsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.savedViews.${spaceId}.${tableId}`;
}

function createRowBodySession(initialMarkdown: string): RichEditorSession {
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

export interface TableCanvasProps {
  hideSidebar?: boolean;
  tableId?: string | null;
  onSelectTableId?: (tableId: string) => void;
  /** Optional external node chrome metadata (passed by unified WorkspaceView). */
  nodeMeta?: PageChromeMeta | null;
  /** Optional external breadcrumbs (passed by unified WorkspaceView). */
  externalBreadcrumbs?: ChromeBreadcrumb[] | null;
  onExternalBreadcrumbPress?: (id: string) => void;
  /** Fires whenever icon, cover, cover position, or pin state changes. */
  onUpdateNodeMeta?: (patch: { icon?: string | null; cover_url?: string | null; cover_position?: number; is_pinned?: boolean }) => void;
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onDuplicateTable?: () => void;
  onDeleteTable?: () => void;
}

function tableChromeStorageKey(tableId: string): string {
  return `fdbase.table.chrome.${tableId}`;
}

export function TableCanvas(props: TableCanvasProps): JSX.Element {
  const tables = signal<TableSchema[]>([]);
  const activeTableId = signal<string | null>(null);
  const records = signal<TableRecord[]>([]);
  const loading = signal<boolean>(true);
  const viewMode = signal<TablesWorkbenchViewMode>("grid");

  // Collapsible filter bar + per-field controlled signals (#7538)
  const filterBarOpen = signal<boolean>(false);
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const filterFieldKey = signal<string>("__all__");
  const filterValueRaw = signal<string>("");
  const filterValueCommitted = signal<string>("");
  const tableSort = signal<DataTableSort | null>(null);
  const tableSelection = signal<DataTableSelection | null>(null);
  const columnWidths = signal<Record<string, number>>({});

  // Saved Views (named views persisted per space + table with W21 advanced filter/sort/group)
  const savedViews = signal<ExtendedTableSavedView[]>([]);
  const activeSavedViewId = signal<string | null>(null);
  const saveViewDialogOpen = signal<boolean>(false);
  const saveViewName = signal<string>("");
  const saveViewError = signal<string | null>(null);
  const advancedFilterGroup = signal<TableFilterGroup | null>(null);
  const advancedSorts = signal<TableSortRule[]>([]);
  const groupByConfig = signal<TableGroupByConfig | null>(null);

  // W20: Extended semantic field metadata, sibling table record cache & space members
  const fieldMetaByKey = signal<Record<string, ExtendedFieldMeta>>({});
  const relatedRecordsByTable = signal<Record<string, TableRecord[]>>({});
  const spaceMembers = signal<SpaceMemberOption[]>([]);

  // Local fallback chrome state (when standalone without external `nodeMeta`)
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

  // Direct Cell Inline Editing bar & W19 Excel-grade cell focus/edit/range signals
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

  // W22: Hidden/frozen columns & inline bottom `+ New Row` & delete-column confirmation
  const hiddenColumnKeys = signal<string[]>([]);
  const frozenColumnKeys = signal<string[]>([]);
  const inlineCreatingRow = signal<boolean>(false);
  const deleteFieldTarget = signal<TableField | null>(null);
  const deletingField = signal<boolean>(false);

  // W23: Row-as-Page 3-mode viewer & reorderable property order signals
  const drawerRecord = signal<TableRecord | null>(null);
  const drawerDraftCells = signal<TableRecord["cells"]>({});
  const drawerSaving = signal<boolean>(false);
  const drawerLiveSyncing = signal<boolean>(false);
  const drawerComposing = signal<boolean>(false);
  const rowPageMode = signal<RowPageOpenMode>("peek");
  const propertyOrder = signal<string[]>([]);

  // Create Table dialog signals
  const createTableOpen = signal<boolean>(false);
  const createTableName = signal<string>("");
  const createTablePreset = signal<TableStarterPreset["key"]>("tasks");
  const createTableError = signal<string | null>(null);
  const creatingTable = signal<boolean>(false);

  // Rename / Delete Table dialog signals
  const renameTableOpen = signal<boolean>(false);
  const renameTableName = signal<string>("");
  const renameTableError = signal<string | null>(null);
  const renamingTable = signal<boolean>(false);
  const deleteTableTarget = signal<TableSchema | null>(null);
  const deletingTable = signal<boolean>(false);

  // Add / Rename / Delete Field dialog signals (W20 strong-typed config)
  const fieldDialogOpen = signal<boolean>(false);
  const editingFieldId = signal<string | null>(null);
  const newFieldName = signal<string>("");
  const newFieldType = signal<ExtendedFieldKind>("text");
  const newFieldOptions = signal<string>("");
  const newFieldRelationTarget = signal<string>("");
  const newFieldReminderEnabled = signal<boolean>(false);
  const newFieldAllowMultipleMembers = signal<boolean>(false);
  const newFieldRollupRelationKey = signal<string>("");
  const newFieldRollupTargetKey = signal<string>("");
  const newFieldRollupOp = signal<RollupAggregateOp>("count");
  const newFieldFormulaExpr = signal<string>("");
  const insertFieldPosition = signal<number | null>(null);
  const fieldError = signal<string | null>(null);
  const savingField = signal<boolean>(false);

  // Create Record dialog signals
  const createRecOpen = signal<boolean>(false);
  const createRecTitle = signal<string>("");
  const createRecStatus = signal<string>("");
  const createRecError = signal<string | null>(null);
  const creatingRec = signal<boolean>(false);

  const rowEditorSession = createRowBodySession("");
  let dataTableRef: DataTableRef | null = null;
  let liveSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  cleanup(() => {
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
    rowEditorSession.dispose();
  });

  const activeTable = computed<TableSchema | null>(() => {
    const id = activeTableId();
    if (!id) return null;
    return tables().find((t) => t.id === id) ?? null;
  });

  const effectiveIcon = computed<string | null>(() => {
    if (props.nodeMeta && props.nodeMeta.icon !== undefined) return props.nodeMeta.icon ?? null;
    return localIcon();
  });

  const effectiveCoverUrl = computed<string | null>(() => {
    if (props.nodeMeta && props.nodeMeta.coverUrl !== undefined) {
      return props.nodeMeta.coverUrl ?? null;
    }
    return localCoverUrl();
  });

  const effectiveCoverPosition = computed<number>(() => {
    if (props.nodeMeta && typeof props.nodeMeta.coverPosition === "number") {
      return props.nodeMeta.coverPosition;
    }
    return localCoverPosition();
  });

  const effectiveIsPinned = computed<boolean>(() => {
    if (props.nodeMeta && typeof props.nodeMeta.isPinned === "boolean") {
      return props.nodeMeta.isPinned;
    }
    return localIsPinned();
  });

  const tableBreadcrumbs = computed<ChromeBreadcrumb[]>(() => {
    if (props.externalBreadcrumbs && props.externalBreadcrumbs.length > 0) {
      return props.externalBreadcrumbs;
    }
    const tbl = activeTable();
    if (!tbl) return [];
    return [
      { id: "tables-root", title: t("tables.title") },
      { id: tbl.id, title: tbl.name, icon: effectiveIcon() ?? "icon:table-2" },
    ];
  });

  const loadLocalTableChrome = async (tableId: string) => {
    try {
      const raw = await Storage.getItem(tableChromeStorageKey(tableId));
      if (activeTableId() !== tableId) return;
      if (!raw) {
        localIcon.set(null);
        localCoverUrl.set(null);
        localCoverPosition.set(0.5);
        localIsPinned.set(false);
        return;
      }
      const parsed = JSON.parse(raw) as {
        icon?: string | null;
        coverUrl?: string | null;
        coverPosition?: number;
        isPinned?: boolean;
      };
      localIcon.set(parsed.icon ?? null);
      localCoverUrl.set(parsed.coverUrl ?? null);
      localCoverPosition.set(typeof parsed.coverPosition === "number" ? parsed.coverPosition : 0.5);
      localIsPinned.set(Boolean(parsed.isPinned));
    } catch {
      // ignore storage errors
    }
  };

  const updateTableChromeMeta = (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => {
    const nextIcon = patch.icon !== undefined ? patch.icon : effectiveIcon();
    const nextCoverUrl = patch.cover_url !== undefined ? patch.cover_url : effectiveCoverUrl();
    const nextCoverPos =
      patch.cover_position !== undefined ? patch.cover_position : effectiveCoverPosition();
    const nextPinned = patch.is_pinned !== undefined ? patch.is_pinned : effectiveIsPinned();

    localIcon.set(nextIcon);
    localCoverUrl.set(nextCoverUrl);
    localCoverPosition.set(nextCoverPos);
    localIsPinned.set(nextPinned);

    const tid = activeTableId();
    if (tid) {
      void Storage.setItem(
        tableChromeStorageKey(tid),
        JSON.stringify({
          icon: nextIcon,
          coverUrl: nextCoverUrl,
          coverPosition: nextCoverPos,
          isPinned: nextPinned,
        }),
      ).catch(() => undefined);
    }
    props.onUpdateNodeMeta?.(patch);
  };

  const loadSavedViewsForTable = async (
    spaceId: string,
    tableId: string,
    serverViews?: TableSavedView[],
  ) => {
    activeSavedViewId.set(null);
    let localViews: ExtendedTableSavedView[] = [];
    try {
      const raw = await Storage.getItem(savedViewsStorageKey(spaceId, tableId));
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          localViews = parsed
            .map((item, idx) => normalizeExtendedSavedView(item, idx))
            .filter((v): v is ExtendedTableSavedView => Boolean(v));
        }
      }
    } catch {
      localViews = [];
    }

    if (Array.isArray(serverViews) && serverViews.length > 0) {
      const localById = new Map(localViews.map((v) => [v.id, v]));
      const merged: ExtendedTableSavedView[] = serverViews.map((sv, idx) => {
        const norm = normalizeExtendedSavedView(sv, idx);
        const local = localById.get(sv.id);
        return {
          ...(norm ?? sv),
          filter_group: norm?.filter_group ?? local?.filter_group ?? null,
          sorts: norm?.sorts && norm.sorts.length > 0 ? norm.sorts : (local?.sorts ?? []),
          group_by: norm?.group_by ?? local?.group_by ?? null,
          frozen_columns: norm?.frozen_columns ?? local?.frozen_columns,
          hidden_columns: norm?.hidden_columns ?? local?.hidden_columns,
        };
      });
      savedViews.set(merged);
      void Storage.setItem(savedViewsStorageKey(spaceId, tableId), JSON.stringify(merged)).catch(
        () => undefined,
      );
      return;
    }
    savedViews.set(localViews);
  };

  const persistSavedViews = (
    spaceId: string,
    tableId: string,
    next: ExtendedTableSavedView[],
  ) => {
    savedViews.set(next);
    tables.update((list) =>
      list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: next } : tbl)),
    );
    void Storage.setItem(savedViewsStorageKey(spaceId, tableId), JSON.stringify(next)).catch(
      () => undefined,
    );
    void apiClient.saveTableViews(tableId, next).catch(() => undefined);
  };

  const loadTableExtendedMeta = async (spaceId: string, tableId: string) => {
    const merged: Record<string, ExtendedFieldMeta> = {};
    try {
      const raw = await Storage.getItem(fieldMetaStorageKey(spaceId, tableId));
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, ExtendedFieldMeta>;
        if (parsed && typeof parsed === "object") Object.assign(merged, parsed);
      }
    } catch {
      // ignore local storage error
    }
    try {
      const rawDetail = await apiClient.get<{
        table?: { views_json?: unknown };
        fields?: Array<{ key: string; options_json?: Record<string, unknown> }>;
      }>(`/api/v1/tables/${encodeURIComponent(tableId)}`);
      if (activeTableId() !== tableId) return;
      for (const f of rawDetail?.fields ?? []) {
        const extracted = extractExtendedFieldMetaFromOptions(f.options_json);
        if (extracted) {
          merged[f.key] = { ...(merged[f.key] ?? {}), ...extracted };
          if (extracted.relationTarget) {
            ensureRelatedRecords(extracted.relationTarget);
          }
        }
      }
      if (Array.isArray(rawDetail?.table?.views_json) && rawDetail.table.views_json.length > 0) {
        const serverAdvanced = rawDetail.table.views_json
          .map((item, idx) => normalizeExtendedSavedView(item, idx))
          .filter((v): v is ExtendedTableSavedView => Boolean(v));
        if (serverAdvanced.length > 0) {
          savedViews.set(serverAdvanced);
        }
      }
    } catch {
      // graceful offline / stub fallback
    }
    if (activeTableId() === tableId) {
      fieldMetaByKey.set(merged);
    }
  };

  const persistFieldMeta = (
    spaceId: string,
    tableId: string,
    nextMap: Record<string, ExtendedFieldMeta>,
  ) => {
    fieldMetaByKey.set(nextMap);
    void Storage.setItem(fieldMetaStorageKey(spaceId, tableId), JSON.stringify(nextMap)).catch(
      () => undefined,
    );
  };

  const loadSpaceMembersForSpace = async (spaceId: string) => {
    try {
      const raw = await apiClient.get<
        Array<{ user_id?: string; id?: string; display_name?: string; name?: string; email?: string; role?: string }>
      >(`/api/v1/spaces/${encodeURIComponent(spaceId)}/members`);
      if (Array.isArray(raw) && raw.length > 0) {
        spaceMembers.set(
          raw.map((m, idx) => ({
            id: String(m.user_id ?? m.id ?? `m-${idx}`),
            name: String(m.display_name ?? m.name ?? m.email ?? `Member ${idx + 1}`),
            email: m.email,
            role: m.role,
          })),
        );
        return;
      }
    } catch {
      // fallback to current signed-in user
    }
    const me = currentUser();
    spaceMembers.set([
      {
        id: me.id || "local-user",
        name: me.name || me.email || "Me",
        email: me.email,
        role: me.role,
      },
    ]);
  };

  const ensureRelatedRecords = (targetTableId: string) => {
    if (!targetTableId) return;
    if (targetTableId === activeTableId()) {
      relatedRecordsByTable.update((prev) => ({ ...prev, [targetTableId]: records() }));
      return;
    }
    if (relatedRecordsByTable()[targetTableId]) return;
    void apiClient
      .listTableRecords(targetTableId)
      .then((res) => {
        relatedRecordsByTable.update((prev) => ({
          ...prev,
          [targetTableId]: res.records ?? [],
        }));
      })
      .catch(() => undefined);
  };

  const loadFrozenColumnsForTable = async (spaceId: string, tableId: string) => {
    try {
      const raw = await Storage.getItem(frozenColumnsStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      if (!raw) {
        frozenColumnKeys.set([]);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      frozenColumnKeys.set(
        Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
      );
    } catch {
      frozenColumnKeys.set([]);
    }
  };

  const persistFrozenColumns = (next: string[]) => {
    frozenColumnKeys.set(next);
    const tbl = activeTable();
    if (tbl) {
      void Storage.setItem(
        frozenColumnsStorageKey(activeSpaceId(), tbl.id),
        JSON.stringify(next),
      ).catch(() => undefined);
    }
  };

  const loadPropertyOrderForTable = async (spaceId: string, tableId: string) => {
    try {
      const raw = await Storage.getItem(propertyOrderStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      propertyOrder.set(
        Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
      );
    } catch {
      propertyOrder.set([]);
    }
  };

  const persistPropertyOrder = (next: string[]) => {
    propertyOrder.set(next);
    const tbl = activeTable();
    if (tbl) {
      void Storage.setItem(
        propertyOrderStorageKey(activeSpaceId(), tbl.id),
        JSON.stringify(next),
      ).catch(() => undefined);
    }
  };

  const loadHiddenColumnsForTable = async (spaceId: string, tableId: string, fields: TableField[]) => {
    try {
      const raw = await Storage.getItem(hiddenColumnsStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      if (!raw) {
        hiddenColumnKeys.set([]);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        hiddenColumnKeys.set(
          sanitizeHiddenColumnKeys(
            fields,
            parsed.filter((k): k is string => typeof k === "string"),
          ),
        );
      } else {
        hiddenColumnKeys.set([]);
      }
    } catch {
      hiddenColumnKeys.set([]);
    }
  };

  const persistHiddenColumns = (next: string[]) => {
    const tbl = activeTable();
    const sanitized = tbl ? sanitizeHiddenColumnKeys(tbl.fields, next) : [];
    hiddenColumnKeys.set(sanitized);
    if (tbl) {
      void Storage.setItem(
        hiddenColumnsStorageKey(activeSpaceId(), tbl.id),
        JSON.stringify(sanitized),
      ).catch(() => undefined);
    }
  };

  const loadRowPageMode = async (spaceId: string) => {
    try {
      const raw = await Storage.getItem(rowPageModeStorageKey(spaceId));
      rowPageMode.set(normalizeRowPageMode(raw));
    } catch {
      rowPageMode.set("peek");
    }
  };

  const handleRowPageModeChange = (nextMode: RowPageOpenMode) => {
    rowPageMode.set(nextMode);
    void Storage.setItem(rowPageModeStorageKey(activeSpaceId()), nextMode).catch(() => undefined);
  };

  const loadRecordsForTable = async (tableId: string, serverViews?: TableSavedView[]) => {
    loading.set(true);
    tableSelection.set(null);
    selectedRowIndex.set(null);
    focusedCell.set(null);
    selectionRange.set(null);
    editingCell.set(null);
    editSeedText.set(null);
    const tbl = tables().find((item) => item.id === tableId);
    const resolvedServerViews = serverViews ?? tbl?.views;
    void loadSavedViewsForTable(activeSpaceId(), tableId, resolvedServerViews);
    void loadTableExtendedMeta(activeSpaceId(), tableId);
    void loadHiddenColumnsForTable(activeSpaceId(), tableId, tbl?.fields ?? []);
    void loadFrozenColumnsForTable(activeSpaceId(), tableId);
    void loadPropertyOrderForTable(activeSpaceId(), tableId);
    void loadLocalTableChrome(tableId);
    for (const f of tbl?.fields ?? []) {
      if (f.type === "relation" && f.relation_target) {
        ensureRelatedRecords(f.relation_target);
      }
    }
    try {
      const res = await apiClient.listTableRecords(tableId);
      records.set(res.records ?? []);
    } catch {
      records.set([]);
    } finally {
      loading.set(false);
    }
  };

  const loadTablesForSpace = async (spaceId: string) => {
    loading.set(true);
    let list: TableSchema[] = [];
    try {
      const res = await apiClient.listTables(spaceId);
      list = res.tables ?? [];
    } catch {
      list = [];
    }
    tables.set(list);
    const propTableId = props.tableId ?? null;
    const routeTableId = activeRouteParams().tableId;
    const currentId = activeTableId();
    const chosen =
      (propTableId ? list.find((t) => t.id === propTableId) : null) ??
      (routeTableId ? list.find((t) => t.id === routeTableId) : null) ??
      (currentId ? list.find((t) => t.id === currentId) : null) ??
      list[0] ??
      null;
    if (chosen) {
      activeTableId.set(chosen.id);
      viewMode.set(chosen.default_view ?? "grid");
      inlineFieldKey.set(chosen.fields[0]?.key ?? "");
      await loadRecordsForTable(chosen.id, chosen.views);
    } else {
      activeTableId.set(null);
      records.set([]);
      savedViews.set([]);
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => {
      void loadRowPageMode(spaceId);
      void loadSpaceMembersForSpace(spaceId);
      void loadTablesForSpace(spaceId);
    });
  });

  // React to controlled `props.tableId` changes when embedded in WorkspaceView
  effect(() => {
    const targetId = props.tableId ?? null;
    if (!targetId) return;
    if (activeTableId() === targetId) return;
    const matched = tables().find((tb) => tb.id === targetId);
    if (matched) {
      void Promise.resolve().then(() => selectTable(matched, false));
    }
  });

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "tables" || (req.route === "workspace" && props.hideSidebar)) {
        void Promise.resolve().then(() => {
          if (activeTable()) {
            createRecTitle.set("");
            createRecStatus.set("");
            createRecError.set(null);
            createRecOpen.set(true);
          } else {
            createTableName.set("");
            createTableError.set(null);
            createTableOpen.set(true);
          }
        });
      }
    }
  });

  const selectTable = (tbl: TableSchema, notifyParent = true) => {
    activeTableId.set(tbl.id);
    viewMode.set(tbl.default_view ?? "grid");
    tableSort.set(null);
    selectedRowIndex.set(null);
    inlineFieldKey.set(tbl.fields[0]?.key ?? "");
    filterFieldKey.set("__all__");
    filterValueRaw.set("");
    filterValueCommitted.set("");
    searchRaw.set("");
    searchCommitted.set("");
    advancedFilterGroup.set(null);
    advancedSorts.set([]);
    groupByConfig.set(null);
    activeSavedViewId.set(null);
    if (notifyParent) props.onSelectTableId?.(tbl.id);
    void loadRecordsForTable(tbl.id);
  };

  const effectiveFilterGroup = computed<TableFilterGroup | null>(() => {
    const base = advancedFilterGroup();
    const legacyField = filterFieldKey() === "__all__" ? "" : filterFieldKey();
    const legacyVal = filterValueCommitted().trim();
    if (!legacyField || !legacyVal) return base;
    const legacyCond = { field: legacyField, op: "contains" as const, value: legacyVal };
    if (!base || base.conditions.length === 0) {
      return { op: "and", conditions: [legacyCond] };
    }
    return { op: "and", conditions: [legacyCond, base] };
  });

  const effectiveSorts = computed<TableSortRule[]>(() => {
    const adv = advancedSorts();
    if (adv.length > 0) return adv;
    const sort = tableSort();
    if (sort?.key && sort.direction) {
      return [{ field: sort.key, dir: sort.direction === "descending" ? "desc" : "asc" }];
    }
    return [];
  });

  const visibleRecords = computed<TableRecord[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return applyAdvancedTableQuery(records(), tbl.fields, {
      query: searchCommitted(),
      filterGroup: effectiveFilterGroup(),
      sorts: effectiveSorts(),
    });
  });

  const groupedGridSections = computed(() => {
    const tbl = activeTable();
    const gb = groupByConfig();
    if (!tbl || !gb?.field) return [];
    return groupRecordsByConfig(visibleRecords(), tbl.fields, gb);
  });

  const selectedGridRecord = computed<TableRecord | null>(() => {
    const idx = selectedRowIndex();
    if (idx === null) return null;
    return visibleRecords()[idx] ?? null;
  });

  const visibleFields = computed<TableField[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const shown = getVisibleFields(tbl.fields, hiddenColumnKeys());
    return applyFrozenColumnOrder(shown, frozenColumnKeys());
  });

  const dataTableColumns = computed<DataTableColumn[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const widths = columnWidths();
    const fields = visibleFields();
    return fields.map((field, index) => ({
      key: field.key,
      title: field.name,
      width: widths[`${tbl.id}:${field.key}`] ?? Math.max(field.width ?? 150, 120),
      minWidth: 100,
      maxWidth: 520,
      grow: index === 0 ? 2 : 1,
      fitPadding: 24,
      sortable: false,
      resizable: true,
      align: field.type === "number" ? "end" : "start",
      headerClass: "px-2 text-xs font-medium text-ink-secondary",
      cellClass:
        field.type === "number"
          ? "px-0 text-sm text-foreground tabular-nums"
          : "px-0 text-sm text-foreground",
    }));
  });

  const dataTableRows = computed<Record<string, string>[]>(() => {
    const tbl = activeTable();
    const fields = visibleFields();
    if (!tbl || fields.length === 0) return [];
    const metaMap = fieldMetaByKey();
    const relMap = relatedRecordsByTable();
    return visibleRecords().map((rec) => {
      const row: Record<string, string> = {};
      for (const field of fields) {
        const meta = metaMap[field.key];
        const kind = resolveExtendedFieldKind(field, meta);
        if (kind === "rollup") {
          row[field.key] = evaluateRollupValue(rec, meta, relMap, tbl.fields).display;
        } else if (kind === "formula") {
          row[field.key] = evaluateFormulaExpression(
            meta?.formula?.expression ?? "",
            rec,
            tbl.fields,
          ).display;
        } else {
          row[field.key] = formatCellValue(field, rec.cells[field.key]);
        }
      }
      return row;
    });
  });

  const kanbanGroups = computed(() => {
    const tbl = activeTable();
    if (!tbl) return { groupField: null, columns: [] };
    return groupRecordsByKanban(tbl.fields, visibleRecords());
  });

  const calendarGroups = computed(() => {
    const tbl = activeTable();
    if (!tbl) return { dateField: null, groups: [] };
    return groupRecordsByCalendar(tbl.fields, visibleRecords());
  });

  const openRowDrawer = (record: TableRecord) => {
    editingCell.set(null);
    editSeedText.set(null);
    drawerRecord.set(record);
    drawerDraftCells.set({ ...record.cells });
    rowEditorSession.setContent(record.body_markdown ?? "", "markdown");
  };

  const closeRowDrawer = () => {
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    drawerRecord.set(null);
  };

  const handleDrawerLiveCellChange = (
    fieldKey: string,
    val: string | number | boolean | string[] | null,
  ) => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec) return;

    const nextCells = { ...drawerDraftCells(), [fieldKey]: val };
    drawerDraftCells.set(nextCells);
    // Live optimistic sync into grid records
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    drawerRecord.set({ ...rec, cells: nextCells });

    if (liveSyncTimer) clearTimeout(liveSyncTimer);
    drawerLiveSyncing.set(true);
    const targetTableId = tbl.id;
    const targetRecId = rec.id;
    liveSyncTimer = setTimeout(() => {
      liveSyncTimer = null;
      void apiClient
        .updateTableRecord(targetTableId, targetRecId, { cells: nextCells })
        .then((updated) => {
          records.update((list) => list.map((r) => (r.id === updated.id ? updated : r)));
          if (drawerRecord()?.id === updated.id) {
            drawerRecord.set(updated);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          drawerLiveSyncing.set(false);
        });
    }, 320);
  };

  const focusGridCell = (row: number, col: number, extendRange = false) => {
    const rows = visibleRecords();
    const fields = visibleFields();
    const clamped = clampCellCoord({ row, col }, rows.length, fields.length);
    if (!clamped) return;
    if (extendRange) {
      const anchor = selectionRange()?.start ?? focusedCell() ?? clamped;
      selectionRange.set({ start: anchor, end: clamped });
    } else {
      selectionRange.set({ start: clamped, end: clamped });
    }
    focusedCell.set(clamped);
    tableSelection.set({ row: clamped.row, column: clamped.col });
    const field = fields[clamped.col];
    selectGridRowForEdit(clamped.row, field?.key);
  };

  const startInlineCellEdit = (row: number, col: number, seedText: string | null = null) => {
    const rows = visibleRecords();
    const fields = visibleFields();
    const clamped = clampCellCoord({ row, col }, rows.length, fields.length);
    if (!clamped) return;
    const rec = rows[clamped.row];
    const field = fields[clamped.col];
    if (!rec || !field) return;
    focusGridCell(clamped.row, clamped.col);
    const kind = resolveExtendedFieldKind(field, fieldMetaByKey()[field.key]);
    if (isReadOnlyFieldKind(kind)) return;
    if (kind === "boolean") {
      void handleGridSaveCell(rec, field, !Boolean(rec.cells[field.key]));
      return;
    }
    editSeedText.set(seedText);
    editingCell.set(clamped);
  };

  const handleCopyTsvSelection = async () => {
    const cur = focusedCell();
    if (!cur) return;
    const range = selectionRange() ?? { start: cur, end: cur };
    const tsv = serializeCellsToTsv(visibleRecords(), visibleFields(), range);
    if (!tsv) return;
    try {
      await Clipboard.writeText(tsv);
      pushToast({
        title: resolvedBcp47().toLowerCase().startsWith("zh") ? "已复制单元格区域" : "Copied cells",
        severity: "neutral",
        timeout: 1600,
      });
    } catch {
      // ignore clipboard errors
    }
  };

  const handlePasteTsvSelection = async () => {
    const tbl = activeTable();
    const cur = focusedCell();
    if (!tbl || !cur) return;
    try {
      const text = await Clipboard.readText();
      if (!text) return;
      const matrix = parseTsvClipboard(text);
      const patches = computeTsvPastePatches(
        visibleRecords(),
        visibleFields(),
        cur,
        matrix,
        fieldMetaByKey(),
      );
      if (patches.length === 0) return;

      const patchMap = new Map(patches.map((p) => [p.recordId, p.cells]));
      records.update((list) =>
        list.map((r) => {
          const nextCells = patchMap.get(r.id);
          return nextCells ? { ...r, cells: nextCells } : r;
        }),
      );
      await Promise.all(
        patches.map((patch) =>
          apiClient
            .updateTableRecord(tbl.id, patch.recordId, { cells: patch.cells })
            .then((updated) => {
              records.update((list) => list.map((r) => (r.id === updated.id ? updated : r)));
            })
            .catch(() => undefined),
        ),
      );
    } catch {
      // ignore clipboard errors
    }
  };

  const handleGridSaveCell = async (
    rec: TableRecord,
    field: TableField,
    nextVal: string | number | boolean | string[] | null,
  ) => {
    const tbl = activeTable();
    if (!tbl) return;
    const prevCells = { ...rec.cells };
    const nextCells = { ...rec.cells, [field.key]: nextVal };
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    if (selectedGridRecord()?.id === rec.id && activeInlineField()?.key === field.key) {
      inlineEditValue.set(rawCellToEditableText(nextVal));
      inlineBoolValue.set(Boolean(nextVal));
    }
    try {
      const updated = await apiClient.updateTableRecord(tbl.id, rec.id, {
        cells: nextCells,
      });
      records.update((list) => list.map((r) => (r.id === rec.id ? updated : r)));
    } catch (err) {
      records.update((list) =>
        list.map((r) => (r.id === rec.id ? { ...r, cells: prevCells } : r)),
      );
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    }
  };

  const handleCommitInlineCell = (
    rec: TableRecord,
    field: TableField,
    nextVal: string | number | boolean | string[] | null,
    navAfter: "commitDown" | "next" | "prev" | "stay" = "stay",
  ) => {
    const cur = editingCell() ?? focusedCell();
    editingCell.set(null);
    editSeedText.set(null);
    const prevText = rawCellToEditableText(rec.cells[field.key]);
    const nextText = rawCellToEditableText(nextVal);
    if (prevText !== nextText) {
      void handleGridSaveCell(rec, field, nextVal);
    }
    if (navAfter !== "stay" && cur) {
      const nextCoord = moveGridCellFocus(
        cur,
        navAfter,
        visibleRecords().length,
        visibleFields().length,
      );
      if (nextCoord) {
        focusGridCell(nextCoord.row, nextCoord.col);
        dataTableRef?.select({ row: nextCoord.row, column: nextCoord.col });
      }
      dataTableRef?.focus();
    }
  };

  const handleCancelInlineCell = (row: number, col: number) => {
    editingCell.set(null);
    editSeedText.set(null);
    focusGridCell(row, col);
    dataTableRef?.focus();
  };

  const handleGridKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, gridImeComposing())) return;
    // Inline input owns its own keys while active
    if (editingCell()) return;
    const rowCount = visibleRecords().length;
    const colCount = visibleFields().length;
    if (rowCount === 0 || colCount === 0) return;

    const cur = focusedCell();
    if ((e.modifiers.platform || e.modifiers.control) && !e.modifiers.alt) {
      const k = e.key.toLowerCase();
      if (k === "c") {
        void handleCopyTsvSelection();
        return;
      }
      if (k === "v") {
        void handlePasteTsvSelection();
        return;
      }
    }

    if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const dir =
        e.key === "ArrowUp"
          ? "up"
          : e.key === "ArrowDown"
            ? "down"
            : e.key === "ArrowLeft"
              ? "left"
              : "right";
      const next = moveGridCellFocus(cur, dir, rowCount, colCount);
      if (next) {
        focusGridCell(next.row, next.col, Boolean(e.modifiers.shift));
        dataTableRef?.select({ row: next.row, column: next.col });
      }
      return;
    }

    if (e.key === "Tab") {
      const next = moveGridCellFocus(cur, e.modifiers.shift ? "prev" : "next", rowCount, colCount);
      if (next) {
        focusGridCell(next.row, next.col, false);
        dataTableRef?.select({ row: next.row, column: next.col });
      }
      return;
    }

    if (e.key === "Escape") {
      focusedCell.set(null);
      selectionRange.set(null);
      tableSelection.set(null);
      return;
    }

    if (e.key === "Enter" || e.key === "F2") {
      const target = cur ?? { row: 0, col: 0 };
      startInlineCellEdit(target.row, target.col, null);
      return;
    }

    if (cur && isPrintableDirectTypeKey(e)) {
      startInlineCellEdit(cur.row, cur.col, e.key);
    }
  };

  const handleCreateInlineRow = async (primaryValue: string): Promise<boolean> => {
    const tbl = activeTable();
    if (!tbl) return false;
    const { cells, primaryField } = buildInlineNewRowCells(tbl.fields, primaryValue);
    if (!primaryField || Object.keys(cells).length === 0) return false;
    inlineCreatingRow.set(true);
    try {
      const created = await apiClient.createTableRecord(tbl.id, { cells, body_markdown: "" });
      animateLayout(150);
      records.update((list) => [...list, created]);
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.createRecordFailed"),
        severity: "danger",
      });
      return false;
    } finally {
      inlineCreatingRow.set(false);
    }
  };

  const handleColumnSort = (key: string, direction: DataTableSortDirection | null) => {
    tableSort.set(direction ? { key, direction } : null);
    if (direction) {
      advancedSorts.set([{ field: key, dir: direction === "descending" ? "desc" : "asc" }]);
    } else {
      advancedSorts.update((list) => list.filter((s) => s.field !== key));
    }
  };

  const resetFieldDialogDraft = () => {
    editingFieldId.set(null);
    insertFieldPosition.set(null);
    newFieldName.set("");
    newFieldType.set("text");
    newFieldOptions.set("");
    newFieldRelationTarget.set("");
    newFieldReminderEnabled.set(false);
    newFieldAllowMultipleMembers.set(false);
    newFieldRollupRelationKey.set("");
    newFieldRollupTargetKey.set("");
    newFieldRollupOp.set("count");
    newFieldFormulaExpr.set("");
    fieldError.set(null);
  };

  const handleOpenEditField = (field: TableField) => {
    const meta = fieldMetaByKey()[field.key];
    const kind = resolveExtendedFieldKind(field, meta);
    editingFieldId.set(field.id ?? null);
    insertFieldPosition.set(null);
    newFieldName.set(field.name);
    newFieldType.set(kind);
    newFieldOptions.set((meta?.options ?? field.options ?? []).join(", "));
    newFieldRelationTarget.set(meta?.relationTarget ?? field.relation_target ?? "");
    newFieldReminderEnabled.set(Boolean(meta?.reminderEnabled));
    newFieldAllowMultipleMembers.set(Boolean(meta?.allowMultipleMembers));
    newFieldRollupRelationKey.set(meta?.rollup?.relationFieldKey ?? "");
    newFieldRollupTargetKey.set(meta?.rollup?.targetFieldKey ?? "");
    newFieldRollupOp.set(meta?.rollup?.op ?? "count");
    newFieldFormulaExpr.set(meta?.formula?.expression ?? "");
    fieldError.set(null);
    fieldDialogOpen.set(true);
  };

  const handleInsertColumnRelative = (anchorField: TableField, side: "left" | "right") => {
    const tbl = activeTable();
    if (!tbl) return;
    const idx = tbl.fields.findIndex((f) => f.key === anchorField.key);
    const targetIdx = idx >= 0 ? (side === "left" ? idx : idx + 1) : tbl.fields.length;
    resetFieldDialogDraft();
    insertFieldPosition.set(targetIdx);
    fieldDialogOpen.set(true);
  };

  const handleToggleFreezeColumn = (fieldKey: string) => {
    persistFrozenColumns(toggleFrozenColumn(frozenColumnKeys(), fieldKey));
  };

  const handleConfirmedDeleteFieldDirect = (field: TableField) => {
    void handleDeleteField(field).then(() => {
      persistHiddenColumns(hiddenColumnKeys().filter((k) => k !== field.key));
      persistFrozenColumns(frozenColumnKeys().filter((k) => k !== field.key));
    });
  };

  const handleConfirmDeleteField = async () => {
    const target = deleteFieldTarget();
    if (!target) return;
    deletingField.set(true);
    try {
      await handleDeleteField(target);
      persistHiddenColumns(hiddenColumnKeys().filter((k) => k !== target.key));
      deleteFieldTarget.set(null);
    } finally {
      deletingField.set(false);
    }
  };

  const activeInlineField = computed<TableField | null>(() => {
    const tbl = activeTable();
    if (!tbl || tbl.fields.length === 0) return null;
    const key = inlineFieldKey();
    return tbl.fields.find((f) => f.key === key) ?? tbl.fields[0] ?? null;
  });

  const enrichRecordsComputed = (
    tbl: TableSchema,
    source: TableRecord[],
  ): TableRecord[] => {
    const metaMap = fieldMetaByKey();
    const relMap = relatedRecordsByTable();
    const computedFields = tbl.fields.filter((f) => {
      const kind = resolveExtendedFieldKind(f, metaMap[f.key]);
      return kind === "rollup" || kind === "formula";
    });
    if (computedFields.length === 0) return source;

    return source.map((rec) => {
      const nextCells: TableRecord["cells"] = { ...rec.cells };
      // Pass 1: evaluate rollups first so downstream formulas can read rollup outputs.
      for (const f of computedFields) {
        const meta = metaMap[f.key];
        if (resolveExtendedFieldKind(f, meta) !== "rollup") continue;
        const res = evaluateRollupValue(rec, meta, relMap, tbl.fields);
        if (res.numericValue !== null && Number.isFinite(res.numericValue)) {
          nextCells[f.key] = res.numericValue;
        } else if (res.display && res.display !== "—") {
          nextCells[f.key] = res.display;
        }
      }
      // Pass 2: evaluate formulas with rollup-enriched cells.
      const rollupEnrichedRec: TableRecord = { ...rec, cells: nextCells };
      for (const f of computedFields) {
        const meta = metaMap[f.key];
        if (resolveExtendedFieldKind(f, meta) !== "formula") continue;
        const res = evaluateFormulaExpression(
          meta?.formula?.expression ?? "",
          rollupEnrichedRec,
          tbl.fields,
        );
        if (res.ok && res.value !== null && res.value !== undefined) {
          nextCells[f.key] = res.value as string | number | boolean;
        }
      }
      return { ...rec, cells: nextCells };
    });
  };

  const enrichedAllRecords = computed<TableRecord[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return enrichRecordsComputed(tbl, records());
  });

  const enrichedVisibleRecords = computed<TableRecord[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return enrichRecordsComputed(tbl, visibleRecords());
  });

  const columnAggregations = computed<ColumnAggregationSummary[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return computeTableAggregations(tbl.fields, enrichedVisibleRecords());
  });

  const syncInlineEditor = (rec: TableRecord, field: TableField | null) => {
    if (!field) return;
    inlineFieldKey.set(field.key);
    const raw = rec.cells[field.key];
    inlineEditValue.set(rawCellToEditableText(raw));
    inlineBoolValue.set(Boolean(raw));
  };

  const selectGridRowForEdit = (rowIndex: number, preferredFieldKey?: string) => {
    const target = visibleRecords()[rowIndex];
    const tbl = activeTable();
    if (!target || !tbl) return;
    if (selectedRowIndex() === null) animateLayout(160);
    selectedRowIndex.set(rowIndex);
    const field =
      (preferredFieldKey ? tbl.fields.find((f) => f.key === preferredFieldKey) : null) ??
      activeInlineField() ??
      tbl.fields[0] ??
      null;
    syncInlineEditor(target, field);
  };

  const openRelationLink = (link: RelationLinkItem) => {
    if (link.uri && link.uri.startsWith("fdb://")) {
      const parsed = parseTargetUri(link.uri);
      if (parsed.kind === "table" || parsed.kind === "tables") {
        const targetId = parsed.targetId ?? undefined;
        const localTable = targetId ? tables().find((tb) => tb.id === targetId) : null;
        if (localTable) {
          selectTable(localTable);
          return;
        }
        navigate("workspace", { workspaceKind: "table", ...(targetId ? { tableId: targetId } : {}) });
        return;
      }
      if (parsed.kind === "file" || parsed.kind === "files") {
        navigate("workspace", {
          workspaceKind: "file",
          ...(parsed.targetId ? { fileId: parsed.targetId } : {}),
        });
        return;
      }
      if (parsed.kind === "page" || parsed.kind === "kb" || parsed.kind === "document") {
        navigate("workspace", {
          workspaceKind: "page",
          ...(parsed.targetId ? { pageId: parsed.targetId } : {}),
        });
        return;
      }
      openDeepLink(link.uri);
      return;
    }
    const matchingTable = tables().find(
      (tb) => tb.name.toLowerCase() === link.label.toLowerCase() || tb.id === link.label,
    );
    if (matchingTable) {
      selectTable(matchingTable);
      return;
    }
    navigate("workspace", { workspaceKind: "page" });
  };

  const handleInlineSaveCellValue = async (
    field: TableField,
    nextVal: string | number | boolean | string[] | null,
  ) => {
    const tbl = activeTable();
    const rec = selectedGridRecord();
    if (!tbl || !rec) return;
    inlineSaving.set(true);
    const nextCells = { ...rec.cells, [field.key]: nextVal };
    try {
      const updated = await apiClient.updateTableRecord(tbl.id, rec.id, {
        cells: nextCells,
      });
      records.update((list) => list.map((r) => (r.id === rec.id ? updated : r)));
      inlineEditValue.set(rawCellToEditableText(updated.cells[field.key]));
      inlineBoolValue.set(Boolean(updated.cells[field.key]));
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    } finally {
      inlineSaving.set(false);
    }
  };

  const handleInlineQuickSave = async () => {
    const field = activeInlineField();
    if (!field) return;
    const parsed = parseInlineCellInput(field, inlineEditValue());
    await handleInlineSaveCellValue(field, parsed);
  };

  const handleApplySavedView = (sv: ExtendedTableSavedView) => {
    animateLayout(150);
    activeSavedViewId.set(sv.id);
    viewMode.set(sv.viewMode);
    filterFieldKey.set(sv.filterField || "__all__");
    filterValueRaw.set(sv.filterValue || "");
    filterValueCommitted.set(sv.filterValue || "");
    searchRaw.set(sv.searchQuery || "");
    searchCommitted.set(sv.searchQuery || "");
    advancedFilterGroup.set(sv.filter_group ?? null);
    advancedSorts.set(sv.sorts ?? []);
    groupByConfig.set(sv.group_by ?? null);
    if (sv.frozen_columns) frozenColumnKeys.set(sv.frozen_columns);
    if (sv.hidden_columns && activeTable()) {
      hiddenColumnKeys.set(sanitizeHiddenColumnKeys(activeTable()!.fields, sv.hidden_columns));
    }
    const primarySort = sv.sorts?.[0];
    tableSort.set(
      primarySort
        ? {
            key: primarySort.field,
            direction: primarySort.dir === "desc" ? "descending" : "ascending",
          }
        : sv.sortKey && sv.sortDirection
          ? { key: sv.sortKey, direction: sv.sortDirection }
          : null,
    );
    if (
      sv.filterField !== "__all__" ||
      sv.filterValue ||
      sv.searchQuery ||
      (sv.filter_group && sv.filter_group.conditions.length > 0) ||
      (sv.sorts && sv.sorts.length > 0) ||
      sv.group_by?.field
    ) {
      filterBarOpen.set(true);
    }
  };

  const handleResetToDefaultView = () => {
    animateLayout(150);
    activeSavedViewId.set(null);
    viewMode.set(activeTable()?.default_view ?? "grid");
    filterFieldKey.set("__all__");
    filterValueRaw.set("");
    filterValueCommitted.set("");
    searchRaw.set("");
    searchCommitted.set("");
    advancedFilterGroup.set(null);
    advancedSorts.set([]);
    groupByConfig.set(null);
    tableSort.set(null);
  };

  const buildCurrentViewPayload = (id: string, name: string): ExtendedTableSavedView => {
    const sort = tableSort();
    const advSorts = effectiveSorts();
    const currentMode = viewMode();
    return {
      id,
      name,
      viewMode: currentMode === "dashboard" ? "grid" : currentMode,
      filterField: filterFieldKey(),
      filterValue: filterValueCommitted() || filterValueRaw(),
      searchQuery: searchCommitted() || searchRaw(),
      sortKey: advSorts[0]?.field ?? sort?.key ?? null,
      sortDirection: advSorts[0]
        ? advSorts[0].dir === "desc"
          ? "descending"
          : "ascending"
        : (sort?.direction ?? null),
      filter_group: advancedFilterGroup(),
      sorts: advSorts,
      group_by: groupByConfig(),
      frozen_columns: frozenColumnKeys(),
      hidden_columns: hiddenColumnKeys(),
    };
  };

  const handlePersistCurrentAdvancedView = () => {
    const tbl = activeTable();
    if (!tbl) return;
    const activeId = activeSavedViewId();
    if (activeId) {
      const existing = savedViews().find((v) => v.id === activeId);
      if (existing) {
        const updated = buildCurrentViewPayload(existing.id, existing.name);
        const next = savedViews().map((v) => (v.id === existing.id ? updated : v));
        persistSavedViews(activeSpaceId(), tbl.id, next);
        pushToast({
          title: t("tables.savedViews.savedToast", { name: existing.name }),
          severity: "success",
        });
        return;
      }
    }
    saveViewName.set("");
    saveViewError.set(null);
    saveViewDialogOpen.set(true);
  };

  const handleConfirmSaveView = () => {
    const tbl = activeTable();
    if (!tbl) return;
    const name = saveViewName().trim();
    if (!name) {
      saveViewError.set(t("tables.savedViews.enterName"));
      return;
    }
    const created = buildCurrentViewPayload(`sv-${Date.now().toString(36)}`, name);
    const next = [...savedViews(), created];
    persistSavedViews(activeSpaceId(), tbl.id, next);
    activeSavedViewId.set(created.id);
    saveViewDialogOpen.set(false);
    saveViewName.set("");
    saveViewError.set(null);
    pushToast({ title: t("tables.savedViews.savedToast", { name }), severity: "success" });
  };

  const handleDeleteSavedView = (sv: TableSavedView) => {
    const tbl = activeTable();
    if (!tbl) return;
    const next = savedViews().filter((v) => v.id !== sv.id);
    persistSavedViews(activeSpaceId(), tbl.id, next);
    if (activeSavedViewId() === sv.id) {
      activeSavedViewId.set(null);
    }
    pushToast({ title: t("tables.savedViews.deletedToast", { name: sv.name }), severity: "neutral" });
  };

  const handleKanbanMoveStatus = async (rec: TableRecord, nextStatus: string) => {
    const tbl = activeTable();
    const groupField = kanbanGroups().groupField;
    if (!tbl || !groupField) return;
    const prevCells = { ...rec.cells };
    const nextCells = { ...rec.cells, [groupField.key]: nextStatus };
    animateLayout(160);
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    try {
      const updated = await apiClient.updateTableRecord(tbl.id, rec.id, {
        cells: nextCells,
      });
      records.update((list) => list.map((r) => (r.id === rec.id ? updated : r)));
    } catch (err) {
      animateLayout(160);
      records.update((list) =>
        list.map((r) => (r.id === rec.id ? { ...r, cells: prevCells } : r)),
      );
      pushToast({
        title: err instanceof Error ? err.message : t("tables.moveStatusFailed"),
        severity: "danger",
      });
    }
  };

  const handleSaveRowDrawer = async () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec || drawerComposing()) return;
    drawerSaving.set(true);
    const nextCells = { ...drawerDraftCells() };
    const nextBody = rowEditorSession.getMarkdown();

    try {
      const updated = await apiClient.updateTableRecord(tbl.id, rec.id, {
        cells: nextCells,
        body_markdown: nextBody,
      });
      records.update((list) => list.map((r) => (r.id === rec.id ? updated : r)));
      drawerRecord.set(null);
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.saveRecordFailed"),
        severity: "danger",
      });
    } finally {
      drawerSaving.set(false);
    }
  };

  const handleDeleteDrawerRecord = () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec) return;
    const snapshot = { ...rec };
    const prevIdx = records().findIndex((r) => r.id === rec.id);
    animateLayout(160);
    records.update((list) => list.filter((r) => r.id !== rec.id));
    drawerRecord.set(null);
    tableSelection.set(null);
    selectedRowIndex.set(null);

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteTableRecord(tbl.id, snapshot.id).catch(() => {});
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("tables.deletedToast", { title: getRecordTitle(snapshot, tbl.fields) }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      animateLayout(160);
      records.update((list) => {
        if (list.some((r) => r.id === snapshot.id)) return list;
        const next = [...list];
        const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
        next.splice(idx, 0, snapshot);
        return next;
      });
    });
  };

  const handleCreateTable = async () => {
    const name = createTableName().trim();
    if (!name) {
      createTableError.set(t("tables.enterTableName"));
      return;
    }
    creatingTable.set(true);
    createTableError.set(null);
    const starterPresets = getTableStarterPresets();
    const preset =
      starterPresets.find((p) => p.key === createTablePreset()) ?? starterPresets[0];
    try {
      const created = await apiClient.createTable(activeSpaceId(), {
        name,
        fields: preset.fields,
      });
      animateLayout(160);
      tables.update((list) => [created, ...list]);
      createTableOpen.set(false);
      createTableName.set("");
      selectTable(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.createTableFailed");
      createTableError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creatingTable.set(false);
    }
  };

  const handleSaveField = async () => {
    const tbl = activeTable();
    if (!tbl) return;
    const name = newFieldName().trim();
    if (!name) {
      fieldError.set(t("tables.enterFieldName"));
      return;
    }
    savingField.set(true);
    fieldError.set(null);
    const kind = newFieldType();
    const opts = newFieldOptions()
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const relTarget = newFieldRelationTarget().trim();
    const nextMeta: ExtendedFieldMeta = {
      semanticType: kind,
      ...(opts.length > 0 ? { options: opts } : {}),
      ...(kind === "relation" && relTarget ? { relationTarget: relTarget } : {}),
      ...(kind === "date_range" ? { reminderEnabled: newFieldReminderEnabled() } : {}),
      ...(kind === "member" ? { allowMultipleMembers: newFieldAllowMultipleMembers() } : {}),
      ...(kind === "rollup" && newFieldRollupRelationKey()
        ? {
            rollup: {
              relationFieldKey: newFieldRollupRelationKey(),
              targetFieldKey: newFieldRollupTargetKey().trim() || undefined,
              op: newFieldRollupOp(),
            },
          }
        : {}),
      ...(kind === "formula" && newFieldFormulaExpr().trim()
        ? { formula: { expression: newFieldFormulaExpr().trim() } }
        : {}),
    };
    const fieldOptionsJson = buildFieldOptionsJson(kind, nextMeta);
    const serverType = toServerCompatibleFieldType(kind);
    const editId = editingFieldId();
    const insertIdx = insertFieldPosition();
    try {
      if (editId) {
        const updated = await apiClient.updateTableField(tbl.id, editId, {
          name,
          field_type: serverType,
          options_json: fieldOptionsJson,
        });
        tables.update((list) =>
          list.map((tb) =>
            tb.id === tbl.id
              ? { ...tb, fields: tb.fields.map((f) => (f.id === editId ? updated : f)) }
              : tb,
          ),
        );
        persistFieldMeta(activeSpaceId(), tbl.id, {
          ...fieldMetaByKey(),
          [updated.key]: nextMeta,
        });
      } else {
        const created = await apiClient.createTableField(tbl.id, {
          key: slugifyFieldKey(name),
          name,
          field_type: serverType,
          options_json: fieldOptionsJson,
        });
        animateLayout(160);
        tables.update((list) =>
          list.map((tb) => {
            if (tb.id !== tbl.id) return tb;
            const nextFields = [...tb.fields];
            if (insertIdx !== null && insertIdx >= 0 && insertIdx <= nextFields.length) {
              nextFields.splice(insertIdx, 0, created);
            } else {
              nextFields.push(created);
            }
            return { ...tb, fields: nextFields };
          }),
        );
        persistFieldMeta(activeSpaceId(), tbl.id, {
          ...fieldMetaByKey(),
          [created.key]: nextMeta,
        });
      }
      if (kind === "relation" && relTarget) {
        ensureRelatedRecords(relTarget);
      }
      resetFieldDialogDraft();
      fieldDialogOpen.set(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.saveFieldFailed");
      fieldError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      savingField.set(false);
    }
  };

  const handleDeleteField = async (field: TableField) => {
    const tbl = activeTable();
    if (!tbl || !field.id) return;
    try {
      await apiClient.deleteTableField(tbl.id, field.id);
      animateLayout(160);
      tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id ? { ...tb, fields: tb.fields.filter((f) => f.key !== field.key) } : tb,
        ),
      );
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.deleteFieldFailed"),
        severity: "danger",
      });
    }
  };

  const handleCreateRecord = async () => {
    const tbl = activeTable();
    if (!tbl) return;
    const titleVal = createRecTitle().trim();
    if (!titleVal) {
      createRecError.set(t("tables.enterContent"));
      return;
    }
    creatingRec.set(true);
    createRecError.set(null);
    const primaryField = tbl.fields.find((f) => f.type === "text") ?? tbl.fields[0];
    const selectField = tbl.fields.find((f) => f.type === "select");
    const cells: TableRecord["cells"] = {};
    if (primaryField) cells[primaryField.key] = titleVal;
    if (selectField && createRecStatus().trim()) {
      cells[selectField.key] = createRecStatus().trim();
    }
    try {
      const created = await apiClient.createTableRecord(tbl.id, { cells, body_markdown: "" });
      animateLayout(160);
      records.update((list) => [created, ...list]);
      createRecOpen.set(false);
      createRecTitle.set("");
      createRecStatus.set("");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.createRecordFailed");
      createRecError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      creatingRec.set(false);
    }
  };

  const handleRenameTable = async () => {
    const tbl = activeTable();
    if (!tbl) return;
    const name = renameTableName().trim();
    if (!name) {
      renameTableError.set(t("tables.enterTableName"));
      return;
    }
    renamingTable.set(true);
    renameTableError.set(null);
    try {
      const updated = await apiClient.updateTable(tbl.id, { name });
      tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id
            ? { ...tb, name: updated.name || name, updated_at: updated.updated_at || tb.updated_at }
            : tb,
        ),
      );
      renameTableOpen.set(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.renameTableFailed");
      renameTableError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      renamingTable.set(false);
    }
  };

  const handleDeleteTable = async () => {
    const target = deleteTableTarget();
    if (!target) return;
    deletingTable.set(true);
    try {
      await apiClient.deleteTable(target.id);
      deleteTableTarget.set(null);
      animateLayout(160);
      const remaining = tables().filter((tb) => tb.id !== target.id);
      tables.set(remaining);
      pushToast({
        title: t("tables.tableDeletedToast", { name: target.name }),
        severity: "neutral",
      });
      if (remaining[0]) {
        selectTable(remaining[0]);
      } else {
        activeTableId.set(null);
        records.set([]);
      }
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.deleteTableFailed"),
        severity: "danger",
      });
    } finally {
      deletingTable.set(false);
    }
  };

  const handleCopyObsidianProjection = async () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec) return;
    try {
      let markdown: string;
      try {
        const exported = await apiClient.exportRecordMarkdown(tbl.id, rec.id);
        if (typeof exported?.markdown !== "string") {
          throw new Error(t("tables.mdCopyFailed"));
        }
        markdown = exported.markdown;
      } catch (apiErr) {
        // Fallback to local frontmatter projection ONLY when the record is unsaved/local;
        // if clipboard also fails or backend returned auth/server error, surface it.
        const isNotFound =
          apiErr instanceof Error && "status" in apiErr && (apiErr as { status?: number }).status === 404;
        if (!isNotFound) {
          throw apiErr;
        }
        markdown = buildRecordMarkdownProjection(tbl, {
          ...rec,
          cells: drawerDraftCells(),
          body_markdown: rowEditorSession.getMarkdown(),
        });
      }
      await Clipboard.writeText(markdown);
      pushToast({
        title: t("tables.mdCopied"),
        description: t("tables.mdLines", { count: markdown.split("\n").length }),
        severity: "success",
        timeout: 2400,
      });
    } catch (err) {
      pushToast({
        title: t("tables.mdCopyFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const handleExportTableObsidian = async () => {
    const tbl = activeTable();
    if (!tbl) return;
    try {
      const bundle = await apiClient.exportTableObsidian(tbl.id);
      const combined = bundle.files
        .map((f) => `<!-- ${f.filename} (${f.source_uri}) -->\n${f.markdown}`)
        .join("\n\n---\n\n");
      await Clipboard.writeText(combined);
      pushToast({
        title: t("tables.exportedObsidian", { count: bundle.files.length }),
        severity: "success",
        timeout: 2600,
      });
    } catch (err) {
      pushToast({
        title: t("tables.exportObsidianFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  return (
    <View class="flex-1 flex-row bg-background overflow-hidden" testID="tables-view">
      {/* Left 272px Codync Table Roster (hidden when embedded in WorkspaceView) */}
      <If when={!props.hideSidebar}>
        <View class="w-[272px] bg-sidebar border-r border-border flex-col" testID="tables-sidebar">
          <View class="h-[46px] px-4 flex-row items-center justify-between gap-2 border-b border-outline/40">
            <Text class="text-sm font-semibold text-foreground">{t("tables.title")}</Text>
            <Button
              testID="tables-create-table-btn"
              accessibilityLabel={t("tables.newTable")}
              tooltip={<ToneTooltip label={t("tables.newTable")} />}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() => {
                createTableName.set("");
                createTableError.set(null);
                createTableOpen.set(true);
              }}
            >
              <ToneIcon name="plus" size={14} />
            </Button>
          </View>
          <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
            <If
              when={tables().length > 0}
              else={
                <View class="px-3 py-6">
                  <Text class="text-xs text-ink-tertiary">{t("tables.emptyList")}</Text>
                </View>
              }
            >
              <Each of={tables()} key={(tb) => tb.id}>
                {(tbl) => (
                  <Button
                    testID={`tables-roster-${tbl().id}`}
                    accessibilityLabel={t("tables.switchToA11y", { name: tbl().name })}
                    style={MOTION.press}
                    class={`flex-row items-center gap-2.5 px-3 py-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${activeTableId() === tbl().id ? "bg-tint-strong" : "hover:bg-tint-field"}`}
                    onPress={() => selectTable(tbl())}
                  >
                    <ToneIcon
                      name="table-2"
                      size={14}
                      class={activeTableId() === tbl().id ? "tint-foreground" : "tint-ink-tertiary"}
                    />
                    <Text
                      class={`text-sm truncate flex-1 ${activeTableId() === tbl().id ? "font-medium text-foreground" : "text-foreground"}`}
                    >
                      {tbl().name}
                    </Text>
                  </Button>
                )}
              </Each>
            </If>
          </Scroll>
        </View>
      </If>

      {/* Main Table Workspace */}
      <View class="relative flex-1 flex-col overflow-hidden bg-background">
        <If
          when={Boolean(activeTable())}
          else={
            <View class="flex-1 items-center justify-center p-8">
              <ToneEmpty
                title={t("tables.emptyCanvas")}
                actionLabel={t("tables.newTable")}
                onAction={() => {
                  createTableName.set("");
                  createTableError.set(null);
                  createTableOpen.set(true);
                }}
              />
            </View>
          }
        >
          {/* Unified Notion Page Chrome (W3: headerInsetClass="pl-0", 46px Top Bar, Bold Database Title + Single-row View Bar) */}
          <WorkspacePageChrome
            breadcrumbs={tableBreadcrumbs()} breadcrumbsTestID="tables-breadcrumbs"
            canNavigateBack={props.canNavigateBack} canNavigateForward={props.canNavigateForward}
            onNavigateBack={props.onNavigateBack} onNavigateForward={props.onNavigateForward}
            contentMaxWidthClass="w-full" headerPaddingClass="px-6" headerInsetClass="pl-0"
            icon={effectiveIcon()} coverUrl={effectiveCoverUrl()} coverPosition={effectiveCoverPosition()}
            isPinned={effectiveIsPinned()}
            updatedAt={props.nodeMeta?.updatedAt ?? activeTable()?.updated_at ?? null}
            shareUri={
              props.nodeMeta?.shareUri ??
              (activeTable() ? `fdb://${activeSpaceId()}/table/${activeTable()!.id}` : null)
            }
            onBreadcrumbPress={(id) => {
              if (props.onExternalBreadcrumbPress) {
                props.onExternalBreadcrumbPress(id);
              }
            }}
            onChangeIcon={(icon) => updateTableChromeMeta({ icon })}
            onChangeCover={(coverUrl, coverPosition) =>
              updateTableChromeMeta({
                cover_url: coverUrl,
                ...(coverPosition !== undefined ? { cover_position: coverPosition } : {}),
              })
            }
            onTogglePin={() => updateTableChromeMeta({ is_pinned: !effectiveIsPinned() })}
            onDuplicate={props.onDuplicateTable}
            onDelete={() => {
              if (props.onDeleteTable) {
                props.onDeleteTable();
                return;
              }
              const tbl = activeTable();
              if (tbl) deleteTableTarget.set(tbl);
            }}
            extraMoreActions={[
              {
                id: "fields",
                label: t("tables.fields"),
                onPress: () => {
                  editingFieldId.set(null);
                  newFieldName.set("");
                  newFieldOptions.set("");
                  fieldError.set(null);
                  fieldDialogOpen.set(true);
                },
              },
              {
                id: "rename",
                label: t("common.rename"),
                onPress: () => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  renameTableName.set(tbl.name);
                  renameTableError.set(null);
                  renameTableOpen.set(true);
                },
              },
              {
                id: "export",
                label: t("tables.exportObsidian"),
                onPress: () => void handleExportTableObsidian(),
              },
            ]}
            headerSlot={
              <View class="flex-col gap-2">
                {/* Large Bold Notion Database Title */}
                <View class="flex-row items-center gap-2 pt-0.5">
                  <Text
                    style={{
                      fontSize: 30,
                      lineHeight: 38,
                      fontWeight: typographyPrefs().headingFontWeight,
                    }}
                    class="text-3xl font-bold text-foreground truncate"
                    testID="tables-active-name"
                  >
                    {activeTable()?.name ?? ""}
                  </Text>
                </View>

                {/* Single-row Notion Database View Bar: Left (View Switcher + Saved Views + `+`) · Right (Compact Icon Actions + Primary `New` CTA) */}
                <View
                  class="h-[40px] flex-row items-center justify-between gap-2 border-b border-border"
                  testID="tables-saved-views-bar"
                >
                  <View class="flex-row items-center gap-1.5 flex-1 min-w-0 overflow-hidden">
                    <ToneSegmented
                      items={viewSegments()}
                      value={viewMode}
                      accessibilityLabel={t("tables.viewSwitchA11y")}
                      onChange={(mode) => viewMode.set(mode)}
                    />

                    <View class="w-[1px] h-4 bg-border mx-1 shrink-0" />

                    <Button
                      testID="tables-saved-view-default"
                      selected={activeSavedViewId() === null}
                      style={MOTION.press}
                      class={`px-2 py-0.5 rounded-[6px] shrink-0 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
                        activeSavedViewId() === null ? "bg-tint-strong" : "hover:bg-tint-field"
                      }`}
                      onPress={handleResetToDefaultView}
                    >
                      <Text
                        class={`text-xs ${
                          activeSavedViewId() === null
                            ? "font-medium text-foreground"
                            : "text-ink-secondary"
                        }`}
                      >
                        {t("tables.savedViews.default")}
                      </Text>
                    </Button>

                    <Each of={savedViews()} key={(sv) => sv.id}>
                      {(sv) => {
                        const isActive = () => activeSavedViewId() === sv().id;
                        return (
                          <View
                            class={`flex-row items-center rounded-[6px] shrink-0 ${
                              isActive() ? "bg-tint-strong" : "bg-tint-group"
                            }`}
                          >
                            <Button
                              testID={`tables-saved-view-${sv().id}`}
                              selected={isActive()}
                              style={MOTION.press}
                              class="pl-2 pr-1 py-0.5 rounded-l-[6px] hover:bg-tint-field active:scale-[0.97]"
                              onPress={() => handleApplySavedView(sv())}
                            >
                              <Text
                                class={`text-xs ${
                                  isActive()
                                    ? "font-medium text-foreground"
                                    : "text-ink-secondary"
                                }`}
                              >
                                {sv().name}
                              </Text>
                            </Button>
                            <Button
                              testID={`tables-saved-view-delete-${sv().id}`}
                              accessibilityLabel={t("tables.savedViews.deleteA11y", {
                                name: sv().name,
                              })}
                              style={MOTION.press}
                              class="h-5 w-5 items-center justify-center rounded-full hover:bg-tint-field active:scale-[0.94] mr-0.5"
                              onPress={() => handleDeleteSavedView(sv())}
                            >
                              <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                            </Button>
                          </View>
                        );
                      }}
                    </Each>

                    <Button
                      testID="tables-save-view-btn"
                      accessibilityLabel={chromeCopy().tableSaveViewA11y}
                      tooltip={<ToneTooltip label={t("tables.savedViews.saveCurrent")} />}
                      style={MOTION.press}
                      class="h-6 w-6 rounded-[6px] items-center justify-center shrink-0 hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        saveViewName.set("");
                        saveViewError.set(null);
                        saveViewDialogOpen.set(true);
                      }}
                    >
                      <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
                    </Button>
                  </View>

                  {/* Right: Compact Monochrome Icon Actions + Single Primary CTA */}
                  <View class="flex-row items-center gap-1 shrink-0">
                    <Button
                      testID="tables-filter-toggle"
                      accessibilityLabel={t("tables.filterRecords")}
                      tooltip={<ToneTooltip label={t("tables.filterRecords")} />}
                      style={MOTION.press}
                      class={`h-7 w-7 rounded-[6px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                        filterBarOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
                      }`}
                      onPress={() => {
                        animateLayout(180);
                        filterBarOpen.update((v) => !v);
                      }}
                    >
                      <ToneIcon name="search" size={14} class="tint-ink-secondary" />
                    </Button>

                    <If when={viewMode() === "grid" && (activeTable()?.fields.length ?? 0) > 0}>
                      <HiddenColumnsPopover
                        fields={activeTable()?.fields ?? []}
                        fieldMetaByKey={fieldMetaByKey()}
                        hiddenKeys={hiddenColumnKeys()}
                        onToggleColumn={(key) => {
                          const tbl = activeTable();
                          if (!tbl) return;
                          persistHiddenColumns(
                            toggleColumnVisibility(tbl.fields, hiddenColumnKeys(), key),
                          );
                        }}
                        onRestoreAll={() => persistHiddenColumns(restoreAllHiddenColumns())}
                      />
                    </If>

                    <Button
                      testID="tables-manage-fields-btn"
                      accessibilityLabel={t("tables.fields")}
                      tooltip={<ToneTooltip label={t("tables.fields")} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        resetFieldDialogDraft();
                        fieldDialogOpen.set(true);
                      }}
                    >
                      <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
                    </Button>

                    <Button
                      testID="tables-export-obsidian-btn"
                      accessibilityLabel={t("tables.exportObsidian")}
                      tooltip={<ToneTooltip label={t("tables.exportObsidian")} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => void handleExportTableObsidian()}
                    >
                      <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
                    </Button>

                    <Button
                      testID="tables-rename-table-btn"
                      accessibilityLabel={t("common.rename")}
                      tooltip={<ToneTooltip label={t("common.rename")} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        const tbl = activeTable();
                        if (!tbl) return;
                        renameTableName.set(tbl.name);
                        renameTableError.set(null);
                        renameTableOpen.set(true);
                      }}
                    >
                      <ToneIcon name="pencil" size={14} class="tint-ink-secondary" />
                    </Button>

                    <Button
                      testID="tables-delete-table-btn"
                      accessibilityLabel={t("common.delete")}
                      tooltip={<ToneTooltip label={t("common.delete")} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        const tbl = activeTable();
                        if (tbl) deleteTableTarget.set(tbl);
                      }}
                    >
                      <ToneIcon name="trash-2" size={13} class="tint-ink-tertiary" />
                    </Button>

                    <View class="w-[1px] h-4 bg-border mx-0.5" />

                    <ToneButton
                      label={t("tables.newRecord")}
                      variant={viewMode() === "dashboard" ? "secondary" : "primary"}
                      size="sm"
                      testID="tables-create-record-btn"
                      onPress={() => {
                        createRecTitle.set("");
                        createRecStatus.set("");
                        createRecError.set(null);
                        createRecOpen.set(true);
                      }}
                    />
                  </View>
                </View>
              </View>
            }
          >

          {/* W21: On-demand Advanced AND/OR Filter Groups, Multi-Level Sort & Group-By Bar */}
          <If when={filterBarOpen()}>
            <TableFilterSortBar
              fields={activeTable()?.fields ?? []}
              searchRaw={searchRaw()}
              filterFieldKey={filterFieldKey()}
              filterValueRaw={filterValueRaw()}
              filterGroup={advancedFilterGroup()}
              sorts={advancedSorts()}
              groupBy={groupByConfig()}
              hasActiveSavedView={Boolean(activeSavedViewId())}
              onSearchChange={(v) => searchRaw.set(v)}
              onSearchCommit={(v) => searchCommitted.set(v)}
              onFilterFieldChange={(key) => filterFieldKey.set(key)}
              onFilterValueChange={(v) => filterValueRaw.set(v)}
              onFilterValueCommit={(v) => filterValueCommitted.set(v)}
              onFilterGroupChange={(next) => advancedFilterGroup.set(next)}
              onSortsChange={(next) => {
                advancedSorts.set(next);
                const first = next[0];
                tableSort.set(
                  first
                    ? {
                        key: first.field,
                        direction: first.dir === "desc" ? "descending" : "ascending",
                      }
                    : null,
                );
              }}
              onGroupByChange={(next) => groupByConfig.set(next)}
              onPersistToView={handlePersistCurrentAdvancedView}
              onResetAll={() => {
                searchRaw.set("");
                searchCommitted.set("");
                filterFieldKey.set("__all__");
                filterValueRaw.set("");
                filterValueCommitted.set("");
                advancedFilterGroup.set(null);
                advancedSorts.set([]);
                groupByConfig.set(null);
                tableSort.set(null);
              }}
            />
          </If>

          {/* Direct Cell Inline Editor Bar (supports every field type: text/number/select/boolean/date/relation) */}
          <If when={viewMode() === "grid" && Boolean(selectedGridRecord()) && Boolean(activeInlineField())}>
            <View
              class="flex-col gap-1.5 px-5 py-2 border-b border-border bg-surface"
              testID="tables-inline-edit-bar"
            >
              <View
                class="flex-row items-center gap-1 flex-wrap"
                accessibilityLabel={t("tables.inlineFieldA11y")}
              >
                <Each of={activeTable()?.fields ?? []} key={(f) => f.key}>
                  {(field) => {
                    const isPicked = () => activeInlineField()?.key === field().key;
                    return (
                      <Button
                        testID={`tables-inline-field-${field().key}`}
                        selected={isPicked()}
                        style={MOTION.press}
                        class={`px-2 py-0.5 rounded-[6px] active:scale-[0.97] ${
                          isPicked() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                        }`}
                        onPress={() => {
                          const rec = selectedGridRecord();
                          if (rec) syncInlineEditor(rec, field());
                        }}
                      >
                        <Text
                          class={`text-xs ${
                            isPicked() ? "font-medium text-foreground" : "text-ink-secondary"
                          }`}
                        >
                          {field().name}
                        </Text>
                      </Button>
                    );
                  }}
                </Each>
              </View>

              <View class="flex-row items-center gap-2">
                <If when={activeInlineField()?.type === "boolean"}>
                  <ToneButton
                    label={inlineBoolValue() ? t("common.yes") : t("common.no")}
                    variant="secondary"
                    size="sm"
                    selected={inlineBoolValue()}
                    busy={inlineSaving()}
                    testID="tables-inline-bool-toggle"
                    onPress={() => {
                      const field = activeInlineField();
                      if (!field) return;
                      const next = !inlineBoolValue();
                      inlineBoolValue.set(next);
                      void handleInlineSaveCellValue(field, next);
                    }}
                  />
                </If>

                <If
                  when={
                    activeInlineField()?.type === "select" &&
                    (activeInlineField()?.options?.length ?? 0) > 0
                  }
                >
                  <View class="w-[220px]">
                    <StyledSelect
                      items={[
                        { value: "__empty__", title: t("common.noneSelected") },
                        ...(activeInlineField()?.options ?? []).map((opt) => ({
                          value: opt,
                          title: opt,
                        })),
                      ]}
                      value={inlineEditValue() || "__empty__"}
                      accessibilityLabel={activeInlineField()?.name ?? ""}
                      testID="tables-inline-select"
                      onChange={(value) => {
                        const field = activeInlineField();
                        if (!field) return;
                        const next = !value || value === "__empty__" ? null : value;
                        inlineEditValue.set(next ?? "");
                        void handleInlineSaveCellValue(field, next);
                      }}
                    />
                  </View>
                </If>

                <If
                  when={
                    activeInlineField()?.type !== "boolean" &&
                    !(
                      activeInlineField()?.type === "select" &&
                      (activeInlineField()?.options?.length ?? 0) > 0
                    )
                  }
                >
                  <ToneInput
                    class="flex-1 max-w-[360px]"
                    value={inlineEditValue()}
                    placeholder={
                      activeInlineField()?.type === "relation"
                        ? t("tables.inlineRelationPlaceholder")
                        : activeInlineField()?.type === "date"
                          ? "YYYY-MM-DD"
                          : t("tables.quickEditPlaceholder")
                    }
                    testID="tables-inline-edit-input"
                    onChange={(v) => inlineEditValue.set(v)}
                    onSubmit={() => void handleInlineQuickSave()}
                  />
                  <ToneButton
                    label={t("tables.update")}
                    variant="secondary"
                    size="sm"
                    busy={inlineSaving()}
                    testID="tables-inline-save-btn"
                    onPress={() => void handleInlineQuickSave()}
                  />
                </If>

                <If
                  when={
                    activeInlineField()?.type === "relation" &&
                    parseRelationLinks(inlineEditValue()).length > 0
                  }
                >
                  <View class="flex-row items-center gap-1">
                    <Each
                      of={parseRelationLinks(inlineEditValue())}
                      key={(l, idx) => `inline-rel:${idx}:${l.raw}`}
                    >
                      {(link, idx) => (
                        <Button
                          testID={`tables-inline-relation-chip-${idx()}`}
                          accessibilityLabel={t("tables.relationOpenA11y", { label: link().label })}
                          style={MOTION.press}
                          class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-field border border-border hover:bg-tint-strong active:scale-[0.97]"
                          onPress={() => openRelationLink(link())}
                        >
                          <Text class="text-xs text-foreground">{link().label}</Text>
                          <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                        </Button>
                      )}
                    </Each>
                  </View>
                </If>

                <ToneButton
                  label={t("tables.rowAsPage")}
                  variant="ghost"
                  size="sm"
                  testID="tables-inline-open-sheet-btn"
                  onPress={() => {
                    const rec = selectedGridRecord();
                    if (rec) openRowDrawer(rec);
                  }}
                />
              </View>
            </View>
          </If>

          {/* View 1: Full-width Virtualized DataTable + W19 Excel Inline Edit + W22 Inline New Row + Aggregation Bar */}
          <If when={viewMode() === "grid"}>
            <View
              class="flex-1 w-full flex-col overflow-hidden"
              testID="tables-grid-view"
              focusable={true}
              onKeyDown={handleGridKeyDown}
            >
              {/* W21: Collapsible Group-By Sections (shown when Group-By is active in Grid view) */}
              <If when={Boolean(groupByConfig()?.field && groupedGridSections().length > 0)}>
                <Scroll class="flex-1" contentClass="p-4 gap-3" testID="tables-grouped-grid-view">
                  <Each of={groupedGridSections()} key={(sec) => sec.key}>
                    {(sec) => (
                      <View class="rounded-[10px] border border-border bg-background overflow-hidden">
                        <Button
                          testID={`tables-group-header-${sec().key}`}
                          style={MOTION.hover}
                          class="w-full h-9 px-3 bg-surface border-b border-border flex-row items-center justify-between gap-2 hover:bg-tint-field"
                          onPress={() => {
                            const cur = groupByConfig();
                            if (cur) groupByConfig.set(toggleGroupCollapsed(cur, sec().key));
                          }}
                        >
                          <View class="flex-row items-center gap-2">
                            <ToneIcon
                              name={sec().collapsed ? "chevron-right" : "chevron-down"}
                              size={13}
                              class="tint-ink-secondary"
                            />
                            <Text class="text-xs font-semibold text-foreground">{sec().label}</Text>
                            <ToneBadge label={`${sec().records.length}`} tone="neutral" />
                          </View>
                        </Button>
                        <If when={!sec().collapsed}>
                          <View class="flex-col">
                            <Each of={sec().records} key={(r) => `${sec().key}:${r.id}`}>
                              {(rec) => (
                                <Button
                                  testID={`tables-group-row-${rec().id}`}
                                  style={MOTION.hover}
                                  class="w-full px-3.5 py-2 border-b border-border/60 flex-row items-center justify-between gap-3 hover:bg-tint-field"
                                  onPress={() => openRowDrawer(rec())}
                                >
                                  <Text class="text-sm font-medium text-foreground truncate flex-1">
                                    {getRecordTitle(rec(), activeTable()?.fields ?? [])}
                                  </Text>
                                  <View class="flex-row items-center gap-2 shrink-0">
                                    <Each of={visibleFields().slice(1, 4)} key={(f) => `${rec().id}:${f.key}`}>
                                      {(fld) => (
                                        <Text class="text-xs text-ink-secondary tabular-nums truncate max-w-[120px]">
                                          {formatCellValue(fld(), rec().cells[fld().key]) || "—"}
                                        </Text>
                                      )}
                                    </Each>
                                  </View>
                                </Button>
                              )}
                            </Each>
                          </View>
                        </If>
                      </View>
                    )}
                  </Each>
                </Scroll>
              </If>

              <If when={!groupByConfig()?.field}>
              <DataTable
                ref={(node) => {
                  dataTableRef = node;
                }}
                class="flex-1 w-full"
                columns={dataTableColumns()}
                data={dataTableRows()}
                rowHeight={40}
                headerHeight={38}
                sort={tableSort()}
                rowSelectable={true}
                cellSelectable={true}
                rowHeader={false}
                selection={tableSelection()}
                resizableColumns={true}
                stripe={false}
                loading={loading()}
                accessibilityLabel={t("tables.gridA11y", {
                  name: activeTable()?.name ?? t("tables.defaultGridName"),
                })}
                testID="tables-datatable"
                classes={{
                  root: "bg-background text-foreground w-full",
                  header: "bg-surface border-b border-border",
                  headerCell: "px-1 text-xs font-medium text-ink-secondary border-r border-border",
                  headerContent: "flex-row items-center justify-between gap-1 text-xs font-medium text-ink-secondary",
                  headerCellSorted: "text-foreground",
                  sortIndicator: "text-ink-tertiary ml-1",
                  sortAscending: "text-foreground",
                  sortDescending: "text-foreground",
                  resizeHandle: "bg-border",
                  row: "bg-background border-b border-border",
                  rowHover: "bg-tint-group",
                  rowSelected: "bg-tint-field/60",
                  rowActive: "bg-tint-field",
                  cell: "px-0 text-sm text-foreground border-r border-border",
                  cellSelected: "bg-tint-field/70 text-foreground",
                  cellActive: "bg-tint-field text-foreground",
                  selectionFill: "bg-tint-field",
                  selectionOutline: "border-ring",
                  empty: "bg-background text-ink-secondary",
                }}
                renderHeaderCell={(header) => {
                  const tbl = activeTable();
                  const field = visibleFields()[header.column] ?? tbl?.fields.find((f) => f.key === header.key);
                  if (!field || !tbl) {
                    return <Text class="text-xs font-medium text-ink-secondary truncate">{header.title}</Text>;
                  }
                  const activeSort = tableSort();
                  const dir = activeSort && activeSort.key === field.key ? (activeSort.direction ?? null) : null;
                  return (
                    <TableColumnHeaderCell
                      field={field}
                      fieldMeta={fieldMetaByKey()[field.key]}
                      sortDirection={dir}
                      isFrozen={frozenColumnKeys().includes(field.key)}
                      canHide={canHideColumn(tbl.fields, hiddenColumnKeys(), field.key)}
                      onSort={handleColumnSort}
                      onInsertColumn={handleInsertColumnRelative}
                      onToggleFreeze={handleToggleFreezeColumn}
                      onHideColumn={(key) => {
                        persistHiddenColumns(
                          toggleColumnVisibility(tbl.fields, hiddenColumnKeys(), key, false),
                        );
                      }}
                      onEditField={handleOpenEditField}
                      onRequestDeleteField={(f) => deleteFieldTarget.set(f)}
                      onConfirmedDeleteField={handleConfirmedDeleteFieldDirect}
                    />
                  );
                }}
                renderCell={(cell) => {
                  const rec = visibleRecords()[cell.row];
                  const field = visibleFields()[cell.column];
                  const tbl = activeTable();
                  if (!rec || !field || !tbl) {
                    return (
                      <View class="flex-1 px-2.5 justify-center">
                        <Text class="text-sm text-foreground truncate">{cell.text}</Text>
                      </View>
                    );
                  }
                  return (
                    <TableGridCellEditor
                      row={cell.row}
                      column={cell.column}
                      field={field}
                      record={rec}
                      allFields={tbl.fields}
                      fieldMeta={fieldMetaByKey()[field.key]}
                      relatedRecordsByTable={relatedRecordsByTable()}
                      isPrimaryColumn={cell.column === 0}
                      focusedCell={focusedCell}
                      selectionRange={selectionRange}
                      editingCell={editingCell}
                      editSeedText={editSeedText}
                      onFocusCell={(r, c) => focusGridCell(r, c, false)}
                      onStartEdit={startInlineCellEdit}
                      onCommitEdit={handleCommitInlineCell}
                      onCancelEdit={handleCancelInlineCell}
                      onToggleBoolean={(r, f, next) => void handleGridSaveCell(r, f, next)}
                      onOpenRowPage={openRowDrawer}
                      onOpenRelation={openRelationLink}
                      onImeChange={(comp) => gridImeComposing.set(comp)}
                    />
                  );
                }}
                onSelectionChange={({ selection }) => {
                  tableSelection.set(selection);
                  const selObj = selection as unknown as {
                    row?: number;
                    column?: number;
                    key?: string;
                    focus?: { row?: number; column?: number };
                    active?: { row?: number; column?: number };
                  } | null;
                  const rowIdx = selObj?.focus?.row ?? selObj?.active?.row ?? selObj?.row;
                  const colIdx = selObj?.focus?.column ?? selObj?.active?.column ?? selObj?.column;
                  if (typeof rowIdx === "number" && rowIdx >= 0) {
                    const resolvedCol = typeof colIdx === "number" && colIdx >= 0 ? colIdx : 0;
                    focusedCell.set({ row: rowIdx, col: resolvedCol });
                    const fields = visibleFields();
                    const colKey = selObj?.key ?? fields[resolvedCol]?.key;
                    selectGridRowForEdit(rowIdx, colKey);
                  }
                }}
                onSortChange={({ sort }) => tableSort.set(sort)}
                onColumnResize={({ key, width }) => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  const clamped = Math.max(100, Math.min(520, Math.round(width)));
                  columnWidths.update((prev) => ({
                    ...prev,
                    [`${tbl.id}:${key}`]: clamped,
                  }));
                  const field = tbl.fields.find((f) => f.key === key);
                  if (field?.id) {
                    void apiClient
                      .updateTableField(tbl.id, field.id, { width_px: clamped })
                      .catch(() => {});
                  }
                }}
                onRowActivate={({ row }) => {
                  if (editingCell()) return;
                  const col = focusedCell()?.col ?? 0;
                  startInlineCellEdit(row, col, null);
                }}
                onDoublePress={({ target }) => {
                  if (typeof target.row === "number" && typeof target.column === "number") {
                    startInlineCellEdit(target.row, target.column, null);
                  }
                }}
                onRowPress={({ row, column, clicks }) => {
                  const target = visibleRecords()[row];
                  if (!target) return;
                  const col = typeof column === "number" && column >= 0 ? column : 0;
                  focusGridCell(row, col);
                  if (clicks >= 2) {
                    startInlineCellEdit(row, col, null);
                  }
                }}
                empty={
                  <View class="p-8 items-center">
                    <Text class="text-sm text-ink-secondary">{t("tables.noRecords")}</Text>
                  </View>
                }
              />
              </If>

              {/* W22: Zero-Modal Inline Bottom `+ New Row` Footer */}
              <TableInlineNewRowFooter
                busy={inlineCreatingRow()}
                primaryFieldName={
                  (activeTable()?.fields.find((f) => f.type === "text") ?? activeTable()?.fields[0])
                    ?.name ?? t("tables.recordTitleLabel")
                }
                onCreateRow={handleCreateInlineRow}
              />

              {/* Bottom Aggregation Footer Bar (row count + number sum/avg + boolean checked) */}
              <View
                class="h-9 flex-row items-center justify-between px-5 border-t border-border bg-surface gap-4 shrink-0"
                testID="tables-aggregation-bar"
              >
                <View class="flex-row items-center gap-4 flex-1 min-w-0">
                  <Text
                    class="text-xs font-medium text-ink-secondary tabular-nums"
                    testID="tables-agg-count"
                  >
                    {t("tables.agg.totalRows", { count: visibleRecords().length })}
                  </Text>
                  <Each of={columnAggregations()} key={(agg) => agg.fieldKey}>
                    {(agg) => (
                      <Text
                        class="text-xs text-ink-secondary tabular-nums truncate"
                        testID={`tables-agg-col-${agg().fieldKey}`}
                      >
                        {agg().kind === "number"
                          ? t("tables.agg.sumAvg", {
                              name: agg().fieldName,
                              sum: formatAggNumber(
                                (agg() as Extract<ColumnAggregationSummary, { kind: "number" }>).sum,
                              ),
                              avg: formatAggNumber(
                                (agg() as Extract<ColumnAggregationSummary, { kind: "number" }>).avg,
                              ),
                            })
                          : t("tables.agg.checked", {
                              name: agg().fieldName,
                              checked: (
                                agg() as Extract<ColumnAggregationSummary, { kind: "boolean" }>
                              ).checked,
                              total: (
                                agg() as Extract<ColumnAggregationSummary, { kind: "boolean" }>
                              ).total,
                            })}
                      </Text>
                    )}
                  </Each>
                </View>

                <If when={visibleRecords().length > 0 && selectedRowIndex() === null}>
                  <ToneButton
                    label={t("common.edit")}
                    variant="ghost"
                    size="sm"
                    testID="tables-quick-inline-btn"
                    onPress={() => selectGridRowForEdit(0)}
                  />
                </If>
              </View>
            </View>
          </If>

          {/* View 2: Kanban Board with real status movement */}
          <If when={viewMode() === "kanban"}>
            <Scroll
              class="flex-1"
              contentClass="p-5 flex-row gap-4 items-start"
              testID="tables-kanban-view"
            >
              <Each of={kanbanGroups().columns} key={(col) => col.key}>
                {(col) => (
                  <View style={G2} class="rounded-[16px] bg-surface p-2 gap-2 w-[264px]">
                    <View class="flex-row items-center justify-between px-1.5 pt-1">
                      <Text class="text-sm font-medium text-foreground">{col().label}</Text>
                      <ToneBadge label={`${col().records.length}`} tone="neutral" />
                    </View>
                    <View class="gap-2">
                      <If
                        when={col().records.length > 0}
                        else={
                          <View class="py-3 items-center">
                            <Text class="text-xs text-ink-tertiary">{t("common.empty")}</Text>
                          </View>
                        }
                      >
                        <Each of={col().records} key={(r) => r.id}>
                          {(rec) => (
                            <View style={G2} class="rounded-[8px] bg-background p-2.5 gap-2">
                              <Button
                                testID={`tables-kanban-card-${rec().id}`}
                                accessibilityLabel={t("tables.openRecordA11y", {
                                  title: getRecordTitle(rec(), activeTable()?.fields ?? []),
                                })}
                                class="items-start gap-1 hover:opacity-85 transition-opacity duration-150"
                                onPress={() => openRowDrawer(rec())}
                              >
                                <Text class="text-sm font-medium text-foreground">
                                  {getRecordTitle(rec(), activeTable()?.fields ?? [])}
                                </Text>
                                <If when={Boolean(rec().body_markdown?.trim())}>
                                  <Text class="text-xs text-ink-secondary line-clamp-2">
                                    {stripMarkdownSummary(rec().body_markdown, 72)}
                                  </Text>
                                </If>
                              </Button>
                              <If when={(kanbanGroups().groupField?.options?.length ?? 0) > 1}>
                                <View class="flex-row flex-wrap gap-1 pt-1 border-t border-border">
                                  <Each
                                    of={(kanbanGroups().groupField?.options ?? []).filter(
                                      (opt) => opt !== col().label,
                                    )}
                                    key={(opt) => `${rec().id}:${opt}`}
                                  >
                                    {(opt) => (
                                      <Button
                                        testID={`tables-kanban-move-${rec().id}-${opt()}`}
                                        accessibilityLabel={t("tables.moveToA11y", { option: opt() })}
                                        style={MOTION.press}
                                        class="px-2 py-0.5 rounded-[6px] bg-tint-group hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
                                        onPress={() => void handleKanbanMoveStatus(rec(), opt())}
                                      >
                                        <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                                        <Text class="text-xs text-ink-secondary">{opt()}</Text>
                                      </Button>
                                    )}
                                  </Each>
                                </View>
                              </If>
                            </View>
                          )}
                        </Each>
                      </If>
                    </View>
                  </View>
                )}
              </Each>
            </Scroll>
          </If>

          {/* View 3: Notion-grade Gallery Cards with Soft Preview Header */}
          <If when={viewMode() === "gallery"}>
            <Scroll class="flex-1" contentClass="p-6" testID="tables-gallery-view">
              <View class="flex-row flex-wrap gap-4">
                <Each of={visibleRecords()} key={(r) => r.id}>
                  {(rec) => (
                    <Button
                      testID={`tables-gallery-card-${rec().id}`}
                      accessibilityLabel={t("tables.openRecordA11y", {
                        title: getRecordTitle(rec(), activeTable()?.fields ?? []),
                      })}
                      style={{ ...G2, ...MOTION.press }}
                      class="rounded-[12px] bg-panel border border-border overflow-hidden w-[272px] flex-col items-start hover:border-outline active:scale-[0.985] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => openRowDrawer(rec())}
                    >
                      {/* Soft Notion Gallery Preview Header (Markdown excerpt or subtle tonal backdrop) */}
                      <If
                        when={Boolean(rec().body_markdown?.trim())}
                        else={
                          <View
                            testID={`tables-gallery-preview-${rec().id}`}
                            style={{ backgroundImage: galleryCardBackdropForId(rec().id) }}
                            class="w-full h-[108px] border-b border-border items-center justify-center"
                          >
                            <ToneIcon name="file-text" size={20} class="tint-ink-tertiary" />
                          </View>
                        }
                      >
                        <View
                          testID={`tables-gallery-preview-${rec().id}`}
                          class="w-full h-[108px] bg-surface border-b border-border p-3.5 justify-start overflow-hidden"
                        >
                          <Text class="text-xs text-ink-secondary line-clamp-4">
                            {stripMarkdownSummary(rec().body_markdown, 140)}
                          </Text>
                        </View>
                      </If>

                      {/* Card Title + Property Rows */}
                      <View class="w-full px-3.5 py-3 gap-2">
                        <Text class="text-sm font-semibold text-foreground truncate">
                          {getRecordTitle(rec(), activeTable()?.fields ?? [])}
                        </Text>
                        <View class="gap-1 w-full">
                          <Each of={(activeTable()?.fields ?? []).slice(1, 4)} key={(f) => f.key}>
                            {(field) => (
                              <View class="flex-row items-center justify-between gap-2">
                                <Text class="text-xs text-ink-tertiary truncate">
                                  {field().name}
                                </Text>
                                <Text class="text-xs text-foreground tabular-nums truncate">
                                  {formatCellValue(field(), rec().cells[field().key]) || "—"}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </Button>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>

          {/* View 4: Calendar Timeline */}
          <If when={viewMode() === "calendar"}>
            <Scroll class="flex-1" contentClass="p-5 gap-4" testID="tables-calendar-view">
              <Each of={calendarGroups().groups} key={(g) => g.key}>
                {(group) => (
                  <View class="gap-2">
                    <View class="flex-row items-center gap-2">
                      <Text class="text-sm font-medium text-foreground tabular-nums">
                        {group().label}
                      </Text>
                      <ToneBadge label={`${group().records.length}`} tone="neutral" />
                    </View>
                    <View class="gap-1">
                      <Each of={group().records} key={(r) => r.id}>
                        {(rec) => (
                          <Button
                            testID={`tables-calendar-row-${rec().id}`}
                            accessibilityLabel={t("tables.openRecordA11y", {
                              title: getRecordTitle(rec(), activeTable()?.fields ?? []),
                            })}
                            style={MOTION.press}
                            class="rounded-[10px] bg-surface px-3.5 py-2.5 flex-row items-center justify-between gap-3 hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                            onPress={() => openRowDrawer(rec())}
                          >
                            <Text class="text-sm text-foreground flex-1 truncate">
                              {getRecordTitle(rec(), activeTable()?.fields ?? [])}
                            </Text>
                            <ToneIcon name="chevron-right" size={14} />
                          </Button>
                        )}
                      </Each>
                    </View>
                  </View>
                )}
              </Each>
            </Scroll>
          </If>

          {/* View 5: Table-Scoped Composable Bento Dashboard (ADR-0004 T10) */}
          <If when={viewMode() === "dashboard" && Boolean(activeTable())}>
            <TableDashboardView
              spaceId={activeSpaceId()}
              table={activeTable()!}
              tables={tables()}
              records={enrichedAllRecords()}
              fieldMetaByKey={fieldMetaByKey()}
              relatedRecordsByTable={relatedRecordsByTable()}
            />
          </If>
          </WorkspacePageChrome>
        </If>

        {/* W23: Row-as-Page 3-Mode Open Modal (Side Peek / Center Modal / Full Page) */}
        <RowAsPageModal
          open={Boolean(drawerRecord())}
          mode={rowPageMode()}
          spaceId={activeSpaceId()}
          table={activeTable()}
          record={drawerRecord()}
          draftCells={drawerDraftCells()}
          fieldMetaByKey={fieldMetaByKey()}
          siblingTables={tables().filter((tb) => tb.id !== activeTableId())}
          relatedRecordsByTable={relatedRecordsByTable()}
          spaceMembers={spaceMembers()}
          propertyOrder={propertyOrder()}
          saving={drawerSaving()}
          liveSyncing={drawerLiveSyncing()}
          editorSession={rowEditorSession}
          onModeChange={handleRowPageModeChange}
          onPropertyOrderChange={persistPropertyOrder}
          onEnsureRelatedRecords={ensureRelatedRecords}
          onClose={closeRowDrawer}
          onCellChange={handleDrawerLiveCellChange}
          onSave={() => void handleSaveRowDrawer()}
          onDelete={handleDeleteDrawerRecord}
          onCopyMarkdown={() => void handleCopyObsidianProjection()}
          onOpenRelation={openRelationLink}
          onComposingChange={(comp) => drawerComposing.set(comp)}
        />
      </View>

      {/* W22: Delete Column Confirmation Dialog */}
      <ToneDialog
        open={Boolean(deleteFieldTarget())}
        role="alertdialog"
        title={tablesGridCopy().deleteColumnTitle}
        description={
          deleteFieldTarget()
            ? `${deleteFieldTarget()!.name}: ${tablesGridCopy().deleteColumnDesc}`
            : tablesGridCopy().deleteColumnDesc
        }
        testID="tables-delete-field-dialog"
        onClose={() => deleteFieldTarget.set(null)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => deleteFieldTarget.set(null)}
            />
            <ToneButton
              label={tablesGridCopy().confirmDeleteColumn}
              variant="danger"
              busy={deletingField()}
              testID="tables-confirm-delete-field"
              onPress={() => void handleConfirmDeleteField()}
            />
          </View>
        }
      />

      {/* Create Table Dialog */}
      <ToneDialog
        open={createTableOpen()}
        title={t("tables.newTable")}
        testID="tables-create-table-dialog"
        onClose={() => createTableOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => createTableOpen.set(false)} />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={creatingTable()}
              testID="tables-confirm-create-table"
              onPress={() => void handleCreateTable()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.tableNameLabel")}
          value={createTableName()}
          placeholder={t("tables.tableNamePlaceholder")}
          error={createTableError()}
          autoFocus={true}
          testID="tables-create-table-input"
          onChange={(v) => {
            createTableName.set(v);
            if (createTableError()) createTableError.set(null);
          }}
          onSubmit={() => void handleCreateTable()}
        />
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">{t("tables.template")}</Text>
          <View class="flex-row gap-2">
            <Each
              of={getTableStarterPresets() as unknown as TableStarterPreset[]}
              key={(p) => p.key}
            >
              {(preset) => (
                <ToneButton
                  label={preset().label}
                  variant="secondary"
                  size="sm"
                  selected={createTablePreset() === preset().key}
                  onPress={() => createTablePreset.set(preset().key)}
                />
              )}
            </Each>
          </View>
        </View>
      </ToneDialog>

      {/* Manage / Add / Rename Field Dialog */}
      <ToneDialog
        open={fieldDialogOpen()}
        title={editingFieldId() ? t("tables.editField") : t("tables.manageFields")}
        testID="tables-fields-dialog"
        onClose={() => {
          editingFieldId.set(null);
          fieldDialogOpen.set(false);
        }}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.close")}
              variant="ghost"
              onPress={() => {
                editingFieldId.set(null);
                fieldDialogOpen.set(false);
              }}
            />
            <ToneButton
              label={editingFieldId() ? t("tables.saveField") : t("tables.addField")}
              variant="primary"
              busy={savingField()}
              testID="tables-confirm-add-field"
              onPress={() => void handleSaveField()}
            />
          </View>
        }
      >
        <If when={(activeTable()?.fields.length ?? 0) > 0}>
          <View class="gap-1">
            <Each of={activeTable()?.fields ?? []} key={(f) => f.key}>
              {(field) => (
                <View style={G2} class="flex-row items-center justify-between px-2.5 py-1.5 rounded-[8px] bg-surface">
                  <Text class="text-sm text-foreground">{field().name}</Text>
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-xs text-ink-tertiary">{field().type}</Text>
                    <If when={Boolean(field().id)}>
                      <ToneButton
                        label={t("common.rename")}
                        variant="ghost"
                        size="sm"
                        onPress={() => {
                          editingFieldId.set(field().id ?? null);
                          newFieldName.set(field().name);
                          newFieldType.set(field().type);
                          newFieldOptions.set((field().options ?? []).join(", "));
                          newFieldRelationTarget.set(field().relation_target ?? "");
                        }}
                      />
                      <ToneButton
                        label={t("common.delete")}
                        variant="ghost"
                        size="sm"
                        onPress={() => void handleDeleteField(field())}
                      />
                    </If>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>

        <ToneInput
          label={editingFieldId() ? t("tables.fieldNameLabel") : t("tables.newFieldNameLabel")}
          value={newFieldName()}
          placeholder={t("tables.fieldNamePlaceholder")}
          error={fieldError()}
          testID="tables-new-field-input"
          onChange={(v) => {
            newFieldName.set(v);
            if (fieldError()) fieldError.set(null);
          }}
        />
        <View class="gap-1">
          <Text class="text-xs font-medium text-ink-secondary">{t("tables.fieldTypeLabel")}</Text>
          <StyledSelect
            items={fieldTypeItems()}
            value={newFieldType()}
            accessibilityLabel={t("tables.fieldTypeA11y")}
            onChange={(v) => {
              if (v) newFieldType.set(v as ExtendedFieldKind);
            }}
          />
        </View>
        <If when={newFieldType() === "select" || newFieldType() === "multi_select"}>
          <ToneInput
            label={t("tables.optionsLabel")}
            value={newFieldOptions()}
            placeholder={t("tables.optionsPlaceholder")}
            onChange={(v) => newFieldOptions.set(v)}
          />
        </If>
        <If when={newFieldType() === "date_range"}>
          <ToneButton
            label={
              newFieldReminderEnabled()
                ? resolvedBcp47().toLowerCase().startsWith("zh")
                  ? "已开启截止提醒"
                  : "Reminder enabled"
                : resolvedBcp47().toLowerCase().startsWith("zh")
                  ? "启用截止提醒"
                  : "Enable reminder"
            }
            variant="secondary"
            size="sm"
            selected={newFieldReminderEnabled()}
            onPress={() => newFieldReminderEnabled.update((v) => !v)}
          />
        </If>
        <If when={newFieldType() === "member"}>
          <ToneButton
            label={
              newFieldAllowMultipleMembers()
                ? resolvedBcp47().toLowerCase().startsWith("zh")
                  ? "允许多名成员"
                  : "Multiple members allowed"
                : resolvedBcp47().toLowerCase().startsWith("zh")
                  ? "单选成员"
                  : "Single member"
            }
            variant="secondary"
            size="sm"
            selected={newFieldAllowMultipleMembers()}
            onPress={() => newFieldAllowMultipleMembers.update((v) => !v)}
          />
        </If>
        <If when={newFieldType() === "relation"}>
          <View class="gap-1">
            <If when={tables().filter((tb) => tb.id !== activeTableId()).length > 0}>
              <StyledSelect
                items={[
                  { value: "", title: t("tables.relationTargetLabel") },
                  ...tables()
                    .filter((tb) => tb.id !== activeTableId())
                    .map((tb) => ({ value: tb.id, title: tb.name })),
                ]}
                value={newFieldRelationTarget()}
                accessibilityLabel={t("tables.relationTargetLabel")}
                onChange={(v) => newFieldRelationTarget.set(v ?? "")}
              />
            </If>
            <ToneInput
              label={t("tables.relationTargetLabel")}
              value={newFieldRelationTarget()}
              placeholder={t("tables.relationTargetPlaceholder")}
              testID="tables-relation-target-input"
              onChange={(v) => newFieldRelationTarget.set(v)}
            />
          </View>
        </If>
        <If when={newFieldType() === "rollup"}>
          <View class="gap-2" testID="tables-rollup-config">
            <StyledSelect
              items={[
                {
                  value: "",
                  title: resolvedBcp47().toLowerCase().startsWith("zh")
                    ? "选择关联字段…"
                    : "Select relation field…",
                },
                ...(activeTable()?.fields ?? [])
                  .filter(
                    (f) => resolveExtendedFieldKind(f, fieldMetaByKey()[f.key]) === "relation",
                  )
                  .map((f) => ({ value: f.key, title: f.name })),
              ]}
              value={newFieldRollupRelationKey()}
              accessibilityLabel="Rollup relation field"
              onChange={(v) => newFieldRollupRelationKey.set(v ?? "")}
            />
            <StyledSelect
              items={[
                { value: "count", title: "COUNT" },
                { value: "sum", title: "SUM" },
                { value: "avg", title: "AVG" },
                { value: "min", title: "MIN" },
                { value: "max", title: "MAX" },
              ]}
              value={newFieldRollupOp()}
              accessibilityLabel="Rollup op"
              onChange={(v) => {
                if (v) newFieldRollupOp.set(v as RollupAggregateOp);
              }}
            />
            <If when={newFieldRollupOp() !== "count"}>
              <ToneInput
                label={
                  resolvedBcp47().toLowerCase().startsWith("zh")
                    ? "目标数值字段 Key"
                    : "Target numeric field key"
                }
                value={newFieldRollupTargetKey()}
                placeholder="amount"
                onChange={(v) => newFieldRollupTargetKey.set(v)}
              />
            </If>
          </View>
        </If>
        <If when={newFieldType() === "formula"}>
          <View class="gap-1.5" testID="tables-formula-config">
            <ToneInput
              label={
                resolvedBcp47().toLowerCase().startsWith("zh")
                  ? "公式表达式"
                  : "Formula expression"
              }
              value={newFieldFormulaExpr()}
              placeholder='ROUND({points} * 2, 1)  /  IF({done}, "OK", "Open")'
              testID="tables-formula-expr-input"
              onChange={(v) => newFieldFormulaExpr.set(v)}
            />
            <If when={Boolean(newFieldFormulaExpr().trim() && records()[0] && activeTable())}>
              <Text class="text-xs text-ink-secondary tabular-nums" testID="tables-formula-preview">
                {`${resolvedBcp47().toLowerCase().startsWith("zh") ? "首行预览：" : "Preview: "}${
                  evaluateFormulaExpression(
                    newFieldFormulaExpr(),
                    records()[0]!,
                    activeTable()!.fields,
                  ).display
                }`}
              </Text>
            </If>
          </View>
        </If>
      </ToneDialog>

      {/* New Record Dialog */}
      <ToneDialog
        open={createRecOpen()}
        title={t("tables.newRecord")}
        testID="tables-create-record-dialog"
        onClose={() => createRecOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={() => createRecOpen.set(false)} />
            <ToneButton
              label={t("common.add")}
              variant="primary"
              busy={creatingRec()}
              testID="tables-confirm-create-record"
              onPress={() => void handleCreateRecord()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.recordTitleLabel")}
          value={createRecTitle()}
          placeholder={t("tables.recordTitlePlaceholder")}
          error={createRecError()}
          autoFocus={true}
          testID="tables-create-title-input"
          onChange={(v) => {
            createRecTitle.set(v);
            if (createRecError()) createRecError.set(null);
          }}
          onSubmit={() => void handleCreateRecord()}
        />
        <ToneInput
          label={t("tables.groupOptional")}
          value={createRecStatus()}
          placeholder={t("tables.groupPlaceholder")}
          testID="tables-create-status-input"
          onChange={(v) => createRecStatus.set(v)}
        />
      </ToneDialog>

      {/* Rename Table Dialog */}
      <ToneDialog
        open={renameTableOpen()}
        title={t("tables.renameTable")}
        testID="tables-rename-table-dialog"
        onClose={() => renameTableOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => renameTableOpen.set(false)}
            />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={renamingTable()}
              testID="tables-confirm-rename-table"
              onPress={() => void handleRenameTable()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.tableNameLabel")}
          value={renameTableName()}
          placeholder={t("tables.tableNamePlaceholder")}
          error={renameTableError()}
          autoFocus={true}
          testID="tables-rename-table-input"
          onChange={(v) => {
            renameTableName.set(v);
            if (renameTableError()) renameTableError.set(null);
          }}
          onSubmit={() => void handleRenameTable()}
        />
      </ToneDialog>

      {/* Save Named View Dialog */}
      <ToneDialog
        open={saveViewDialogOpen()}
        title={t("tables.savedViews.dialogTitle")}
        testID="tables-save-view-dialog"
        onClose={() => saveViewDialogOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => saveViewDialogOpen.set(false)}
            />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              testID="tables-confirm-save-view"
              onPress={handleConfirmSaveView}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.savedViews.nameLabel")}
          value={saveViewName()}
          placeholder={t("tables.savedViews.namePlaceholder")}
          error={saveViewError()}
          autoFocus={true}
          testID="tables-save-view-name-input"
          onChange={(v) => {
            saveViewName.set(v);
            if (saveViewError()) saveViewError.set(null);
          }}
          onSubmit={handleConfirmSaveView}
        />
      </ToneDialog>

      {/* Delete Table Confirmation Dialog */}
      <ToneDialog
        open={Boolean(deleteTableTarget())}
        role="alertdialog"
        title={t("tables.deleteTableTitle")}
        description={t("tables.deleteTableDesc", { name: deleteTableTarget()?.name ?? "" })}
        testID="tables-delete-table-dialog"
        onClose={() => deleteTableTarget.set(null)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => deleteTableTarget.set(null)}
            />
            <ToneButton
              label={t("tables.confirmDeleteTable")}
              variant="danger"
              busy={deletingTable()}
              testID="tables-confirm-delete-table"
              onPress={() => void handleDeleteTable()}
            />
          </View>
        }
      />
    </View>
  );
}

export function TablesView(): JSX.Element {
  return <TableCanvas />;
}
