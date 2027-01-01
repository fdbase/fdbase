/**
 * TablesView — Modular `core.tables` 5-View Data Workbench
 * (Grid / Kanban / Gallery / Calendar / Dashboard) with Row-as-Page 3-Mode Viewer.
 *
 * All view renderers, in-cell popovers, modals, cross-platform wire contracts, and
 * cached formula/rollup evaluation live in cohesive modules under `./tables/`.
 */
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  type JSX,
  type KeyEvent,
  Scroll,
  signal,
  Storage,
  Text,
  View,
} from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  type DataTableColumn,
  type DataTableRef,
  type DataTableSelection,
  type DataTableSort,
  type DataTableSortDirection,
  type RichEditorSession,
  RichLink,
  StarterKit,
  TaskList,
} from "nsh/base";
import { ApiError, apiClient } from "../lib/api";
import { resolvedBcp47, resolvedLocale, t } from "../lib/i18n";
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
  TableCellValue,
  TableField,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../lib/types";
import {
  animateLayout,
  MOTION,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../ui";
import { chromeCopy } from "./workspace/chrome/chromeI18n";
import {
  type ChromeBreadcrumb,
  type PageChromeMeta,
  WorkspacePageChrome,
} from "./workspace/chrome/WorkspacePageChrome";
import {
  applyAdvancedTableQuery,
  buildRecordMarkdownProjection,
  getRecordTitle,
  getTableStarterPresets,
  parseTargetUri,
  type RelationLinkItem,
  slugifyFieldKey,
  type TableFilterGroup,
  type TableGroupByConfig,
  type TableSortRule,
  type TableStarterPreset,
} from "./workspace/workspaceData";
import { RowAsPageModal } from "./tables/RowAsPageModal";
import { TableCalendarView } from "./tables/TableCalendarView";
import { HiddenColumnsPopover } from "./tables/TableColumnHeaderMenu";
import {
  buildCanonicalSelectOptionsJson,
  buildFieldOptionsJson,
  deterministicOptionTone,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  type ExtendedTableSavedView,
  extractExtendedFieldMetaFromOptions,
  extractSelectOptions,
  formatStrongCellValue,
  isReadOnlyFieldKind,
  normalizeSavedView,
  recordsToCsv,
  resolveExtendedFieldKind,
  type RollupAggregateOp,
  sanitizePartialRecordPatch,
  type SelectOptionItem,
  type SpaceMemberOption,
  toServerCompatibleFieldType,
} from "./tables/tableContract";
import { TableDashboardView } from "./tables/TableDashboardView";
import { groupRecordsByConfig, TableFilterSortBar } from "./tables/TableFilterSortBar";
import {
  computeTableDerivedBatch,
  type TableDerivedBatchResult,
} from "./tables/tableFormulaEngine";
import { TableGalleryView } from "./tables/TableGalleryView";
import {
  computeTsvPastePatches,
  type GridCellRange,
  parseTsvClipboard,
  serializeCellsToTsv,
} from "./tables/TableGridCellEditor";
import {
  applyFrozenColumnOrder,
  buildInlineNewRowCells,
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
  toggleColumnVisibility,
  toggleFrozenColumn,
} from "./tables/tableGridHelpers";
import { TableGridView } from "./tables/TableGridView";
import { TableKanbanView } from "./tables/TableKanbanView";
import { TableModals } from "./tables/TableModals";

const PAGE_SIZE = 100;

interface TableSessionCacheEntry {
  schema?: TableSchema;
  records: TableRecord[];
  total: number;
  fieldMeta: Record<string, ExtendedFieldMeta>;
}

/** Module-level cache so switching between pages and tables in WorkspaceView restores state instantaneously. */
const tableSessionCache = new Map<string, TableSessionCacheEntry>();

function tableCacheKey(spaceId: string, tableId: string): string {
  return `${spaceId}:${tableId}`;
}

function dashboardViewLabel(): string {
  const translated = (t as (key: string) => string)("tables.view.dashboard");
  if (translated && translated !== "tables.view.dashboard") return translated;
  return resolvedBcp47().toLowerCase().startsWith("zh") ? "仪表盘" : "Dashboard";
}

const viewSegments = (): readonly ToneSegmentedItem<TableViewMode>[] => [
  { value: "grid", label: t("tables.view.grid"), testID: "tables-view-tab-grid" },
  { value: "kanban", label: t("tables.view.kanban"), testID: "tables-view-tab-kanban" },
  { value: "gallery", label: t("tables.view.gallery"), testID: "tables-view-tab-gallery" },
  { value: "calendar", label: t("tables.view.calendar"), testID: "tables-view-tab-calendar" },
  { value: "dashboard", label: dashboardViewLabel(), testID: "tables-view-tab-dashboard" },
];

function fieldMetaStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.fieldMeta.${spaceId}.${tableId}`;
}

function savedViewsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.savedViews.${spaceId}.${tableId}`;
}

