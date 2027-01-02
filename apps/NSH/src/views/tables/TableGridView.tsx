/**
 * TableGridView.tsx — Modular Grid view:
 * - Full-width virtualized `DataTable` + W19 Excel-grade inline/popover cell editing
 * - Upgraded Grouped Grid keeping column headers & inline editability
 * - Opt-in inline edit bar (`TableInlineEditBar`) & per-column aggregation chips (`ColumnAggChip`)
 * - Pagination "Load More" footer control preserving `total`
 */
import { computed, type JSX, type KeyEvent, Scroll, signal, Text, View } from "nsh";
import {
  Button,
  DataTable,
  type DataTableColumn,
  type DataTableRef,
  type DataTableSelection,
  type DataTableSort,
  type DataTableSortDirection,
} from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import {
  type ColumnAggregationSummary,
  computeTableAggregations,
  type RelationLinkItem,
  type TableGroupByConfig,
} from "../workspace/workspaceData";
import { TableColumnHeaderCell } from "./TableColumnHeaderMenu";
import {
  type ExtendedFieldMeta,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  type SpaceMemberOption,
} from "./tableContract";
import { type TableGroupedSection, toggleGroupCollapsed } from "./TableFilterSortBar";
import type { ComputedCellCacheEntry } from "./tableFormulaEngine";
import { type GridCellRange, TableGridCellEditor } from "./TableGridCellEditor";
import { canHideColumn, type GridCellCoord } from "./tableGridHelpers";
import {
  ColumnAggChip,
  type ColumnAggMode,
  TableInlineEditBar,
} from "./TableGridSubbars";
import { TableHierarchyGridView } from "./TableHierarchyGridView";
import { TableInlineNewRowFooter } from "./TableInlineCell";

export interface TableGridViewProps {
  spaceId: string;
  table: TableSchema;
  siblingTables: readonly TableSchema[];
  visibleFields: readonly TableField[];
  visibleRecords: readonly TableRecord[];
  enrichedVisibleRecords: readonly TableRecord[];
  totalRecords: number;
  loadedRecordCount: number;
  hasMoreRecords: boolean;
  loadingMore: boolean;
  loading: boolean;
  dataTableColumns: DataTableColumn[];
  dataTableRows: Record<string, string>[];
  tableSort: DataTableSort | null;
  tableSelection: DataTableSelection | null;
  groupByConfig: TableGroupByConfig | null;
  groupedGridSections: readonly TableGroupedSection[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers: readonly SpaceMemberOption[];
  computedCellMap: ReadonlyMap<string, ComputedCellCacheEntry>;
  hiddenColumnKeys: readonly string[];
  frozenColumnKeys: readonly string[];
  focusedCell: () => GridCellCoord | null;
  selectionRange: () => GridCellRange | null;
  editingCell: () => GridCellCoord | null;
  editSeedText: () => string | null;
  inlineBarOpen: boolean;
  selectedGridRecord: TableRecord | null;
  activeInlineField: TableField | null;
  inlineEditValue: string;
  inlineBoolValue: boolean;
  inlineSaving: boolean;
  inlineCreatingRow: boolean;
  hierarchyEnabled?: boolean;
  onBindDataTableRef: (ref: DataTableRef | null) => void;
  onGridKeyDown: (e: KeyEvent) => void;
  onGroupByChange: (next: TableGroupByConfig | null) => void;
  onColumnSort: (key: string, dir: DataTableSortDirection | null) => void;
  onInsertColumn: (field: TableField, side: "left" | "right") => void;
  onToggleFreeze: (key: string) => void;
  onHideColumn: (key: string) => void;
  onEditField: (field: TableField) => void;
  onBatchAiFill?: (field: TableField) => void;
  onRequestDeleteField: (field: TableField) => void;
  onConfirmedDeleteField: (field: TableField) => void;
  onFocusCell: (row: number, col: number) => void;
  onStartEdit: (row: number, col: number, seedText?: string | null) => void;
  onCommitEdit: (
    rec: TableRecord,
    field: TableField,
    nextVal: TableCellValue,
    navAfter?: "commitDown" | "next" | "prev" | "stay",
  ) => void;
  onCancelEdit: (row: number, col: number) => void;
  onToggleBoolean: (rec: TableRecord, field: TableField, next: boolean) => void;
  onTriggerButton?: (rec: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell?: (rec: TableRecord, field: TableField) => Promise<void> | void;
  onAddChildRecord?: (parentRec: TableRecord) => Promise<void> | void;
  onClearParent?: (rec: TableRecord) => Promise<void> | void;
  onEnsureRelatedRecords: (tableId: string) => void;
  onEnsureFieldOption: (field: TableField, optionLabel: string) => Promise<boolean>;
  onOpenRowPage: (rec: TableRecord) => void;
  onOpenRelation: (link: RelationLinkItem) => void;
  onImeChange: (composing: boolean) => void;
  onSelectionChange: (selection: DataTableSelection | null) => void;
  onSortChange: (sort: DataTableSort | null) => void;
  onColumnResize: (key: string, width: number) => void;
  onRowActivate: (row: number) => void;
  onDoublePress: (row?: number, col?: number) => void;
  onRowPress: (row: number, col: number, clicks: number) => void;
  onCreateInlineRow: (primaryValue: string) => Promise<boolean>;
  onLoadMoreRecords: () => void;
  onOpenInlineBar: () => void;
  onCloseInlineBar: () => void;
  onSelectInlineField: (rec: TableRecord, field: TableField) => void;
  onInlineEditValueChange: (v: string) => void;
  onInlineQuickSave: () => void;
  onInlineSaveCellValue: (field: TableField, nextVal: TableCellValue) => void;
}

export function TableGridView(props: TableGridViewProps): JSX.Element {
  const aggModes = signal<Record<string, ColumnAggMode>>({});
  const zh = () => resolvedLocale() === "zh-CN";

  const visibleAggregations = computed<ColumnAggregationSummary[]>(() =>
    computeTableAggregations([...props.visibleFields], [...props.enrichedVisibleRecords]),
  );

  const visibleRowIndexById = computed<Map<string, number>>(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < props.visibleRecords.length; i += 1) {
      map.set(props.visibleRecords[i].id, i);
    }
    return map;
  });

