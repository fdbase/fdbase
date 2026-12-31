/**
 * TablesView — Real `core.tables` 4-view Data Workbench (Grid / Kanban / Gallery / Calendar).
 *
 * Motion & E2E Craft:
 * - Native sliding `Tabs` indicator (`indicatorClass`) for smooth top-aligned view transitions
 * - Real Table create/rename/delete, Field add/rename/delete/resize persistence (exact 8 server types)
 * - Real inline quick-edit strip for selected grid row + Kanban one-click status movement
 * - Full-width virtualized `DataTable` (`grow` columns, `40px` rows) + Row-as-Page `ToneSheet` (`RichEditor`)
 */
import { cleanup, Clipboard, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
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
  newItemRequest,
  pushToast,
  toastUndo,
} from "../lib/store";
import type {
  TableField,
  TableFieldType,
  TableRecord,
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
import { t } from "../lib/i18n";
import { StyledSelect } from "./workspace/StyledSelect";
import {
  buildRecordMarkdownProjection,
  formatCellValue,
  getRecordTitle,
  getTableStarterPresets,
  groupRecordsByCalendar,
  groupRecordsByKanban,
  slugifyFieldKey,
  sortAndFilterRecords,
  stripMarkdownSummary,
  type TableStarterPreset,
} from "./workspace/workspaceData";

const viewSegments = (): readonly ToneSegmentedItem<TableViewMode>[] => [
  { value: "grid", label: t("tables.view.grid"), testID: "tables-view-tab-grid" },
  { value: "kanban", label: t("tables.view.kanban"), testID: "tables-view-tab-kanban" },
  { value: "gallery", label: t("tables.view.gallery"), testID: "tables-view-tab-gallery" },
  { value: "calendar", label: t("tables.view.calendar"), testID: "tables-view-tab-calendar" },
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
];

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
}): JSX.Element {
  const textValue = signal<string>(
    props.initialValue === null || props.initialValue === undefined
      ? ""
      : Array.isArray(props.initialValue)
        ? props.initialValue.join(", ")
        : String(props.initialValue),
  );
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

  return (
    <ToneInput
      value={textValue()}
      placeholder={t("tables.inputFieldPlaceholder", { name: props.field.name })}
      accessibilityLabel={props.field.name}
      onChange={(v) => {
        textValue.set(v);
        if (props.field.type === "number") {
          const parsed = v.trim() === "" ? null : Number(v);
          props.onValueChange(
            props.field.key,
            parsed !== null && Number.isFinite(parsed) ? parsed : null,
          );
        } else if (props.field.type === "multi_select") {
          const arr = v
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          props.onValueChange(props.field.key, arr);
        } else {
          props.onValueChange(props.field.key, v);
        }
      }}
    />
  );
}

