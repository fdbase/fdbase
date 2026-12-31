/**
 * TablesView — Real `core.tables` 4-view Data Workbench (Grid / Kanban / Gallery / Calendar).
 *
 * Motion & E2E Craft:
 * - Native sliding `Tabs` indicator (`indicatorClass`) for smooth top-aligned view transitions
 * - Real Table create/rename/delete, Field add/rename/delete/resize persistence (exact 8 server types)
 * - Real inline quick-edit strip for selected grid row + Kanban one-click status movement
 * - Full-width virtualized `DataTable` (`grow` columns, `40px` rows) + Row-as-Page `ToneSheet` (`RichEditor`)
 */
import { cleanup, Clipboard, computed, effect, type JSX, Scroll, signal, Storage, Text, View } from "nsh";
import {
  Button,
  CodeBlockHighlight,
  createRichEditor,
  DataTable,
  type DataTableColumn,
  type DataTableSelection,
  type DataTableSort,
  RichEditor,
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
  ToneSheet,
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
import { TableDashboardView } from "./tables/TableDashboardView";
import {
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
  sortAndFilterRecords,
  stripMarkdownSummary,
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

const fieldTypeItems = (): SelectItem[] => [
  { value: "text", title: t("tables.fieldType.text") },
  { value: "number", title: t("tables.fieldType.number") },
  { value: "boolean", title: t("tables.fieldType.boolean") },
  { value: "date", title: t("tables.fieldType.date") },
  { value: "select", title: t("tables.fieldType.select") },
  { value: "multi_select", title: t("tables.fieldType.multi_select") },
  { value: "url", title: t("tables.fieldType.url") },
  { value: "email", title: t("tables.fieldType.email") },
  { value: "relation", title: t("tables.fieldType.relation") },
];

function formatAggNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 100) / 100;
  return rounded.toLocaleString(resolvedBcp47());
}

function savedViewsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.savedViews.${spaceId}.${tableId}`;
}

function parseInlineCellInput(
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

function rawCellToEditableText(raw: string | number | boolean | string[] | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  if (Array.isArray(raw)) return raw.join(", ");
  return String(raw);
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

function RowPropertyControl(props: {
  field: TableField;
  initialValue: string | number | boolean | string[] | null | undefined;
  onValueChange: (key: string, value: string | number | boolean | string[] | null) => void;
  onOpenRelation?: (link: RelationLinkItem) => void;
}): JSX.Element {
  const textValue = signal<string>(rawCellToEditableText(props.initialValue));
  const boolValue = signal<boolean>(Boolean(props.initialValue));

  if (props.field.type === "boolean") {
    return (
      <ToneButton
        label={boolValue() ? t("common.yes") : t("common.no")}
        variant="secondary"
        size="sm"
        selected={boolValue()}
        onPress={() => {
          const next = !boolValue();
          boolValue.set(next);
          props.onValueChange(props.field.key, next);
        }}
      />
    );
  }

  if (props.field.type === "select" && (props.field.options?.length ?? 0) > 0) {
    const items: SelectItem[] = [
      { value: "__empty__", title: t("common.noneSelected") },
      ...(props.field.options ?? []).map((opt) => ({ value: opt, title: opt })),
    ];
    return (
      <StyledSelect
        items={items}
        value={textValue() || "__empty__"}
        accessibilityLabel={props.field.name}
        onChange={(value) => {
          const next = !value || value === "__empty__" ? "" : value;
          textValue.set(next);
          props.onValueChange(props.field.key, next || null);
        }}
      />
    );
  }

  if (props.field.type === "relation") {
    const links = computed(() => parseRelationLinks(textValue()));
    return (
      <View class="gap-1.5">
        <ToneInput
          value={textValue()}
          placeholder={t("tables.inlineRelationPlaceholder")}
          accessibilityLabel={props.field.name}
          onChange={(v) => {
            textValue.set(v);
            props.onValueChange(props.field.key, v);
          }}
        />
        <If when={links().length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={links()} key={(l, idx) => `${props.field.key}:${idx}:${l.raw}`}>
              {(link, idx) => (
                <Button
                  testID={`tables-relation-chip-${props.field.key}-${idx()}`}
                  accessibilityLabel={t("tables.relationOpenA11y", { label: link().label })}
                  style={MOTION.press}
                  class="flex-row items-center gap-1 px-2 py-0.5 rounded-[6px] bg-tint-field border border-border hover:bg-tint-strong active:scale-[0.97]"
                  onPress={() => props.onOpenRelation?.(link())}
                >
                  <Text class="text-xs text-foreground">{link().label}</Text>
                  <ToneIcon name="chevron-right" size={11} class="tint-ink-tertiary" />
                </Button>
              )}
            </Each>
          </View>
        </If>
      </View>
    );
  }

  return (
    <ToneInput
      value={textValue()}
      placeholder={t("tables.inputFieldPlaceholder", { name: props.field.name })}
      accessibilityLabel={props.field.name}
      onChange={(v) => {
        textValue.set(v);
        props.onValueChange(props.field.key, parseInlineCellInput(props.field, v));
      }}
    />
  );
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
  onUpdateNodeMeta?: (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => void;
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

  // Saved Views (named views persisted per space + table)
  const savedViews = signal<TableSavedView[]>([]);
  const activeSavedViewId = signal<string | null>(null);
  const saveViewDialogOpen = signal<boolean>(false);
  const saveViewName = signal<string>("");
  const saveViewError = signal<string | null>(null);

  // Local fallback chrome state (when standalone without external `nodeMeta`)
  const localIcon = signal<string | null>(null);
  const localCoverUrl = signal<string | null>(null);
  const localCoverPosition = signal<number>(0.5);
  const localIsPinned = signal<boolean>(false);

  // Direct Cell Inline Editing bar for selected DataTable row/cell
  const selectedRowIndex = signal<number | null>(null);
  const inlineFieldKey = signal<string>("");
  const inlineEditValue = signal<string>("");
  const inlineBoolValue = signal<boolean>(false);
  const inlineSaving = signal<boolean>(false);

  // Row-as-Page drawer signals
  const drawerRecord = signal<TableRecord | null>(null);
  const drawerDraftCells = signal<TableRecord["cells"]>({});
  const drawerSaving = signal<boolean>(false);
  const drawerComposing = signal<boolean>(false);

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

  // Add / Rename / Delete Field dialog signals
  const fieldDialogOpen = signal<boolean>(false);
  const editingFieldId = signal<string | null>(null);
  const newFieldName = signal<string>("");
  const newFieldType = signal<TableFieldType>("text");
  const newFieldOptions = signal<string>("");
  const newFieldRelationTarget = signal<string>("");
  const fieldError = signal<string | null>(null);
  const savingField = signal<boolean>(false);

  // Create Record dialog signals
  const createRecOpen = signal<boolean>(false);
  const createRecTitle = signal<string>("");
  const createRecStatus = signal<string>("");
  const createRecError = signal<string | null>(null);
  const creatingRec = signal<boolean>(false);

  const rowEditorSession = createRowBodySession("");
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  cleanup(() => {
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
    if (Array.isArray(serverViews) && serverViews.length > 0) {
      savedViews.set(serverViews);
      void Storage.setItem(savedViewsStorageKey(spaceId, tableId), JSON.stringify(serverViews)).catch(
        () => undefined,
      );
      return;
    }
    try {
      const raw = await Storage.getItem(savedViewsStorageKey(spaceId, tableId));
      if (!raw) {
        savedViews.set([]);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        savedViews.set(parsed as TableSavedView[]);
      } else {
        savedViews.set([]);
      }
    } catch {
      savedViews.set([]);
    }
  };

  const persistSavedViews = (spaceId: string, tableId: string, next: TableSavedView[]) => {
    savedViews.set(next);
    tables.update((list) =>
      list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: next } : tbl)),
    );
    void Storage.setItem(savedViewsStorageKey(spaceId, tableId), JSON.stringify(next)).catch(
      () => undefined,
    );
    void apiClient.saveTableViews(tableId, next).catch(() => undefined);
  };

  const loadRecordsForTable = async (tableId: string, serverViews?: TableSavedView[]) => {
    loading.set(true);
    tableSelection.set(null);
    selectedRowIndex.set(null);
    const resolvedServerViews =
      serverViews ?? tables().find((tbl) => tbl.id === tableId)?.views;
    void loadSavedViewsForTable(activeSpaceId(), tableId, resolvedServerViews);
    void loadLocalTableChrome(tableId);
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
    void Promise.resolve().then(() => loadTablesForSpace(spaceId));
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
    activeSavedViewId.set(null);
    if (notifyParent) props.onSelectTableId?.(tbl.id);
    void loadRecordsForTable(tbl.id);
  };

  const visibleRecords = computed<TableRecord[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const sort = tableSort();
    return sortAndFilterRecords(records(), tbl.fields, {
      query: searchCommitted(),
      filterField: filterFieldKey() === "__all__" ? "" : filterFieldKey(),
      filterValue: filterValueCommitted(),
      sortKey: sort?.key,
      sortDirection: sort?.direction,
    });
  });

  const selectedGridRecord = computed<TableRecord | null>(() => {
    const idx = selectedRowIndex();
    if (idx === null) return null;
    return visibleRecords()[idx] ?? null;
  });

  const dataTableColumns = computed<DataTableColumn[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    const widths = columnWidths();
    return tbl.fields.map((field, index) => ({
      key: field.key,
      title: field.name,
      width: widths[`${tbl.id}:${field.key}`] ?? Math.max(field.width ?? 150, 120),
      minWidth: 100,
      maxWidth: 520,
      grow: index === 0 ? 2 : 1,
      fitPadding: 24,
      sortable: true,
      resizable: true,
      align: field.type === "number" ? "end" : "start",
      headerClass: "px-3 text-xs font-medium text-ink-secondary",
      cellClass:
        field.type === "number"
          ? "px-3 text-sm text-foreground tabular-nums"
          : "px-3 text-sm text-foreground",
    }));
  });

  const dataTableRows = computed<Record<string, string>[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return visibleRecords().map((rec) => {
      const row: Record<string, string> = {};
      for (const field of tbl.fields) {
        row[field.key] = formatCellValue(field, rec.cells[field.key]);
      }
      return row;
    });
  });

  const filterSelectItems = computed<SelectItem[]>(() => {
    const tbl = activeTable();
    const base: SelectItem[] = [{ value: "__all__", title: t("tables.allFields") }];
    if (!tbl) return base;
    return [...base, ...tbl.fields.map((f) => ({ value: f.key, title: f.name }))];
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
    drawerRecord.set(record);
    drawerDraftCells.set({ ...record.cells });
    rowEditorSession.setContent(record.body_markdown ?? "", "markdown");
  };

  const closeRowDrawer = () => drawerRecord.set(null);

  const activeInlineField = computed<TableField | null>(() => {
    const tbl = activeTable();
    if (!tbl || tbl.fields.length === 0) return null;
    const key = inlineFieldKey();
    return tbl.fields.find((f) => f.key === key) ?? tbl.fields[0] ?? null;
  });

  const columnAggregations = computed<ColumnAggregationSummary[]>(() => {
    const tbl = activeTable();
    if (!tbl) return [];
    return computeTableAggregations(tbl.fields, visibleRecords());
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

  const handleApplySavedView = (sv: TableSavedView) => {
    animateLayout(150);
    activeSavedViewId.set(sv.id);
    viewMode.set(sv.viewMode);
    filterFieldKey.set(sv.filterField || "__all__");
    filterValueRaw.set(sv.filterValue || "");
    filterValueCommitted.set(sv.filterValue || "");
    searchRaw.set(sv.searchQuery || "");
    searchCommitted.set(sv.searchQuery || "");
    tableSort.set(
      sv.sortKey && sv.sortDirection
        ? { key: sv.sortKey, direction: sv.sortDirection }
        : null,
    );
    if (sv.filterField !== "__all__" || sv.filterValue || sv.searchQuery) {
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
    tableSort.set(null);
  };

  const handleConfirmSaveView = () => {
    const tbl = activeTable();
    if (!tbl) return;
    const name = saveViewName().trim();
    if (!name) {
      saveViewError.set(t("tables.savedViews.enterName"));
      return;
    }
    const sort = tableSort();
    const currentMode = viewMode();
    const created: TableSavedView = {
      id: `sv-${Date.now().toString(36)}`,
      name,
      viewMode: currentMode === "dashboard" ? "grid" : currentMode,
      filterField: filterFieldKey(),
      filterValue: filterValueCommitted() || filterValueRaw(),
      searchQuery: searchCommitted() || searchRaw(),
      sortKey: sort?.key ?? null,
      sortDirection: sort?.direction ?? null,
    };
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
    const type = newFieldType();
    const opts = newFieldOptions()
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const relTarget = newFieldRelationTarget().trim();
    const fieldOptionsJson: Record<string, unknown> | undefined =
      (type === "select" || type === "multi_select") && opts.length > 0
        ? { options: opts }
        : type === "relation"
          ? { semantic_type: "relation", ...(relTarget ? { relation_target: relTarget } : {}) }
          : undefined;
    const editId = editingFieldId();
    try {
      if (editId) {
        const updated = await apiClient.updateTableField(tbl.id, editId, {
          name,
          field_type: type,
          options_json: fieldOptionsJson,
        });
        tables.update((list) =>
          list.map((tb) =>
            tb.id === tbl.id
              ? { ...tb, fields: tb.fields.map((f) => (f.id === editId ? updated : f)) }
              : tb,
          ),
        );
      } else {
        const created = await apiClient.createTableField(tbl.id, {
          key: slugifyFieldKey(name),
          name,
          field_type: type,
          options_json: fieldOptionsJson,
        });
        animateLayout(160);
        tables.update((list) =>
          list.map((tb) => (tb.id === tbl.id ? { ...tb, fields: [...tb.fields, created] } : tb)),
        );
      }
      editingFieldId.set(null);
      newFieldName.set("");
      newFieldOptions.set("");
      newFieldRelationTarget.set("");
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
          <View class="h-[54px] px-4 flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">{t("tables.title")}</Text>
            <Button
              testID="tables-create-table-btn"
              accessibilityLabel={t("tables.newTable")}
              tooltip={<ToneTooltip label={t("tables.newTable")} />}
              style={MOTION.press}
              class="h-8 w-8 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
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
      <View class="flex-1 flex-col overflow-hidden bg-background">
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
          {/* Unified Notion Page Chrome (Cover + Icon + 45px Top Bar + Bold Database Title + Single-row View Bar) */}
          <WorkspacePageChrome
            breadcrumbs={tableBreadcrumbs()}
            breadcrumbsTestID="tables-breadcrumbs"
            contentMaxWidthClass="w-full"
            headerPaddingClass="px-6"
            icon={effectiveIcon()}
            coverUrl={effectiveCoverUrl()}
            coverPosition={effectiveCoverPosition()}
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

                    <Button
                      testID="tables-manage-fields-btn"
                      accessibilityLabel={t("tables.fields")}
                      tooltip={<ToneTooltip label={t("tables.fields")} />}
                      style={MOTION.press}
                      class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => {
                        editingFieldId.set(null);
                        newFieldName.set("");
                        newFieldOptions.set("");
                        fieldError.set(null);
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
                      <ToneIcon name="settings" size={14} class="tint-ink-secondary" />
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
                      <ToneIcon name="x" size={13} class="tint-ink-tertiary" />
                    </Button>

                    <View class="w-[1px] h-4 bg-border mx-0.5" />

                    <ToneButton
                      label={t("tables.newRecord")}
                      variant="primary"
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

          {/* On-demand Filter Row */}
          <If when={filterBarOpen()}>
            <View class="flex-row items-center gap-2.5 px-5 py-2 border-b border-border bg-surface">
              <ToneInput
                class="w-[220px]"
                value={searchRaw()}
                placeholder={t("tables.filterPlaceholder")}
                autoFocus={true}
                testID="tables-search-input"
                onChange={(v) => searchRaw.set(v)}
                onCommittedChange={(v) => searchCommitted.set(v)}
              />
              <View class="w-[152px]">
                <StyledSelect
                  items={filterSelectItems()}
                  value={filterFieldKey()}
                  accessibilityLabel={t("tables.filterByFieldA11y")}
                  testID="tables-filter-field-select"
                  onChange={(value) => filterFieldKey.set(value ?? "__all__")}
                />
              </View>
              <If when={filterFieldKey() !== "__all__"}>
                <ToneInput
                  class="w-[180px]"
                  value={filterValueRaw()}
                  placeholder={t("tables.matchValuePlaceholder")}
                  testID="tables-filter-value-input"
                  onChange={(v) => filterValueRaw.set(v)}
                  onCommittedChange={(v) => filterValueCommitted.set(v)}
                />
              </If>
              <If when={Boolean(searchRaw() || filterValueRaw() || filterFieldKey() !== "__all__" || tableSort())}>
                <ToneButton
                  label={t("common.reset")}
                  variant="ghost"
                  size="sm"
                  onPress={() => {
                    searchRaw.set("");
                    searchCommitted.set("");
                    filterFieldKey.set("__all__");
                    filterValueRaw.set("");
                    filterValueCommitted.set("");
                    tableSort.set(null);
                  }}
                />
              </If>
            </View>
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

          {/* View 1: Full-width Virtualized DataTable + Bottom Aggregation Bar */}
          <If when={viewMode() === "grid"}>
            <View class="flex-1 w-full flex-col overflow-hidden" testID="tables-grid-view">
              <DataTable
                class="flex-1 w-full"
                columns={dataTableColumns()}
                data={dataTableRows()}
                rowHeight={40}
                headerHeight={38}
                sort={tableSort()}
                rowSelectable={true}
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
                  headerCell: "px-3 text-xs font-medium text-ink-secondary border-r border-border",
                  headerContent: "flex-row items-center justify-between gap-1 text-xs font-medium text-ink-secondary",
                  headerCellSorted: "text-foreground",
                  sortIndicator: "text-ink-tertiary ml-1",
                  sortAscending: "text-foreground",
                  sortDescending: "text-foreground",
                  resizeHandle: "bg-border",
                  row: "bg-background border-b border-border",
                  rowHover: "bg-tint-group",
                  rowSelected: "bg-tint-field",
                  rowActive: "bg-tint-strong",
                  cell: "px-3 text-sm text-foreground border-r border-border",
                  cellSelected: "bg-tint-field text-foreground",
                  cellActive: "bg-tint-strong text-foreground",
                  selectionFill: "bg-tint-field",
                  selectionOutline: "border-ring",
                  empty: "bg-background text-ink-secondary",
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
                    const tbl = activeTable();
                    const colKey =
                      selObj?.key ??
                      (typeof colIdx === "number" ? tbl?.fields[colIdx]?.key : undefined);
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
                  const target = visibleRecords()[row];
                  if (target) openRowDrawer(target);
                }}
                onRowPress={({ row, clicks }) => {
                  const target = visibleRecords()[row];
                  if (!target) return;
                  selectGridRowForEdit(row);
                  if (clicks >= 2) openRowDrawer(target);
                }}
                empty={
                  <View class="p-8 items-center">
                    <Text class="text-sm text-ink-secondary">{t("tables.noRecords")}</Text>
                  </View>
                }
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
                                        class="px-2 py-0.5 rounded-[6px] bg-tint-group hover:bg-tint-field active:scale-[0.98]"
                                        onPress={() => void handleKanbanMoveStatus(rec(), opt())}
                                      >
                                        <Text class="text-xs text-ink-secondary">{`→ ${opt()}`}</Text>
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
              records={records()}
            />
          </If>
          </WorkspacePageChrome>
        </If>
      </View>

      {/* Row-as-Page Drawer */}
      <ToneSheet
        open={Boolean(drawerRecord())}
        title={
          drawerRecord() && activeTable()
            ? getRecordTitle(drawerRecord()!, activeTable()!.fields)
            : t("tables.recordDetail")
        }
        subtitle={activeTable()?.name ?? ""}
        widthClass="w-[520px]"
        onClose={closeRowDrawer}
        headerActions={
          <ToneButton
            label="Markdown"
            variant="ghost"
            size="sm"
            testID="tables-row-copy-md"
            onPress={() => void handleCopyObsidianProjection()}
          />
        }
        footer={
          <View class="flex-row items-center justify-between w-full">
            <ToneButton
              label={t("common.delete")}
              variant="ghost"
              size="sm"
              testID="tables-row-delete-btn"
              onPress={handleDeleteDrawerRecord}
            />
            <View class="flex-row items-center gap-2">
              <ToneButton label={t("common.cancel")} variant="ghost" onPress={closeRowDrawer} />
              <ToneButton
                label={t("common.save")}
                variant="primary"
                busy={drawerSaving()}
                testID="tables-row-save-btn"
                onPress={() => void handleSaveRowDrawer()}
              />
            </View>
          </View>
        }
      >
        <View class="gap-2.5" testID="tables-row-sheet-body">
          <Each
            of={activeTable()?.fields ?? []}
            key={(f) => `${drawerRecord()?.id ?? ""}:${f.key}`}
          >
            {(field) => (
              <View class="gap-1">
                <Text class="text-xs font-medium text-ink-secondary">{field().name}</Text>
                <RowPropertyControl
                  field={field()}
                  initialValue={drawerDraftCells()[field().key]}
                  onValueChange={(key, val) => {
                    drawerDraftCells.update((prev) => ({ ...prev, [key]: val }));
                  }}
                  onOpenRelation={(link) => {
                    closeRowDrawer();
                    openRelationLink(link);
                  }}
                />
              </View>
            )}
          </Each>
        </View>

        <View class="gap-2 pt-3 border-t border-border">
          <Text class="text-xs font-medium text-ink-tertiary">{t("tables.body")}</Text>
          <View style={G2} class="rounded-[12px] bg-surface p-3 min-h-[180px]">
            <RichEditor
              class="min-h-[160px]"
              editor={rowEditorSession}
              editable={true}
              placeholder={t("tables.bodyPlaceholder")}
              accessibilityLabel={t("tables.bodyEditorA11y")}
              testID="tables-row-rich-editor"
              classes={{
                root: "text-foreground",
                content: "text-foreground",
                caret: "bg-foreground",
                placeholder: "text-ink-tertiary",
                selection: "bg-tint-strong",
                nodes: {
                  "heading[level=1]": "text-xl font-semibold text-foreground",
                  "heading[level=2]": "text-lg font-semibold text-foreground",
                  paragraph: "text-sm text-foreground",
                  codeBlock: "bg-code-bg rounded-md p-2.5 font-mono text-xs text-foreground",
                },
                marks: {
                  bold: "font-semibold text-foreground",
                  code: "bg-code-bg px-1 rounded-sm font-mono text-xs text-foreground",
                  link: "text-cobalt underline",
                },
              }}
              onCompositionChange={({ composing }) => drawerComposing.set(composing)}
            />
          </View>
        </View>
      </ToneSheet>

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
              if (v) newFieldType.set(v as TableFieldType);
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
        <If when={newFieldType() === "relation"}>
          <ToneInput
            label={t("tables.relationTargetLabel")}
            value={newFieldRelationTarget()}
            placeholder={t("tables.relationTargetPlaceholder")}
            testID="tables-relation-target-input"
            onChange={(v) => newFieldRelationTarget.set(v)}
          />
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