  const footerRowCountLabel = computed<string>(() => {
    const shown = props.visibleRecords.length;
    if (props.hasMoreRecords && props.totalRecords > props.loadedRecordCount) {
      return zh()
        ? `已加载 ${props.loadedRecordCount} / 共 ${props.totalRecords} 行`
        : `${props.loadedRecordCount} of ${props.totalRecords} rows`;
    }
    return t("tables.agg.totalRows", { count: shown });
  });

  return (
    <View
      class="flex-1 w-full flex-col overflow-hidden"
      testID="tables-grid-view"
      focusable={true}
      onKeyDown={props.onGridKeyDown}
    >
      <If when={props.inlineBarOpen && Boolean(props.selectedGridRecord) && Boolean(props.activeInlineField)}>
        <TableInlineEditBar
          table={props.table}
          record={props.selectedGridRecord!}
          activeField={props.activeInlineField!}
          editValue={props.inlineEditValue}
          boolValue={props.inlineBoolValue}
          saving={props.inlineSaving}
          onClose={props.onCloseInlineBar}
          onSelectField={props.onSelectInlineField}
          onEditValueChange={props.onInlineEditValueChange}
          onQuickSave={props.onInlineQuickSave}
          onSaveCellValue={props.onInlineSaveCellValue}
          onOpenRowPage={props.onOpenRowPage}
          onOpenRelation={props.onOpenRelation}
        />
      </If>

      {/* W21 Upgraded Grouped Grid: Keeps Column Headers + Full Inline/Popover Cell Editability */}
      <If when={Boolean(props.groupByConfig?.field && props.groupedGridSections.length > 0)}>
        <Scroll class="flex-1" contentClass="p-4 gap-3" testID="tables-grouped-grid-view">
          <Each of={[...props.groupedGridSections]} key={(sec) => sec.key}>
            {(sec) => (
              <View class="rounded-[10px] border border-border bg-background overflow-hidden">
                <Button
                  testID={`tables-group-header-${sec().key}`}
                  style={MOTION.hover}
                  class="w-full h-9 px-3 bg-surface border-b border-border flex-row items-center justify-between gap-2 hover:bg-tint-field"
                  onPress={() => {
                    if (props.groupByConfig) {
                      props.onGroupByChange(toggleGroupCollapsed(props.groupByConfig, sec().key));
                    }
                  }}
                >
                  <View class="flex-row items-center gap-2">
                    <ToneIcon
                      name={sec().collapsed ? "chevron-right" : "chevron-down"}
                      size={13}
                      class="tint-ink-secondary"
                    />
                    <Text class="text-base font-semibold text-foreground">{sec().label}</Text>
                    <ToneBadge label={`${sec().records.length}`} tone="neutral" />
                  </View>
                </Button>

                <If when={!sec().collapsed}>
                  <View class="flex-col">
                    <View class="h-8 flex-row items-center bg-surface/70 border-b border-border">
                      <Each of={[...props.visibleFields]} key={(f) => `gh-${sec().key}-${f.key}`}>
                        {(fld, colIdx) => (
                          <View
                            class={`${colIdx() === 0 ? "flex-[2]" : "flex-1"} min-w-[110px] h-full px-2.5 flex-row items-center gap-1.5 border-r border-border/60`}
                          >
                            <ToneIcon
                              name={resolveExtendedFieldIcon(
                                resolveExtendedFieldKind(fld(), props.fieldMetaByKey[fld().key]),
                              )}
                              size={11}
                              class="tint-ink-tertiary shrink-0"
                            />
                            <Text class="text-sm font-medium text-ink-secondary truncate">
                              {fld().name}
                            </Text>
                          </View>
                        )}
                      </Each>
                    </View>

                    <Each of={sec().records} key={(r) => `${sec().key}:${r.id}`}>
                      {(rec) => {
                        const globalRowIdx = () => visibleRowIndexById().get(rec().id) ?? 0;
                        return (
                          <View
                            testID={`tables-group-row-${rec().id}`}
                            class="h-10 flex-row items-center border-b border-border/60 hover:bg-tint-group"
                          >
                            <Each of={[...props.visibleFields]} key={(f) => `${rec().id}:${f.key}`}>
                              {(fld, colIdx) => (
                                <Button
                                  class={`${colIdx() === 0 ? "flex-[2]" : "flex-1"} min-w-[110px] h-full border-r border-border/60 flex-row items-center`}
                                  onPress={() => {
                                    props.onFocusCell(globalRowIdx(), colIdx());
                                    props.onStartEdit(globalRowIdx(), colIdx(), null);
                                  }}
                                >
                                  <TableGridCellEditor
                                    row={globalRowIdx()}
                                    column={colIdx()}
                                    spaceId={props.spaceId}
                                    field={fld()}
                                    record={rec()}
                                    allFields={props.table.fields}
                                    fieldMeta={props.fieldMetaByKey[fld().key]}
                                    siblingTables={props.siblingTables}
                                    relatedRecordsByTable={props.relatedRecordsByTable}
                                    spaceMembers={props.spaceMembers}
                                    computedCellMap={props.computedCellMap}
                                    isPrimaryColumn={colIdx() === 0}
                                    focusedCell={props.focusedCell}
                                    selectionRange={props.selectionRange}
                                    editingCell={props.editingCell}
                                    editSeedText={props.editSeedText}
                                    onFocusCell={props.onFocusCell}
                                    onStartEdit={props.onStartEdit}
                                    onCommitEdit={props.onCommitEdit}
                                    onCancelEdit={props.onCancelEdit}
                                    onToggleBoolean={props.onToggleBoolean}
                                    onEnsureRelatedRecords={props.onEnsureRelatedRecords}
                                    onEnsureFieldOption={props.onEnsureFieldOption}
                                    onOpenRowPage={props.onOpenRowPage}
                                    onOpenRelation={props.onOpenRelation}
                                    onImeChange={props.onImeChange}
                                  />
                                </Button>
                              )}
                            </Each>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
            )}
          </Each>
        </Scroll>
      </If>

      {/* Parent-Child Hierarchy Tree Grid Mode */}
      <If when={!props.groupByConfig?.field && Boolean(props.hierarchyEnabled)}>
        <TableHierarchyGridView
          spaceId={props.spaceId}
          table={props.table}
          siblingTables={props.siblingTables}
          visibleFields={props.visibleFields}
          visibleRecords={props.visibleRecords}
          fieldMetaByKey={props.fieldMetaByKey}
          relatedRecordsByTable={props.relatedRecordsByTable}
          spaceMembers={props.spaceMembers}
          computedCellMap={props.computedCellMap}
          focusedCell={props.focusedCell}
          selectionRange={props.selectionRange}
          editingCell={props.editingCell}
          editSeedText={props.editSeedText}
          onFocusCell={props.onFocusCell}
          onStartEdit={props.onStartEdit}
          onCommitEdit={props.onCommitEdit}
          onCancelEdit={props.onCancelEdit}
          onToggleBoolean={props.onToggleBoolean}
          onTriggerButton={props.onTriggerButton}
          onAiFillCell={props.onAiFillCell}
          onAddChildRecord={(parent) => props.onAddChildRecord?.(parent)}
          onClearParent={(rec) => props.onClearParent?.(rec)}
          onEnsureRelatedRecords={props.onEnsureRelatedRecords}
          onEnsureFieldOption={props.onEnsureFieldOption}
          onOpenRowPage={props.onOpenRowPage}
          onOpenRelation={props.onOpenRelation}
          onImeChange={props.onImeChange}
        />
      </If>

      {/* Primary Virtualized DataTable */}
      <If when={!props.groupByConfig?.field && !props.hierarchyEnabled}>
        <DataTable
          ref={props.onBindDataTableRef}
          class="flex-1 w-full"
          columns={props.dataTableColumns}
          data={props.dataTableRows}
          rowHeight={40}
          headerHeight={38}
          sort={props.tableSort}
          rowSelectable={true}
          cellSelectable={true}
          rowHeader={false}
          selection={props.tableSelection}
          resizableColumns={true}
          stripe={false}
          loading={props.loading}
          accessibilityLabel={t("tables.gridA11y", {
            name: props.table.name || t("tables.defaultGridName"),
          })}
          testID="tables-datatable"
          classes={{
            root: "bg-background text-foreground w-full",
            header: "bg-surface border-b border-border",
            headerCell: "px-1 text-sm font-medium text-ink-secondary border-r border-border",
            headerContent: "flex-row items-center justify-between gap-1 text-sm font-medium text-ink-secondary",
            headerCellSorted: "text-foreground",
            sortIndicator: "text-ink-tertiary ml-1",
            sortAscending: "text-foreground",
            sortDescending: "text-foreground",
            resizeHandle: "bg-border",
            row: "bg-background border-b border-border",
            rowHover: "bg-tint-group",
            rowSelected: "bg-tint-field/60",
            rowActive: "bg-tint-field",
            cell: "px-0 text-base text-foreground border-r border-border",
            cellSelected: "bg-tint-field/70 text-foreground",
            cellActive: "bg-tint-field text-foreground",
            selectionFill: "bg-tint-field",
            selectionOutline: "border-ring",
            empty: "bg-background text-ink-secondary",
          }}
          renderHeaderCell={(header) => {
            const field =
              props.visibleFields[header.column] ??
              props.table.fields.find((f) => f.key === header.key);
            if (!field) {
              return <Text class="text-sm font-medium text-ink-secondary truncate">{header.title}</Text>;
            }
            const activeSort = props.tableSort;
            const dir = activeSort && activeSort.key === field.key ? (activeSort.direction ?? null) : null;
            return (
              <TableColumnHeaderCell
                field={field}
                fieldMeta={props.fieldMetaByKey[field.key]}
                sortDirection={dir}
                isFrozen={props.frozenColumnKeys.includes(field.key)}
                canHide={canHideColumn(props.table.fields, props.hiddenColumnKeys, field.key)}
                onSort={props.onColumnSort}
                onInsertColumn={props.onInsertColumn}
                onToggleFreeze={props.onToggleFreeze}
                onHideColumn={props.onHideColumn}
                onEditField={props.onEditField}
                onBatchAiFill={props.onBatchAiFill}
                onRequestDeleteField={props.onRequestDeleteField}
                onConfirmedDeleteField={props.onConfirmedDeleteField}
              />
            );
          }}
          renderCell={(cell) => {
            const rec = props.visibleRecords[cell.row];
            const field = props.visibleFields[cell.column];
            if (!rec || !field) {
              return (
                <View class="flex-1 px-2.5 justify-center">
                  <Text class="text-base text-foreground truncate">{cell.text}</Text>
                </View>
              );
            }
            return (
              <TableGridCellEditor
                row={cell.row}
                column={cell.column}
                spaceId={props.spaceId}
                field={field}
                record={rec}
                allFields={props.table.fields}
                fieldMeta={props.fieldMetaByKey[field.key]}
                siblingTables={props.siblingTables}
                relatedRecordsByTable={props.relatedRecordsByTable}
                spaceMembers={props.spaceMembers}
                computedCellMap={props.computedCellMap}
                isPrimaryColumn={cell.column === 0}
                focusedCell={props.focusedCell}
                selectionRange={props.selectionRange}
                editingCell={props.editingCell}
                editSeedText={props.editSeedText}
                onFocusCell={props.onFocusCell}
                onStartEdit={props.onStartEdit}
                onCommitEdit={props.onCommitEdit}
                onCancelEdit={props.onCancelEdit}
                onToggleBoolean={props.onToggleBoolean}
                onTriggerButton={props.onTriggerButton}
                onAiFillCell={props.onAiFillCell}
                onEnsureRelatedRecords={props.onEnsureRelatedRecords}
                onEnsureFieldOption={props.onEnsureFieldOption}
                onOpenRowPage={props.onOpenRowPage}
                onOpenRelation={props.onOpenRelation}
                onImeChange={props.onImeChange}
              />
            );
          }}
          onSelectionChange={({ selection }) => props.onSelectionChange(selection)}
          onSortChange={({ sort }) => props.onSortChange(sort)}
          onColumnResize={({ key, width }) => props.onColumnResize(key, width)}
          onRowActivate={({ row }) => props.onRowActivate(row)}
          onDoublePress={({ target }) =>
            props.onDoublePress(target.row ?? undefined, target.column ?? undefined)
          }
          onRowPress={({ row, column, clicks }) =>
            props.onRowPress(row, typeof column === "number" && column >= 0 ? column : 0, clicks)
          }
          empty={
            <View class="p-8 items-center">
              <Text class="text-sm text-ink-secondary">{t("tables.noRecords")}</Text>
            </View>
          }
        />
      </If>

      <TableInlineNewRowFooter
        busy={props.inlineCreatingRow}
        primaryFieldName={
          (props.table.fields.find((f) => f.type === "text") ?? props.table.fields[0])?.name ??
          t("tables.recordTitleLabel")
        }
        onCreateRow={props.onCreateInlineRow}
      />

      {/* Bottom Aggregation + Pagination Footer Bar (aligned strictly to visible columns) */}
      <View
        class="h-9 flex-row items-center justify-between px-5 border-t border-border bg-surface gap-4 shrink-0"
        testID="tables-aggregation-bar"
      >
        <View class="flex-row items-center gap-3 flex-1 min-w-0 overflow-hidden">
          <Text class="text-sm font-medium text-ink-secondary tabular-nums shrink-0" testID="tables-agg-count">
            {footerRowCountLabel()}
          </Text>
          <Each of={visibleAggregations()} key={(agg) => agg.fieldKey}>
            {(agg) => {
              const fld = () => props.visibleFields.find((f) => f.key === agg().fieldKey);
              return (
                <If when={Boolean(fld())}>
                  <ColumnAggChip
                    field={fld()!}
                    records={props.enrichedVisibleRecords}
                    defaultSummary={agg()}
                    mode={aggModes()[agg().fieldKey] ?? "default"}
                    onModeChange={(next) =>
                      aggModes.update((prev) => ({ ...prev, [agg().fieldKey]: next }))
                    }
                  />
                </If>
              );
            }}
          </Each>
        </View>

        <View class="flex-row items-center gap-2 shrink-0">
          <If when={props.hasMoreRecords}>
            <ToneButton
              label={
                zh()
                  ? `加载更多 (${props.totalRecords - props.loadedRecordCount})`
                  : `Load more (${props.totalRecords - props.loadedRecordCount})`
              }
              variant="secondary"
              size="sm"
              busy={props.loadingMore}
              testID="tables-load-more-btn"
              onPress={props.onLoadMoreRecords}
            />
          </If>

          <If when={props.visibleRecords.length > 0 && !props.inlineBarOpen}>
            <ToneButton
              label={t("common.edit")}
              variant="ghost"
              size="sm"
              testID="tables-quick-inline-btn"
              onPress={props.onOpenInlineBar}
            />
          </If>
        </View>
      </View>
    </View>
  );
}