export function TablesView(): JSX.Element {
  const tables = signal<TableSchema[]>([]);
  const activeTableId = signal<string | null>(null);
  const records = signal<TableRecord[]>([]);
  const loading = signal<boolean>(true);
  const viewMode = signal<TableViewMode>("grid");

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

  // Inline quick-edit bar for selected DataTable row
  const selectedRowIndex = signal<number | null>(null);
  const inlineEditValue = signal<string>("");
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

  const loadRecordsForTable = async (tableId: string) => {
    loading.set(true);
    tableSelection.set(null);
    selectedRowIndex.set(null);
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
    const routeTableId = activeRouteParams().tableId;
    const currentId = activeTableId();
    const chosen =
      (routeTableId ? list.find((t) => t.id === routeTableId) : null) ??
      (currentId ? list.find((t) => t.id === currentId) : null) ??
      list[0] ??
      null;
    if (chosen) {
      activeTableId.set(chosen.id);
      viewMode.set(chosen.default_view ?? "grid");
      await loadRecordsForTable(chosen.id);
    } else {
      activeTableId.set(null);
      records.set([]);
      loading.set(false);
    }
  };

  effect(() => {
    const spaceId = activeSpaceId();
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadTablesForSpace(spaceId));
  });

  let lastNewSeq = newItemRequest().seq;
  effect(() => {
    const req = newItemRequest();
    if (req.seq !== lastNewSeq) {
      lastNewSeq = req.seq;
      if (req.route === "tables") {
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

  const selectTable = (tbl: TableSchema) => {
    activeTableId.set(tbl.id);
    viewMode.set(tbl.default_view ?? "grid");
    tableSort.set(null);
    selectedRowIndex.set(null);
    filterFieldKey.set("__all__");
    filterValueRaw.set("");
    filterValueCommitted.set("");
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

  const handleInlineQuickSave = async () => {
    const tbl = activeTable();
    const rec = selectedGridRecord();
    if (!tbl || !rec) return;
    const primaryField = tbl.fields.find((f) => f.type === "text") ?? tbl.fields[0];
    if (!primaryField) return;
    const nextVal = inlineEditValue().trim();
    if (!nextVal) return;
    inlineSaving.set(true);
    const nextCells = { ...rec.cells, [primaryField.key]: nextVal };
    try {
      const updated = await apiClient.updateTableRecord(tbl.id, rec.id, {
        cells: nextCells,
      });
      records.update((list) => list.map((r) => (r.id === rec.id ? updated : r)));
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.updateFailed"),
        severity: "danger",
      });
    } finally {
      inlineSaving.set(false);
    }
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
    const editId = editingFieldId();
    try {
      if (editId) {
        const updated = await apiClient.updateTableField(tbl.id, editId, {
          name,
          field_type: type,
          options_json:
            (type === "select" || type === "multi_select") && opts.length > 0
              ? { options: opts }
              : undefined,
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
          options_json:
            (type === "select" || type === "multi_select") && opts.length > 0
              ? { options: opts }
              : undefined,
        });
        animateLayout(160);
        tables.update((list) =>
          list.map((tb) => (tb.id === tbl.id ? { ...tb, fields: [...tb.fields, created] } : tb)),
        );
      }
      editingFieldId.set(null);
      newFieldName.set("");
      newFieldOptions.set("");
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
      {/* Left 272px Codync Table Roster */}
      <View class="w-[272px] bg-sidebar border-r border-border flex-col">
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
          {/* Single-row 54px Header with Native Sliding Tabs Indicator */}
          <View class="h-[54px] flex-row items-center justify-between px-5 border-b border-border gap-3">
            <View class="flex-row items-center gap-3">
              <Text class="text-base font-semibold text-foreground" testID="tables-active-name">
                {activeTable()?.name ?? ""}
              </Text>

              <ToneSegmented
                items={viewSegments()}
                value={viewMode}
                accessibilityLabel={t("tables.viewSwitchA11y")}
                onChange={(mode) => viewMode.set(mode)}
              />
            </View>

            <View class="flex-row items-center gap-2">
              <Button
                testID="tables-filter-toggle"
                accessibilityLabel={t("tables.filterRecords")}
                tooltip={<ToneTooltip label={t("tables.filterRecords")} />}
                style={MOTION.press}
                class={`h-8 w-8 rounded-full border border-border items-center justify-center active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring ${filterBarOpen() ? "bg-tint-strong" : "hover:bg-tint-field"}`}
                onPress={() => {
                  animateLayout(180);
                  filterBarOpen.update((v) => !v);
                }}
              >
                <ToneIcon name="search" size={14} />
              </Button>
              <ToneButton
                label={t("tables.exportObsidian")}
                variant="ghost"
                size="sm"
                testID="tables-export-obsidian-btn"
                onPress={() => void handleExportTableObsidian()}
              />
              <ToneButton
                label={t("tables.fields")}
                variant="ghost"
                size="sm"
                testID="tables-manage-fields-btn"
                onPress={() => {
                  editingFieldId.set(null);
                  newFieldName.set("");
                  newFieldOptions.set("");
                  fieldError.set(null);
                  fieldDialogOpen.set(true);
                }}
              />
              <ToneButton
                label={t("common.rename")}
                variant="ghost"
                size="sm"
                testID="tables-rename-table-btn"
                onPress={() => {
                  const tbl = activeTable();
                  if (!tbl) return;
                  renameTableName.set(tbl.name);
                  renameTableError.set(null);
                  renameTableOpen.set(true);
                }}
              />
              <ToneButton
                label={t("common.delete")}
                variant="ghost"
                size="sm"
                testID="tables-delete-table-btn"
                onPress={() => {
                  const tbl = activeTable();
                  if (tbl) deleteTableTarget.set(tbl);
                }}
              />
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

          {/* Inline Quick-Edit Bar (appears when a Grid row is selected) */}
          <If when={viewMode() === "grid" && Boolean(selectedGridRecord())}>
            <View
              class="flex-row items-center gap-2 px-5 py-2 border-b border-border bg-surface"
              testID="tables-inline-edit-bar"
            >
              <ToneInput
                class="flex-1 max-w-[360px]"
                value={inlineEditValue()}
                placeholder={t("tables.quickEditPlaceholder")}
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
          </If>

          {/* View 1: Full-width Virtualized DataTable */}
          <If when={viewMode() === "grid"}>
            <View class="flex-1 w-full overflow-hidden" testID="tables-grid-view">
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
                onSelectionChange={({ selection }) => tableSelection.set(selection)}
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
                  if (selectedRowIndex() === null) animateLayout(160);
                  selectedRowIndex.set(row);
                  const tbl = activeTable();
                  if (tbl) {
                    inlineEditValue.set(getRecordTitle(target, tbl.fields));
                  }
                  if (clicks >= 2) openRowDrawer(target);
                }}
                empty={
                  <View class="p-8 items-center">
                    <Text class="text-sm text-ink-secondary">{t("tables.noRecords")}</Text>
                  </View>
                }
              />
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

          {/* View 3: Gallery Cards */}
          <If when={viewMode() === "gallery"}>
            <Scroll class="flex-1" contentClass="p-5" testID="tables-gallery-view">
              <View class="flex-row flex-wrap gap-3.5">
                <Each of={visibleRecords()} key={(r) => r.id}>
                  {(rec) => (
                    <Button
                      testID={`tables-gallery-card-${rec().id}`}
                      accessibilityLabel={t("tables.openRecordA11y", {
                        title: getRecordTitle(rec(), activeTable()?.fields ?? []),
                      })}
                      style={MOTION.press}
                      class="rounded-[16px] bg-surface p-4 gap-2.5 w-[280px] items-start hover:bg-tint-field active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring"
                      onPress={() => openRowDrawer(rec())}
                    >
                      <Text class="text-sm font-semibold text-foreground">
                        {getRecordTitle(rec(), activeTable()?.fields ?? [])}
                      </Text>
                      <View class="gap-1 w-full">
                        <Each of={(activeTable()?.fields ?? []).slice(1, 4)} key={(f) => f.key}>
                          {(field) => (
                            <View class="flex-row items-center justify-between gap-2">
                              <Text class="text-xs text-ink-tertiary">{field().name}</Text>
                              <Text class="text-xs text-foreground tabular-nums truncate">
                                {formatCellValue(field(), rec().cells[field().key]) || "—"}
                              </Text>
                            </View>
                          )}
                        </Each>
                      </View>
                      <If when={Boolean(rec().body_markdown?.trim())}>
                        <Text class="text-xs text-ink-secondary line-clamp-2">
                          {stripMarkdownSummary(rec().body_markdown, 80)}
                        </Text>
                      </If>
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