function tableChromeStorageKey(tableId: string): string {
  return `fdbase.table.chrome.${tableId}`;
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
  nodeMeta?: PageChromeMeta | null;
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

export function TableCanvas(props: TableCanvasProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";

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
  let dataTableRef: DataTableRef | null = null;
  let liveSyncTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingLiveSync: {
    tableId: string;
    recordId: string;
    cells: TableRecord["cells"];
    expectedVersion?: number;
  } | null = null;
  let drawerInitialCells: TableRecord["cells"] = {};
  let drawerInitialBody = "";
  let tableLoadSeq = 0;
  let spaceLoadSeq = 0;
  const recordPatchSeq = new Map<string, number>();
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const resizeDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const relatedLoadingIds = new Set<string>();

  cleanup(() => {
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
    for (const timer of resizeDebounceTimers.values()) clearTimeout(timer);
    resizeDebounceTimers.clear();
    rowEditorSession.dispose();
  });

  const activeTable = computed<TableSchema | null>(() => {
    const id = activeTableId();
    if (!id) return null;
    return tables().find((tb) => tb.id === id) ?? null;
  });

  const siblingTables = computed<TableSchema[]>(() => {
    const id = activeTableId();
    return tables().filter((tb) => tb.id !== id);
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

  const writeSessionCache = (spaceId: string, tableId: string, patch: Partial<TableSessionCacheEntry>) => {
    const key = tableCacheKey(spaceId, tableId);
    const prev = tableSessionCache.get(key) ?? { records: [], total: 0, fieldMeta: {} };
    tableSessionCache.set(key, { ...prev, ...patch });
  };

  /* ── Local Storage Preferences (non-API UI prefs) ──────────────────── */

  const safeStorageSet = (key: string, value: string) => {
    try {
      void Storage.setItem(key, value).catch(() => {
        // Storage unavailable in restricted sandbox
      });
    } catch {
      // ignore
    }
  };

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
      // ignore local storage error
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
      safeStorageSet(
        tableChromeStorageKey(tid),
        JSON.stringify({
          icon: nextIcon,
          coverUrl: nextCoverUrl,
          coverPosition: nextCoverPos,
          isPinned: nextPinned,
        }),
      );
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
      if (activeTableId() !== tableId) return;
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          localViews = parsed
            .map((item, idx) => normalizeSavedView(item, idx))
            .filter((v): v is ExtendedTableSavedView => Boolean(v));
        }
      }
    } catch {
      localViews = [];
    }

    if (activeTableId() !== tableId) return;
    if (Array.isArray(serverViews) && serverViews.length > 0) {
      const localById = new Map(localViews.map((v) => [v.id, v]));
      const merged: ExtendedTableSavedView[] = serverViews.map((sv, idx) => {
        const norm = normalizeSavedView(sv, idx);
        const local = localById.get(sv.id);
        return {
          ...(norm ?? sv),
          filter_group: norm?.filter_group ?? local?.filter_group ?? null,
          sorts: norm?.sorts && norm.sorts.length > 0 ? norm.sorts : (local?.sorts ?? []),
          group_by: norm?.group_by ?? local?.group_by ?? null,
          frozen_columns: norm?.frozen_columns ?? local?.frozen_columns,
          hidden_columns: norm?.hidden_columns ?? local?.hidden_columns,
          kanban_group_by: norm?.kanban_group_by ?? local?.kanban_group_by,
          calendar_date_field: norm?.calendar_date_field ?? local?.calendar_date_field,
        };
      });
      savedViews.set(merged);
      safeStorageSet(savedViewsStorageKey(spaceId, tableId), JSON.stringify(merged));
      return;
    }
    savedViews.set(localViews);
  };

  const persistSavedViews = async (
    spaceId: string,
    tableId: string,
    next: ExtendedTableSavedView[],
  ) => {
    const prev = savedViews();
    savedViews.set(next);
    tables.update((list) =>
      list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: next } : tbl)),
    );
    safeStorageSet(savedViewsStorageKey(spaceId, tableId), JSON.stringify(next));
    try {
      await apiClient.saveTableViews(tableId, next);
    } catch (err) {
      const isServerReject =
        err instanceof ApiError &&
        err.status !== 404 &&
        err.status !== 405 &&
        err.status !== 501;
      if (isServerReject) {
        savedViews.set(prev);
        tables.update((list) =>
          list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: prev } : tbl)),
        );
        pushToast({
          title: err.message || t("common.updateFailed"),
          severity: "danger",
        });
      }
    }
  };

  /** Hydrates extended field meta directly from `detail.fields` (ZERO redundant second GET /tables/{id}!). */
  const hydrateFieldMetaFromFields = async (
    spaceId: string,
    tableId: string,
    fields: readonly TableField[],
  ) => {
    const merged: Record<string, ExtendedFieldMeta> = {};
    try {
      const raw = await Storage.getItem(fieldMetaStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, ExtendedFieldMeta>;
        if (parsed && typeof parsed === "object") Object.assign(merged, parsed);
      }
    } catch {
      // ignore local storage error
    }
    for (const f of fields) {
      const extracted = extractExtendedFieldMetaFromOptions(f.options_json);
      if (extracted) {
        merged[f.key] = { ...(merged[f.key] ?? {}), ...extracted };
        if (extracted.relationTarget) {
          ensureRelatedRecords(extracted.relationTarget);
        }
      } else if (f.relation_target) {
        ensureRelatedRecords(f.relation_target);
      }
    }
    if (activeTableId() === tableId) {
      fieldMetaByKey.set(merged);
      writeSessionCache(spaceId, tableId, { fieldMeta: merged });
    }
  };

  const persistFieldMeta = (
    spaceId: string,
    tableId: string,
    nextMap: Record<string, ExtendedFieldMeta>,
  ) => {
    fieldMetaByKey.set(nextMap);
    writeSessionCache(spaceId, tableId, { fieldMeta: nextMap });
    safeStorageSet(fieldMetaStorageKey(spaceId, tableId), JSON.stringify(nextMap));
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
      // Fallback to signed-in user when space members endpoint is unavailable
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
    if (relatedRecordsByTable()[targetTableId] || relatedLoadingIds.has(targetTableId)) return;
    relatedLoadingIds.add(targetTableId);

    const existingSchema = tables().find((tb) => tb.id === targetTableId);
    const schemaPromise =
      existingSchema && existingSchema.fields.length === 0
        ? apiClient.getTable(targetTableId).then((detail) => {
            tables.update((list) => list.map((tb) => (tb.id === detail.id ? detail : tb)));
          })
        : Promise.resolve();

    void Promise.all([
      schemaPromise,
      apiClient.listTableRecords(targetTableId, { limit: PAGE_SIZE, offset: 0 }).then((res) => {
        relatedRecordsByTable.update((prev) => ({
          ...prev,
          [targetTableId]: res.records ?? [],
        }));
      }),
    ])
      .catch((err) => {
        const status = err instanceof ApiError ? err.status : undefined;
        if (status !== 404) {
          pushToast({
            title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
            severity: "danger",
          });
        }
      })
      .finally(() => {
        relatedLoadingIds.delete(targetTableId);
      });
  };

  const loadFrozenColumnsForTable = async (spaceId: string, tableId: string) => {
    try {
      const raw = await Storage.getItem(frozenColumnsStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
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
    if (tbl) safeStorageSet(frozenColumnsStorageKey(activeSpaceId(), tbl.id), JSON.stringify(next));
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
    if (tbl) safeStorageSet(propertyOrderStorageKey(activeSpaceId(), tbl.id), JSON.stringify(next));
  };

  const loadHiddenColumnsForTable = async (spaceId: string, tableId: string, fields: TableField[]) => {
    try {
      const raw = await Storage.getItem(hiddenColumnsStorageKey(spaceId, tableId));
      if (activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      hiddenColumnKeys.set(
        Array.isArray(parsed)
          ? sanitizeHiddenColumnKeys(
              fields,
              parsed.filter((k): k is string => typeof k === "string"),
            )
          : [],
      );
    } catch {
      hiddenColumnKeys.set([]);
    }
  };

  const persistHiddenColumns = (next: string[]) => {
    const tbl = activeTable();
    const sanitized = tbl ? sanitizeHiddenColumnKeys(tbl.fields, next) : [];
    hiddenColumnKeys.set(sanitized);
    if (tbl) {
      safeStorageSet(hiddenColumnsStorageKey(activeSpaceId(), tbl.id), JSON.stringify(sanitized));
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
    safeStorageSet(rowPageModeStorageKey(activeSpaceId()), nextMode);
  };

  /* ── Single-Shot Detail + Paginated Records Loader (Stale-Switch Guarded) */

  const loadRecordsForTable = async (tableId: string, serverViews?: TableSavedView[]) => {
    const seq = ++tableLoadSeq;
    const spaceId = activeSpaceId();
    const cached = tableSessionCache.get(tableCacheKey(spaceId, tableId));

    if (cached) {
      if (cached.schema) {
        tables.update((list) =>
          list.map((tb) => (tb.id === tableId ? cached.schema! : tb)),
        );
      }
      records.set(cached.records);
      recordsTotal.set(cached.total);
      fieldMetaByKey.set(cached.fieldMeta);
    } else {
      loading.set(true);
    }

    tableSelection.set(null);
    selectedRowIndex.set(null);
    inlineBarOpen.set(false);
    focusedCell.set(null);
    selectionRange.set(null);
    editingCell.set(null);
    editSeedText.set(null);

    void loadFrozenColumnsForTable(spaceId, tableId);
    void loadPropertyOrderForTable(spaceId, tableId);
    void loadLocalTableChrome(tableId);

    try {
      // Single GET /tables/{id} + paginated GET /tables/{id}/records?limit=100&offset=0 in parallel
      const [detailRes, recsRes] = await Promise.all([
        apiClient.getTable(tableId).catch((err) => {
          const existing = tables().find((tb) => tb.id === tableId);
          if (existing && existing.fields.length > 0) return existing;
          throw err;
        }),
        apiClient.listTableRecords(tableId, { limit: PAGE_SIZE, offset: 0 }),
      ]);

      // Guard against stale async completion after switching tables
      if (seq !== tableLoadSeq || activeTableId() !== tableId) return;

      tables.update((list) =>
        list.some((tb) => tb.id === detailRes.id)
          ? list.map((tb) => (tb.id === detailRes.id ? detailRes : tb))
          : [detailRes, ...list],
      );
      inlineFieldKey.set(detailRes.fields[0]?.key ?? "");

      const nextRecords = recsRes.records ?? [];
      const nextTotal = typeof recsRes.total === "number" ? recsRes.total : nextRecords.length;
      records.set(nextRecords);
      recordsTotal.set(nextTotal);
      writeSessionCache(spaceId, tableId, {
        schema: detailRes,
        records: nextRecords,
        total: nextTotal,
      });

      void loadSavedViewsForTable(spaceId, tableId, detailRes.views ?? serverViews);
      void hydrateFieldMetaFromFields(spaceId, tableId, detailRes.fields);
      void loadHiddenColumnsForTable(spaceId, tableId, detailRes.fields);
    } catch (err) {
      if (seq !== tableLoadSeq || activeTableId() !== tableId) return;
      records.set([]);
      recordsTotal.set(0);
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    } finally {
      if (seq === tableLoadSeq && activeTableId() === tableId) {
        loading.set(false);
      }
    }
  };

  const handleLoadMoreRecords = async () => {
    const tbl = activeTable();
    if (!tbl || loadingMore()) return;
    const currentCount = records().length;
    if (currentCount >= recordsTotal()) return;
    const tableId = tbl.id;
    const seq = tableLoadSeq;
    loadingMore.set(true);
    try {
      const res = await apiClient.listTableRecords(tableId, {
        limit: PAGE_SIZE,
        offset: currentCount,
      });
      if (seq !== tableLoadSeq || activeTableId() !== tableId) return;
      const existingIds = new Set(records().map((r) => r.id));
      const appended = (res.records ?? []).filter((r) => !existingIds.has(r.id));
      const merged = [...records(), ...appended];
      const nextTotal = typeof res.total === "number" ? res.total : merged.length;
      records.set(merged);
      recordsTotal.set(nextTotal);
      writeSessionCache(activeSpaceId(), tableId, { records: merged, total: nextTotal });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    } finally {
      loadingMore.set(false);
    }
  };

  const loadTablesForSpace = async (spaceId: string) => {
    const seq = ++spaceLoadSeq;
    loading.set(true);
    let list: TableSchema[] = [];
    try {
      const res = await apiClient.listTables(spaceId);
      if (seq !== spaceLoadSeq) return;
      // Preserve already-fetched full schemas from cache so fields don't blank during refresh
      list = (res.tables ?? []).map((summary) => {
        const cached = tableSessionCache.get(tableCacheKey(spaceId, summary.id));
        return cached?.schema
          ? { ...summary, fields: cached.schema.fields }
          : summary;
      });
    } catch (err) {
      if (seq !== spaceLoadSeq) return;
      list = [];
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "加载失败" : "Load failed",
        severity: "danger",
      });
    }
    const propTableId = props.tableId ?? null;
    const routeTableId = activeRouteParams().tableId;
    const currentId = activeTableId();
    const chosen =
      (propTableId ? list.find((tb) => tb.id === propTableId) : null) ??
      (routeTableId ? list.find((tb) => tb.id === routeTableId) : null) ??
      (currentId ? list.find((tb) => tb.id === currentId) : null) ??
      list[0] ??
      null;
    if (chosen) {
      // Set activeTableId BEFORE tables.set(list) so the controlled `props.tableId` effect
      // does not fire a redundant second loadRecordsForTable(chosen.id).
      activeTableId.set(chosen.id);
      tables.set(list);
      viewMode.set(chosen.default_view ?? "grid");
      inlineFieldKey.set(chosen.fields[0]?.key ?? "");
      await loadRecordsForTable(chosen.id, chosen.views);
    } else {
      activeTableId.set(null);
      tables.set(list);
      records.set([]);
      recordsTotal.set(0);
      savedViews.set([]);
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void _tick;
    void Promise.resolve().then(() => {
      void loadRowPageMode(spaceId);
      void loadSpaceMembersForSpace(spaceId);
      void loadTablesForSpace(spaceId);
    });
  });

  effect(() => {
    const targetId = props.tableId ?? null;
    if (!targetId) return;
    if (activeTableId() === targetId) return;
    const matched = tables().find((tb) => tb.id === targetId);
    if (matched) {
      void Promise.resolve().then(() => {
        if (activeTableId() === targetId) return;
        selectTable(matched, false);
      });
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
    inlineBarOpen.set(false);
    inlineFieldKey.set(tbl.fields[0]?.key ?? "");
    filterFieldKey.set("__all__");
    filterValueRaw.set("");
    filterValueCommitted.set("");
    searchRaw.set("");
    searchCommitted.set("");
    advancedFilterGroup.set(null);
    advancedSorts.set([]);
    groupByConfig.set(null);
    kanbanGroupByField.set(null);
    calendarDateField.set(null);
    activeSavedViewId.set(null);
    if (notifyParent) props.onSelectTableId?.(tbl.id);
    void loadRecordsForTable(tbl.id, tbl.views);
  };

  /* ── Single-Pass Memoized Rollup + Formula Computation ─────────────── */

  const derivedBatch = computed<TableDerivedBatchResult>(() => {
    const tbl = activeTable();
    if (!tbl) return { enrichedRecords: [], computedCellMap: new Map() };
    return computeTableDerivedBatch(
      records(),
      tbl.fields,
      fieldMetaByKey(),
      relatedRecordsByTable(),
    );
  });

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
    return applyAdvancedTableQuery(derivedBatch().enrichedRecords, tbl.fields, {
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
    const members = spaceMembers();
    const computedMap = derivedBatch().computedCellMap;
    return visibleRecords().map((rec) => {
      const row: Record<string, string> = {};
      for (const field of fields) {
        const cached = computedMap.get(`${rec.id}:${field.key}`);
        if (cached) {
          row[field.key] = cached.display;
        } else {
          row[field.key] = formatStrongCellValue(field, rec.cells[field.key], {
            meta: metaMap[field.key],
            spaceMembers: members,
            relatedRecordsByTable: relMap,
          });
        }
      }
      return row;
    });
  });

  const activeInlineField = computed<TableField | null>(() => {
    const tbl = activeTable();
    if (!tbl || tbl.fields.length === 0) return null;
    const key = inlineFieldKey();
    return tbl.fields.find((f) => f.key === key) ?? tbl.fields[0] ?? null;
  });

  const hasMoreRecords = computed<boolean>(() => records().length < recordsTotal());

  /* ── Record Patching with Sequence Tracking & Optimistic Locking ───── */

  const patchRecordSafely = async (
    tableId: string,
    recordId: string,
    payload: {
      cells?: TableRecord["cells"];
      body_markdown?: string;
      expected_version?: number;
    },
    rollbackSnapshot?: TableRecord,
  ): Promise<TableRecord | null> => {
    const seq = (recordPatchSeq.get(recordId) ?? 0) + 1;
    recordPatchSeq.set(recordId, seq);

    // Defensively strip read-only computed (`formula`/`rollup`) keys from every PATCH payload.
    const targetTable = tables().find((tb) => tb.id === tableId) ?? activeTable();
    const sanitizedPayload = {
      ...payload,
      cells: sanitizePartialRecordPatch(
        payload.cells,
        targetTable?.fields ?? [],
        tableId === activeTableId() ? fieldMetaByKey() : undefined,
      ),
    };

    try {
      const updated = await apiClient.updateTableRecord(tableId, recordId, sanitizedPayload);
      // Ignore stale responses if a newer mutation for this record was dispatched
      if (recordPatchSeq.get(recordId) !== seq) return updated;
      if (activeTableId() === tableId) {
        records.update((list) => list.map((r) => (r.id === updated.id ? updated : r)));
        writeSessionCache(activeSpaceId(), tableId, { records: records() });
      }
      if (drawerRecord()?.id === updated.id) {
        drawerRecord.set(updated);
      }
      return updated;
    } catch (err) {
      if (recordPatchSeq.get(recordId) === seq && rollbackSnapshot && activeTableId() === tableId) {
        records.update((list) =>
          list.map((r) => (r.id === rollbackSnapshot.id ? rollbackSnapshot : r)),
        );
        if (drawerRecord()?.id === rollbackSnapshot.id) {
          drawerRecord.set(rollbackSnapshot);
          drawerDraftCells.set({ ...rollbackSnapshot.cells });
        }
      }
      const isConflict = err instanceof ApiError && err.status === 409;
      pushToast({
        title: isConflict
          ? zh()
            ? "记录已被其他人更新（版本冲突），已刷新最新数据"
            : "Record was modified elsewhere (version conflict); refreshed latest"
          : err instanceof Error
            ? err.message
            : t("common.updateFailed"),
        severity: "danger",
      });
      if (isConflict && activeTableId() === tableId) {
        void loadRecordsForTable(tableId);
      }
      return null;
    }
  };

  /* ── Dynamic Option Creation (`PATCH /fields/{id}` before record save) */

  const handleEnsureFieldOption = async (
    field: TableField,
    optionLabel: string,
  ): Promise<boolean> => {
    const tbl = activeTable();
    const label = optionLabel.trim();
    if (!tbl || !field.id || !label) return true;

    const existingItems = extractSelectOptions(field.options_json);
    const mergedLabels = new Set(existingItems.map((i) => i.label));
    for (const opt of field.options ?? []) {
      if (!mergedLabels.has(opt)) {
        existingItems.push({ label: opt, color: deterministicOptionTone(opt).canonicalColor });
        mergedLabels.add(opt);
      }
    }
    if (mergedLabels.has(label)) return true;

    const nextItems: SelectOptionItem[] = [
      ...existingItems,
      { label, color: deterministicOptionTone(label).canonicalColor },
    ];
    const nextOptionsJson = buildCanonicalSelectOptionsJson(nextItems, field.options_json);

    try {
      const updatedField = await apiClient.updateTableField(tbl.id, field.id, {
        options_json: nextOptionsJson,
      });
      tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id
            ? { ...tb, fields: tb.fields.map((f) => (f.id === updatedField.id ? updatedField : f)) }
            : tb,
        ),
      );
      const extracted = extractExtendedFieldMetaFromOptions(updatedField.options_json);
      if (extracted) {
        persistFieldMeta(activeSpaceId(), tbl.id, {
          ...fieldMetaByKey(),
          [updatedField.key]: { ...(fieldMetaByKey()[updatedField.key] ?? {}), ...extracted },
        });
      }
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.saveFieldFailed"),
        severity: "danger",
      });
      return false;
    }
  };

  /* ── Row-as-Page Drawer Lifecycle (Zero Data Loss on Close/Escape) ─── */

  const openRowDrawer = (record: TableRecord) => {
    editingCell.set(null);
    editSeedText.set(null);
    pendingLiveSync = null;
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    drawerRecord.set(record);
    drawerDraftCells.set({ ...record.cells });
    drawerInitialCells = { ...record.cells };
    drawerInitialBody = record.body_markdown ?? "";
    rowEditorSession.setContent(drawerInitialBody, "markdown");
  };

  const flushPendingDrawerChanges = () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    const pending = pendingLiveSync;
    pendingLiveSync = null;

    if (!tbl || !rec) return;
    const currentBody = rowEditorSession.getMarkdown();
    const bodyDirty = currentBody !== drawerInitialBody;
    const dirtyCells = pending
      ? pending.cells
      : sanitizePartialRecordPatch(drawerDraftCells(), tbl.fields, fieldMetaByKey(), drawerInitialCells);
    if (Object.keys(dirtyCells).length === 0 && !bodyDirty) return;

    const targetTableId = pending?.tableId ?? tbl.id;
    const targetRecId = pending?.recordId ?? rec.id;
    const expectedVersion = pending?.expectedVersion ?? rec.version;

    // Optimistically reflect body_markdown locally too
    if (bodyDirty && activeTableId() === targetTableId) {
      const optimisticCells = { ...drawerDraftCells() };
      records.update((list) =>
        list.map((r) => (r.id === targetRecId ? { ...r, cells: optimisticCells, body_markdown: currentBody } : r)),
      );
    }

    drawerLiveSyncing.set(true);
    void patchRecordSafely(
      targetTableId,
      targetRecId,
      {
        cells: dirtyCells,
        ...(bodyDirty ? { body_markdown: currentBody } : {}),
        ...(typeof expectedVersion === "number" ? { expected_version: expectedVersion } : {}),
      },
      rec,
    ).finally(() => {
      drawerLiveSyncing.set(false);
    });
  };

  const closeRowDrawer = () => {
    flushPendingDrawerChanges();
    drawerRecord.set(null);
  };

  const handleDrawerLiveCellChange = (fieldKey: string, val: TableCellValue) => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec) return;

    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells: TableRecord["cells"] = {
      ...drawerDraftCells(),
      [fieldKey]: val as TableRecord["cells"][string],
    };
    drawerDraftCells.set(nextCells);
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    drawerRecord.set({ ...rec, cells: nextCells });

    if (liveSyncTimer) clearTimeout(liveSyncTimer);
    drawerLiveSyncing.set(true);
    const prevPendingForRec =
      pendingLiveSync && pendingLiveSync.tableId === tbl.id && pendingLiveSync.recordId === rec.id
        ? pendingLiveSync.cells
        : {};
    pendingLiveSync = {
      tableId: tbl.id,
      recordId: rec.id,
      cells: {
        ...prevPendingForRec,
        [fieldKey]: val as TableRecord["cells"][string],
      },
      expectedVersion: rec.version,
    };

    liveSyncTimer = setTimeout(() => {
      liveSyncTimer = null;
      const job = pendingLiveSync;
      pendingLiveSync = null;
      if (!job) {
        drawerLiveSyncing.set(false);
        return;
      }
      void patchRecordSafely(
        job.tableId,
        job.recordId,
        {
          cells: job.cells,
          ...(typeof job.expectedVersion === "number"
            ? { expected_version: job.expectedVersion }
            : {}),
        },
        prevSnapshot,
      )
        .then((updated) => {
          if (updated && drawerRecord()?.id === updated.id) {
            drawerInitialCells = { ...updated.cells };
          }
        })
        .finally(() => {
          drawerLiveSyncing.set(false);
        });
    }, 320);
  };

  const handleSaveRowDrawer = async () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec || drawerComposing()) return;
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    const pending = pendingLiveSync;
    pendingLiveSync = null;
    drawerSaving.set(true);
    const dirtyCells = sanitizePartialRecordPatch(
      { ...(pending?.cells ?? {}), ...drawerDraftCells() },
      tbl.fields,
      fieldMetaByKey(),
      drawerInitialCells,
    );
    const nextBody = rowEditorSession.getMarkdown();

    try {
      const updated = await patchRecordSafely(
        tbl.id,
        rec.id,
        {
          cells: dirtyCells,
          body_markdown: nextBody,
          ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
        },
        rec,
      );
      if (updated) {
        drawerInitialCells = { ...updated.cells };
        drawerInitialBody = updated.body_markdown ?? nextBody;
        drawerRecord.set(null);
      }
    } finally {
      drawerSaving.set(false);
    }
  };

  const handleDeleteDrawerRecord = () => {
    const tbl = activeTable();
    const rec = drawerRecord();
    if (!tbl || !rec) return;
    if (liveSyncTimer) {
      clearTimeout(liveSyncTimer);
      liveSyncTimer = null;
    }
    pendingLiveSync = null;

    const deletedTableId = tbl.id;
    const deletedTableName = tbl.name;
    const snapshot = { ...rec };
    const prevIdx = records().findIndex((r) => r.id === rec.id);
    animateLayout(160);
    records.update((list) => list.filter((r) => r.id !== rec.id));
    recordsTotal.update((n) => Math.max(0, n - 1));
    drawerRecord.set(null);
    tableSelection.set(null);
    selectedRowIndex.set(null);

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(snapshot.id);
      void apiClient.deleteTableRecord(deletedTableId, snapshot.id).catch((err) => {
        pushToast({
          title: err instanceof Error ? err.message : zh() ? "删除失败" : "Delete failed",
          severity: "danger",
        });
        if (activeTableId() === deletedTableId) {
          records.update((list) => {
            if (list.some((r) => r.id === snapshot.id)) return list;
            const next = [...list];
            const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
            next.splice(idx, 0, snapshot);
            return next;
          });
          recordsTotal.update((n) => n + 1);
        }
      });
    }, 6200);
    pendingDeleteTimers.set(snapshot.id, timer);

    toastUndo(t("tables.deletedToast", { title: getRecordTitle(snapshot, tbl.fields) }), () => {
      const pending = pendingDeleteTimers.get(snapshot.id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(snapshot.id);
      }
      // Strictly bound to deletedTableId so undo NEVER inserts into another table
      if (activeTableId() === deletedTableId) {
        animateLayout(160);
        records.update((list) => {
          if (list.some((r) => r.id === snapshot.id)) return list;
          const next = [...list];
          const idx = prevIdx >= 0 && prevIdx <= next.length ? prevIdx : 0;
          next.splice(idx, 0, snapshot);
          return next;
        });
        recordsTotal.update((n) => n + 1);
      } else {
        pushToast({
          title: zh()
            ? `已恢复「${deletedTableName}」中的记录`
            : `Restored record in "${deletedTableName}"`,
          severity: "neutral",
        });
      }
    });
  };

  /* ── Grid Cell Focus, Keyboard Traversal & TSV Copy/Paste ──────────── */

  const syncInlineEditor = (rec: TableRecord, field: TableField | null) => {
    if (!field) return;
    inlineFieldKey.set(field.key);
    const raw = rec.cells[field.key];
    inlineEditValue.set(rawCellToEditableText(raw));
    inlineBoolValue.set(Boolean(raw));
  };

  const selectGridRowForEdit = (rowIndex: number, preferredFieldKey?: string, openBar = false) => {
    const target = visibleRecords()[rowIndex];
    const tbl = activeTable();
    if (!target || !tbl) return;
    selectedRowIndex.set(rowIndex);
    if (openBar) {
      if (!inlineBarOpen()) animateLayout(150);
      inlineBarOpen.set(true);
    }
    const field =
      (preferredFieldKey ? tbl.fields.find((f) => f.key === preferredFieldKey) : null) ??
      activeInlineField() ??
      tbl.fields[0] ??
      null;
    syncInlineEditor(target, field);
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
    selectGridRowForEdit(clamped.row, field?.key, false);
  };

  const handleGridSaveCell = async (
    rec: TableRecord,
    field: TableField,
    nextVal: TableCellValue,
  ) => {
    const tbl = activeTable();
    if (!tbl) return;
    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells: TableRecord["cells"] = {
      ...rec.cells,
      [field.key]: nextVal as TableRecord["cells"][string],
    };
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    if (selectedGridRecord()?.id === rec.id && activeInlineField()?.key === field.key) {
      inlineEditValue.set(rawCellToEditableText(nextVal));
      inlineBoolValue.set(Boolean(nextVal));
    }
    await patchRecordSafely(
      tbl.id,
      rec.id,
      {
        cells: { [field.key]: nextVal as TableRecord["cells"][string] },
        ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
      },
      prevSnapshot,
    );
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

  const handleCommitInlineCell = (
    rec: TableRecord,
    field: TableField,
    nextVal: TableCellValue,
    navAfter: "commitDown" | "next" | "prev" | "stay" = "stay",
  ) => {
    const cur = editingCell() ?? focusedCell();
    const kind = resolveExtendedFieldKind(field, fieldMetaByKey()[field.key]);
    // Keep multi-pick popovers open on selection? For select/date/text close cleanly.
    const keepPopoverOpen =
      kind === "multi_select" ||
      kind === "relation" ||
      (kind === "member" && Boolean(fieldMetaByKey()[field.key]?.allowMultipleMembers));
    if (!keepPopoverOpen) {
      editingCell.set(null);
      editSeedText.set(null);
    }

    const prevJson = JSON.stringify(rec.cells[field.key] ?? null);
    const nextJson = JSON.stringify(nextVal ?? null);
    if (prevJson !== nextJson) {
      void handleGridSaveCell(rec, field, nextVal);
    }
    if (!keepPopoverOpen && navAfter !== "stay" && cur) {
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

  const handleCopyTsvSelection = async () => {
    const cur = focusedCell();
    if (!cur) return;
    const range = selectionRange() ?? { start: cur, end: cur };
    const tsv = serializeCellsToTsv(visibleRecords(), visibleFields(), range);
    if (!tsv) return;
    try {
      await Clipboard.writeText(tsv);
      pushToast({
        title: zh() ? "已复制单元格区域" : "Copied cells",
        severity: "neutral",
        timeout: 1600,
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "复制失败" : "Copy failed",
        severity: "danger",
      });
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

      const prevById = new Map(records().map((r) => [r.id, { ...r, cells: { ...r.cells } }]));
      const patchMap = new Map(patches.map((p) => [p.recordId, p.cells]));
      records.update((list) =>
        list.map((r) => {
          const nextCells = patchMap.get(r.id);
          return nextCells ? { ...r, cells: nextCells } : r;
        }),
      );
      await Promise.all(
        patches.map((patch) =>
          patchRecordSafely(
            tbl.id,
            patch.recordId,
            {
              cells: patch.deltaCells,
              ...(typeof prevById.get(patch.recordId)?.version === "number"
                ? { expected_version: prevById.get(patch.recordId)!.version }
                : {}),
            },
            prevById.get(patch.recordId),
          ),
        ),
      );
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    }
  };

  const handleGridKeyDown = (e: KeyEvent) => {
    if (shouldIgnoreKeyForIme(e, gridImeComposing())) return;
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

  /* ── Debounced Column Resize Persistence ───────────────────────────── */

  const handleColumnResize = (key: string, width: number) => {
    const tbl = activeTable();
    if (!tbl) return;
    const clamped = Math.max(100, Math.min(520, Math.round(width)));
    const cacheKey = `${tbl.id}:${key}`;
    const prevWidth = columnWidths()[cacheKey];
    columnWidths.update((prev) => ({ ...prev, [cacheKey]: clamped }));

    const field = tbl.fields.find((f) => f.key === key);
    if (!field?.id) return;

    const existingTimer = resizeDebounceTimers.get(cacheKey);
    if (existingTimer) clearTimeout(existingTimer);
    const tableId = tbl.id;
    const fieldId = field.id;
    resizeDebounceTimers.set(
      cacheKey,
      setTimeout(() => {
        resizeDebounceTimers.delete(cacheKey);
        void apiClient.updateTableField(tableId, fieldId, { width_px: clamped }).catch((err) => {
          columnWidths.update((prev) => {
            const next = { ...prev };
            if (prevWidth !== undefined) next[cacheKey] = prevWidth;
            else delete next[cacheKey];
            return next;
          });
          pushToast({
            title: err instanceof Error ? err.message : t("common.updateFailed"),
            severity: "danger",
          });
        });
      }, 350),
    );
  };

  /* ── Record Creation & Kanban / Calendar Mutations ─────────────────── */

  const handleCreateQuickRecordWithCells = async (
    cells: Record<string, TableCellValue>,
  ): Promise<boolean> => {
    const tbl = activeTable();
    if (!tbl) return false;
    try {
      const created = await apiClient.createTableRecord(tbl.id, {
        data: cells as Record<string, unknown>,
        body_markdown: "",
      });
      animateLayout(150);
      records.update((list) => [...list, created]);
      recordsTotal.update((n) => n + 1);
      writeSessionCache(activeSpaceId(), tbl.id, { records: records(), total: recordsTotal() });
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.createRecordFailed"),
        severity: "danger",
      });
      return false;
    }
  };

  const handleCreateInlineRow = async (primaryValue: string): Promise<boolean> => {
    const tbl = activeTable();
    if (!tbl) return false;
    const { cells, primaryField } = buildInlineNewRowCells(tbl.fields, primaryValue);
    if (!primaryField || Object.keys(cells).length === 0) return false;
    inlineCreatingRow.set(true);
    try {
      return await handleCreateQuickRecordWithCells(cells);
    } finally {
      inlineCreatingRow.set(false);
    }
  };

  const handleKanbanMoveCard = async (
    rec: TableRecord,
    groupFieldKey: string,
    nextValue: string,
  ) => {
    const tbl = activeTable();
    if (!tbl) return;
    const prevSnapshot = { ...rec, cells: { ...rec.cells } };
    const nextCells = { ...rec.cells, [groupFieldKey]: nextValue };
    animateLayout(160);
    records.update((list) =>
      list.map((r) => (r.id === rec.id ? { ...r, cells: nextCells } : r)),
    );
    await patchRecordSafely(
      tbl.id,
      rec.id,
      {
        cells: { [groupFieldKey]: nextValue },
        ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
      },
      prevSnapshot,
    );
  };

  const handleInlineSaveCellValue = async (field: TableField, nextVal: TableCellValue) => {
    const tbl = activeTable();
    const rec = selectedGridRecord();
    if (!tbl || !rec) return;
    inlineSaving.set(true);
    try {
      const updated = await patchRecordSafely(
        tbl.id,
        rec.id,
        {
          cells: {
            [field.key]: nextVal as TableRecord["cells"][string],
          },
          ...(typeof rec.version === "number" ? { expected_version: rec.version } : {}),
        },
        rec,
      );
      if (updated) {
        inlineEditValue.set(rawCellToEditableText(updated.cells[field.key]));
        inlineBoolValue.set(Boolean(updated.cells[field.key]));
      }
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

  /* ── Field Management (Preserving Extended Types & Position) ───────── */

  const resetFieldDialogDraft = () => {
    editingFieldId.set(null);
    insertFieldPosition.set(null);
    newFieldName.set("");
    newFieldType.set("text");
    newFieldOptionItems.set([]);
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
    const extractedOpts = extractSelectOptions(field.options_json);
    const optionItems: SelectOptionItem[] =
      extractedOpts.length > 0
        ? extractedOpts
        : (meta?.optionItems ??
          (meta?.options ?? field.options ?? []).map((label) => ({
            label,
            color: deterministicOptionTone(label).canonicalColor,
          })));

    editingFieldId.set(field.id ?? null);
    insertFieldPosition.set(null);
    newFieldName.set(field.name);
    newFieldType.set(kind);
    newFieldOptionItems.set(optionItems);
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
    const cleanedOptionItems = newFieldOptionItems()
      .map((it) => ({ label: it.label.trim(), color: it.color }))
      .filter((it) => Boolean(it.label));
    const relTarget = newFieldRelationTarget().trim();
    const nextMeta: ExtendedFieldMeta = {
      semanticType: kind,
      ...(cleanedOptionItems.length > 0
        ? {
            optionItems: cleanedOptionItems,
            options: cleanedOptionItems.map((i) => i.label),
          }
        : {}),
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

    const editId = editingFieldId();
    const existingField = editId ? tbl.fields.find((f) => f.id === editId) : undefined;
    const fieldOptionsJson = buildFieldOptionsJson(kind, nextMeta, existingField?.options_json);
    const serverType = toServerCompatibleFieldType(kind);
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
        const extracted = extractExtendedFieldMetaFromOptions(updated.options_json);
        persistFieldMeta(activeSpaceId(), tbl.id, {
          ...fieldMetaByKey(),
          [updated.key]: { ...nextMeta, ...(extracted ?? {}) },
        });
      } else {
        const created = await apiClient.createTableField(tbl.id, {
          key: slugifyFieldKey(name),
          name,
          field_type: serverType,
          options_json: fieldOptionsJson,
          ...(insertIdx !== null ? { position: insertIdx } : {}),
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
        const extracted = extractExtendedFieldMetaFromOptions(created.options_json);
        persistFieldMeta(activeSpaceId(), tbl.id, {
          ...fieldMetaByKey(),
          [created.key]: { ...nextMeta, ...(extracted ?? {}) },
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
      persistHiddenColumns(hiddenColumnKeys().filter((k) => k !== field.key));
      persistFrozenColumns(frozenColumnKeys().filter((k) => k !== field.key));
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.deleteFieldFailed"),
        severity: "danger",
      });
    }
  };

  const handleConfirmDeleteField = async () => {
    const target = deleteFieldTarget();
    if (!target) return;
    deletingField.set(true);
    try {
      await handleDeleteField(target);
      deleteFieldTarget.set(null);
    } finally {
      deletingField.set(false);
    }
  };

  /* ── Saved Views (First-Class Dashboard Support) ───────────────────── */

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
    kanbanGroupByField.set(sv.kanban_group_by ?? null);
    calendarDateField.set(sv.calendar_date_field ?? null);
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
    kanbanGroupByField.set(null);
    calendarDateField.set(null);
    tableSort.set(null);
  };

  const buildCurrentViewPayload = (id: string, name: string): ExtendedTableSavedView => {
    const sort = tableSort();
    const advSorts = effectiveSorts();
    const currentMode = viewMode();
    return {
      id,
      name,
      viewMode: currentMode,
      kind: currentMode,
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
      ...(kanbanGroupByField() ? { kanban_group_by: kanbanGroupByField() } : {}),
      ...(calendarDateField() ? { calendar_date_field: calendarDateField() } : {}),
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
        void persistSavedViews(activeSpaceId(), tbl.id, next);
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
    void persistSavedViews(activeSpaceId(), tbl.id, next);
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
    void persistSavedViews(activeSpaceId(), tbl.id, next);
    if (activeSavedViewId() === sv.id) activeSavedViewId.set(null);
    pushToast({ title: t("tables.savedViews.deletedToast", { name: sv.name }), severity: "neutral" });
  };

  /* ── Table CRUD, Bulk CSV Import & CSV / Obsidian Export ───────────── */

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
      const created = await apiClient.createTableRecord(tbl.id, {
        data: cells as Record<string, unknown>,
        body_markdown: "",
      });
      animateLayout(160);
      records.update((list) => [created, ...list]);
      recordsTotal.update((n) => n + 1);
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
      tableSessionCache.delete(tableCacheKey(activeSpaceId(), target.id));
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
        recordsTotal.set(0);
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

  const handleBulkImportRecords = async (rows: Record<string, unknown>[]): Promise<boolean> => {
    const tbl = activeTable();
    if (!tbl || rows.length === 0) return false;
    importingRecords.set(true);
    try {
      const metaMap = fieldMetaByKey();
      const sanitizedRows = rows.map((row) =>
        sanitizePartialRecordPatch(row, tbl.fields, metaMap),
      );
      const res = await apiClient.bulkImportTableRecords(tbl.id, sanitizedRows);
      pushToast({
        title: zh()
          ? `已成功导入 ${res.inserted} 条记录`
          : `Imported ${res.inserted} records`,
        severity: "success",
      });
      await loadRecordsForTable(tbl.id);
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "导入失败" : "Import failed",
        severity: "danger",
      });
      return false;
    } finally {
      importingRecords.set(false);
    }
  };

  const handleExportTableCsv = async () => {
    const tbl = activeTable();
    if (!tbl) return;
    try {
      let csv: string;
      try {
        csv = await apiClient.exportTableCsv(tbl.id);
      } catch (apiErr) {
        const isNotFound = apiErr instanceof ApiError && apiErr.status === 404;
        if (!isNotFound) throw apiErr;
        csv = recordsToCsv(tbl, derivedBatch().enrichedRecords, fieldMetaByKey());
      }
      await Clipboard.writeText(csv);
      pushToast({
        title: zh() ? "已复制 CSV 到剪贴板" : "Copied CSV to clipboard",
        description: zh()
          ? `${csv.split(/\r?\n/).length} 行`
          : `${csv.split(/\r?\n/).length} lines`,
        severity: "success",
        timeout: 2400,
      });
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : zh() ? "导出 CSV 失败" : "CSV export failed",
        severity: "danger",
      });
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
        if (typeof exported?.markdown !== "string") throw new Error(t("tables.mdCopyFailed"));
        markdown = exported.markdown;
      } catch (apiErr) {
        const isNotFound = apiErr instanceof ApiError && apiErr.status === 404;
        if (!isNotFound) throw apiErr;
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
                    class={`flex-row items-center gap-2.5 px-3 py-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                      activeTableId() === tbl().id ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                    onPress={() => selectTable(tbl())}
                  >
                    <ToneIcon
                      name="table-2"
                      size={14}
                      class={activeTableId() === tbl().id ? "tint-foreground" : "tint-ink-tertiary"}
                    />
                    <Text
                      class={`text-sm truncate flex-1 ${
                        activeTableId() === tbl().id ? "font-medium text-foreground" : "text-foreground"
                      }`}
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
              props.onExternalBreadcrumbPress?.(id);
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
                  resetFieldDialogDraft();
                  fieldDialogOpen.set(true);
                },
              },
              {
                id: "import-csv",
                label: zh() ? "导入 CSV / JSON" : "Import CSV / JSON",
                onPress: () => importDialogOpen.set(true),
              },
              {
                id: "export-csv",
                label: zh() ? "导出 CSV" : "Export CSV",
                onPress: () => void handleExportTableCsv(),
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

                {/* Single-row Database View Bar */}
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

                  {/* Right: Compact Monochrome Icon Actions + Primary CTA */}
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
                      testID="tables-import-btn"
                      accessibilityLabel={zh() ? "导入 CSV / JSON" : "Import CSV / JSON"}
                      tooltip={<ToneTooltip label={zh() ? "导入 CSV / JSON" : "Import CSV / JSON"} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => importDialogOpen.set(true)}
                    >
                      <ToneIcon name="upload" size={14} class="tint-ink-secondary" />
                    </Button>

                    <Button
                      testID="tables-export-csv-btn"
                      accessibilityLabel={zh() ? "导出 CSV" : "Export CSV"}
                      tooltip={<ToneTooltip label={zh() ? "导出 CSV" : "Export CSV"} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => void handleExportTableCsv()}
                    >
                      <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary" />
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

            {/* View 1: Modular Grid View */}
            <If when={viewMode() === "grid" && Boolean(activeTable())}>
              <TableGridView
                spaceId={activeSpaceId()}
                table={activeTable()!}
                siblingTables={siblingTables()}
                visibleFields={visibleFields()}
                visibleRecords={visibleRecords()}
                enrichedVisibleRecords={visibleRecords()}
                totalRecords={recordsTotal()}
                loadedRecordCount={records().length}
                hasMoreRecords={hasMoreRecords()}
                loadingMore={loadingMore()}
                loading={loading()}
                dataTableColumns={dataTableColumns()}
                dataTableRows={dataTableRows()}
                tableSort={tableSort()}
                tableSelection={tableSelection()}
                groupByConfig={groupByConfig()}
                groupedGridSections={groupedGridSections()}
                fieldMetaByKey={fieldMetaByKey()}
                relatedRecordsByTable={relatedRecordsByTable()}
                spaceMembers={spaceMembers()}
                computedCellMap={derivedBatch().computedCellMap}
                hiddenColumnKeys={hiddenColumnKeys()}
                frozenColumnKeys={frozenColumnKeys()}
                focusedCell={focusedCell}
                selectionRange={selectionRange}
                editingCell={editingCell}
                editSeedText={editSeedText}
                inlineBarOpen={inlineBarOpen()}
                selectedGridRecord={selectedGridRecord()}
                activeInlineField={activeInlineField()}
                inlineEditValue={inlineEditValue()}
                inlineBoolValue={inlineBoolValue()}
                inlineSaving={inlineSaving()}
                inlineCreatingRow={inlineCreatingRow()}
                onBindDataTableRef={(node) => {
                  dataTableRef = node;
                }}
                onGridKeyDown={handleGridKeyDown}
                onGroupByChange={(next) => groupByConfig.set(next)}
                onColumnSort={(key, dir) => {
                  tableSort.set(dir ? { key, direction: dir } : null);
                  if (dir) {
                    advancedSorts.set([{ field: key, dir: dir === "descending" ? "desc" : "asc" }]);
                  } else {
                    advancedSorts.update((list) => list.filter((s) => s.field !== key));
                  }
                }}
                onInsertColumn={handleInsertColumnRelative}
                onToggleFreeze={(key) =>
                  persistFrozenColumns(toggleFrozenColumn(frozenColumnKeys(), key))
                }
                onHideColumn={(key) => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  persistHiddenColumns(
                    toggleColumnVisibility(tbl.fields, hiddenColumnKeys(), key, false),
                  );
                }}
                onEditField={handleOpenEditField}
                onRequestDeleteField={(f) => deleteFieldTarget.set(f)}
                onConfirmedDeleteField={(f) => void handleDeleteField(f)}
                onFocusCell={(r, c) => focusGridCell(r, c, false)}
                onStartEdit={startInlineCellEdit}
                onCommitEdit={handleCommitInlineCell}
                onCancelEdit={handleCancelInlineCell}
                onToggleBoolean={(r, f, next) => void handleGridSaveCell(r, f, next)}
                onEnsureRelatedRecords={ensureRelatedRecords}
                onEnsureFieldOption={handleEnsureFieldOption}
                onOpenRowPage={openRowDrawer}
                onOpenRelation={openRelationLink}
                onImeChange={(comp) => gridImeComposing.set(comp)}
                onSelectionChange={(selection) => {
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
                    const colKey = selObj?.key ?? visibleFields()[resolvedCol]?.key;
                    selectGridRowForEdit(rowIdx, colKey, false);
                  }
                }}
                onSortChange={(sort) => tableSort.set(sort)}
                onColumnResize={handleColumnResize}
                onRowActivate={(row) => {
                  if (editingCell()) return;
                  startInlineCellEdit(row, focusedCell()?.col ?? 0, null);
                }}
                onDoublePress={(row, col) => {
                  if (typeof row === "number" && typeof col === "number") {
                    startInlineCellEdit(row, col, null);
                  }
                }}
                onRowPress={(row, col, clicks) => {
                  if (!visibleRecords()[row]) return;
                  focusGridCell(row, col);
                  if (clicks >= 2) startInlineCellEdit(row, col, null);
                }}
                onCreateInlineRow={handleCreateInlineRow}
                onLoadMoreRecords={() => void handleLoadMoreRecords()}
                onOpenInlineBar={() => selectGridRowForEdit(selectedRowIndex() ?? 0, undefined, true)}
                onCloseInlineBar={() => inlineBarOpen.set(false)}
                onSelectInlineField={syncInlineEditor}
                onInlineEditValueChange={(v) => inlineEditValue.set(v)}
                onInlineQuickSave={() => void handleInlineQuickSave()}
                onInlineSaveCellValue={(field, nextVal) => {
                  if (field.type === "boolean") inlineBoolValue.set(Boolean(nextVal));
                  void handleInlineSaveCellValue(field, nextVal);
                }}
              />
            </If>

            {/* View 2: Upgraded Kanban Board */}
            <If when={viewMode() === "kanban" && Boolean(activeTable())}>
              <TableKanbanView
                table={activeTable()!}
                records={visibleRecords()}
                fieldMetaByKey={fieldMetaByKey()}
                groupByFieldKey={kanbanGroupByField()}
                hasMoreRecords={hasMoreRecords()}
                totalRecords={recordsTotal()}
                loadedRecordCount={records().length}
                loadingMore={loadingMore()}
                onGroupByFieldChange={(k) => kanbanGroupByField.set(k)}
                onOpenRow={openRowDrawer}
                onMoveCard={(rec, fieldKey, val) => void handleKanbanMoveCard(rec, fieldKey, val)}
                onQuickAddCard={handleCreateQuickRecordWithCells}
                onLoadMoreRecords={() => void handleLoadMoreRecords()}
              />
            </If>

            {/* View 3: Modular Gallery View */}
            <If when={viewMode() === "gallery" && Boolean(activeTable())}>
              <TableGalleryView
                table={activeTable()!}
                records={visibleRecords()}
                fieldMetaByKey={fieldMetaByKey()}
                relatedRecordsByTable={relatedRecordsByTable()}
                spaceMembers={spaceMembers()}
                computedCellMap={derivedBatch().computedCellMap}
                hasMoreRecords={hasMoreRecords()}
                totalRecords={recordsTotal()}
                loadedRecordCount={records().length}
                loadingMore={loadingMore()}
                onOpenRow={openRowDrawer}
                onLoadMoreRecords={() => void handleLoadMoreRecords()}
              />
            </If>

            {/* View 4: Upgraded Interactive Month Grid Calendar */}
            <If when={viewMode() === "calendar" && Boolean(activeTable())}>
              <TableCalendarView
                table={activeTable()!}
                records={visibleRecords()}
                dateFieldKey={calendarDateField()}
                hasMoreRecords={hasMoreRecords()}
                totalRecords={recordsTotal()}
                loadedRecordCount={records().length}
                loadingMore={loadingMore()}
                onDateFieldChange={(k) => calendarDateField.set(k)}
                onOpenRow={openRowDrawer}
                onQuickAddForDate={(_iso, cells) => handleCreateQuickRecordWithCells(cells)}
                onLoadMoreRecords={() => void handleLoadMoreRecords()}
              />
            </If>

            {/* View 5: Table-Scoped Composable Bento Dashboard */}
            <If when={viewMode() === "dashboard" && Boolean(activeTable())}>
              <TableDashboardView
                spaceId={activeSpaceId()}
                table={activeTable()!}
                tables={tables()}
                records={derivedBatch().enrichedRecords}
                fieldMetaByKey={fieldMetaByKey()}
                relatedRecordsByTable={relatedRecordsByTable()}
              />
            </If>
          </WorkspacePageChrome>
        </If>

        {/* W23: Row-as-Page 3-Mode Open Modal */}
        <RowAsPageModal
          open={Boolean(drawerRecord())}
          mode={rowPageMode()}
          spaceId={activeSpaceId()}
          table={activeTable()}
          record={drawerRecord()}
          draftCells={drawerDraftCells()}
          fieldMetaByKey={fieldMetaByKey()}
          siblingTables={siblingTables()}
          relatedRecordsByTable={relatedRecordsByTable()}
          spaceMembers={spaceMembers()}
          computedCellMap={derivedBatch().computedCellMap}
          propertyOrder={propertyOrder()}
          saving={drawerSaving()}
          liveSyncing={drawerLiveSyncing()}
          editorSession={rowEditorSession}
          onModeChange={handleRowPageModeChange}
          onPropertyOrderChange={persistPropertyOrder}
          onEnsureRelatedRecords={ensureRelatedRecords}
          onEnsureFieldOption={handleEnsureFieldOption}
          onClose={closeRowDrawer}
          onCellChange={handleDrawerLiveCellChange}
          onSave={() => void handleSaveRowDrawer()}
          onDelete={handleDeleteDrawerRecord}
          onCopyMarkdown={() => void handleCopyObsidianProjection()}
          onOpenRelation={openRelationLink}
          onComposingChange={(comp) => drawerComposing.set(comp)}
        />
      </View>

      {/* Modular Table Dialogs (Create/Rename/Delete, Field Manager + Palette, Import CSV/JSON) */}
      <TableModals
        activeTable={activeTable()}
        tables={tables()}
        records={derivedBatch().enrichedRecords}
        fieldMetaByKey={fieldMetaByKey()}
        deleteFieldTarget={deleteFieldTarget()}
        deletingField={deletingField()}
        onCloseDeleteField={() => deleteFieldTarget.set(null)}
        onConfirmDeleteField={() => void handleConfirmDeleteField()}
        createTableOpen={createTableOpen()}
        createTableName={createTableName()}
        createTablePreset={createTablePreset()}
        createTableError={createTableError()}
        creatingTable={creatingTable()}
        onCloseCreateTable={() => createTableOpen.set(false)}
        onCreateTableNameChange={(v) => {
          createTableName.set(v);
          if (createTableError()) createTableError.set(null);
        }}
        onCreateTablePresetChange={(v) => createTablePreset.set(v)}
        onConfirmCreateTable={() => void handleCreateTable()}
        fieldDialogOpen={fieldDialogOpen()}
        editingFieldId={editingFieldId()}
        newFieldName={newFieldName()}
        newFieldType={newFieldType()}
        newFieldOptionItems={newFieldOptionItems()}
        newFieldRelationTarget={newFieldRelationTarget()}
        newFieldReminderEnabled={newFieldReminderEnabled()}
        newFieldAllowMultipleMembers={newFieldAllowMultipleMembers()}
        newFieldRollupRelationKey={newFieldRollupRelationKey()}
        newFieldRollupTargetKey={newFieldRollupTargetKey()}
        newFieldRollupOp={newFieldRollupOp()}
        newFieldFormulaExpr={newFieldFormulaExpr()}
        fieldError={fieldError()}
        savingField={savingField()}
        onCloseFieldDialog={() => {
          editingFieldId.set(null);
          fieldDialogOpen.set(false);
        }}
        onEditExistingField={handleOpenEditField}
        onDeleteExistingField={(f) => void handleDeleteField(f)}
        onFieldNameChange={(v) => {
          newFieldName.set(v);
          if (fieldError()) fieldError.set(null);
        }}
        onFieldTypeChange={(v) => newFieldType.set(v)}
        onFieldOptionItemsChange={(items) => newFieldOptionItems.set(items)}
        onFieldRelationTargetChange={(v) => newFieldRelationTarget.set(v)}
        onFieldReminderToggle={() => newFieldReminderEnabled.update((v) => !v)}
        onFieldAllowMultiMembersToggle={() => newFieldAllowMultipleMembers.update((v) => !v)}
        onFieldRollupRelationKeyChange={(v) => newFieldRollupRelationKey.set(v)}
        onFieldRollupTargetKeyChange={(v) => newFieldRollupTargetKey.set(v)}
        onFieldRollupOpChange={(v) => newFieldRollupOp.set(v)}
        onFieldFormulaExprChange={(v) => newFieldFormulaExpr.set(v)}
        onConfirmSaveField={() => void handleSaveField()}
        createRecOpen={createRecOpen()}
        createRecTitle={createRecTitle()}
        createRecStatus={createRecStatus()}
        createRecError={createRecError()}
        creatingRec={creatingRec()}
        onCloseCreateRec={() => createRecOpen.set(false)}
        onCreateRecTitleChange={(v) => {
          createRecTitle.set(v);
          if (createRecError()) createRecError.set(null);
        }}
        onCreateRecStatusChange={(v) => createRecStatus.set(v)}
        onConfirmCreateRec={() => void handleCreateRecord()}
        renameTableOpen={renameTableOpen()}
        renameTableName={renameTableName()}
        renameTableError={renameTableError()}
        renamingTable={renamingTable()}
        onCloseRenameTable={() => renameTableOpen.set(false)}
        onRenameTableNameChange={(v) => {
          renameTableName.set(v);
          if (renameTableError()) renameTableError.set(null);
        }}
        onConfirmRenameTable={() => void handleRenameTable()}
        saveViewDialogOpen={saveViewDialogOpen()}
        saveViewName={saveViewName()}
        saveViewError={saveViewError()}
        onCloseSaveView={() => saveViewDialogOpen.set(false)}
        onSaveViewNameChange={(v) => {
          saveViewName.set(v);
          if (saveViewError()) saveViewError.set(null);
        }}
        onConfirmSaveView={handleConfirmSaveView}
        deleteTableTarget={deleteTableTarget()}
        deletingTable={deletingTable()}
        onCloseDeleteTable={() => deleteTableTarget.set(null)}
        onConfirmDeleteTable={() => void handleDeleteTable()}
        importDialogOpen={importDialogOpen()}
        importingRecords={importingRecords()}
        onCloseImportDialog={() => importDialogOpen.set(false)}
        onConfirmImportRecords={handleBulkImportRecords}
      />
    </View>
  );
}

export function TablesView(): JSX.Element {
  return <TableCanvas />;
}
