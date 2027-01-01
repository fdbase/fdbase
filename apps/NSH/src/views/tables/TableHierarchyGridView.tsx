/**
 * TableHierarchyGridView.tsx — Parent-Child indented Tree Grid view rendered when
 * `hierarchy_enabled` is ON: expand/collapse chevrons, depth indentation, inline cell
 * editing (`TableGridCellEditor`), "添加子记录" (`parent_record_id`), and "移出层级" (`clear_parent`).
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { TableCellValue, TableField, TableRecord, TableSchema } from "../../lib/types";
import { MOTION, ToneIcon } from "../../ui";
import type { RelationLinkItem } from "../workspace/workspaceData";
import {
  type ExtendedFieldMeta,
  resolveExtendedFieldIcon,
  resolveExtendedFieldKind,
  type SpaceMemberOption,
} from "./tableContract";
import type { ComputedCellCacheEntry } from "./tableFormulaEngine";
import { type GridCellRange, TableGridCellEditor } from "./TableGridCellEditor";
import type { GridCellCoord } from "./tableGridHelpers";
import {
  flattenRecordsHierarchy,
  toggleHierarchyCollapsed,
} from "./tableHierarchyHelpers";

export interface TableHierarchyGridViewProps {
  spaceId: string;
  table: TableSchema;
  siblingTables: readonly TableSchema[];
  visibleFields: readonly TableField[];
  visibleRecords: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  relatedRecordsByTable: Readonly<Record<string, readonly TableRecord[]>>;
  spaceMembers: readonly SpaceMemberOption[];
  computedCellMap: ReadonlyMap<string, ComputedCellCacheEntry>;
  focusedCell: () => GridCellCoord | null;
  selectionRange: () => GridCellRange | null;
  editingCell: () => GridCellCoord | null;
  editSeedText: () => string | null;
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
  onAddChildRecord: (parentRecord: TableRecord) => Promise<void> | void;
  onClearParent: (record: TableRecord) => Promise<void> | void;
  onEnsureRelatedRecords: (tableId: string) => void;
  onEnsureFieldOption: (field: TableField, optionLabel: string) => Promise<boolean>;
  onOpenRowPage: (rec: TableRecord) => void;
  onOpenRelation: (link: RelationLinkItem) => void;
  onImeChange: (composing: boolean) => void;
}

export function TableHierarchyGridView(props: TableHierarchyGridViewProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const collapsedIds = signal<string[]>([]);

  const treeRows = computed(() =>
    flattenRecordsHierarchy(props.visibleRecords, collapsedIds()),
  );

  const rowIndexById = computed<Map<string, number>>(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < props.visibleRecords.length; i += 1) {
      map.set(props.visibleRecords[i].id, i);
    }
    return map;
  });

  return (
    <Scroll class="flex-1" contentClass="flex-col" testID="tables-hierarchy-grid-view">
      {/* Header Row */}
      <View class="h-9 flex-row items-center bg-surface border-b border-border shrink-0">
        <Each of={[...props.visibleFields]} key={(f) => `th-h-${f.key}`}>
          {(fld, colIdx) => (
            <View
              class={`${colIdx() === 0 ? "flex-[2.4] min-w-[260px]" : "flex-1 min-w-[130px]"} h-full px-2.5 flex-row items-center gap-1.5 border-r border-border/60`}
            >
              <ToneIcon
                name={resolveExtendedFieldIcon(
                  resolveExtendedFieldKind(fld(), props.fieldMetaByKey[fld().key]),
                )}
                size={12}
                class="tint-ink-tertiary shrink-0"
              />
              <Text class="text-xs font-medium text-ink-secondary truncate">{fld().name}</Text>
            </View>
          )}
        </Each>
        <View class="w-[146px] h-full px-2 justify-center shrink-0">
          <Text class="text-xs font-medium text-ink-tertiary">
            {zh() ? "层级操作" : "Hierarchy"}
          </Text>
        </View>
      </View>

      {/* Flattened Indented Tree Rows */}
      <Each of={treeRows()} key={(item) => `hrow-${item.record.id}`}>
        {(item) => {
          const rec = () => item().record;
          const globalRowIdx = () => rowIndexById().get(rec().id) ?? 0;
          const indentPx = () => Math.min(item().depth, 6) * 20;
          return (
            <View
              testID={`tables-hierarchy-row-${rec().id}`}
              class="h-10 flex-row items-center border-b border-border/60 hover:bg-tint-group"
            >
              <Each of={[...props.visibleFields]} key={(f) => `hcell-${rec().id}-${f.key}`}>
                {(fld, colIdx) => (
                  <View
                    class={`${colIdx() === 0 ? "flex-[2.4] min-w-[260px]" : "flex-1 min-w-[130px]"} h-full border-r border-border/60 flex-row items-center overflow-hidden`}
                  >
                    <If when={colIdx() === 0}>
                      <View
                        style={{ paddingLeft: indentPx() + 6 }}
                        class="flex-row items-center shrink-0"
                      >
                        <If
                          when={item().hasChildren}
                          else={<View class="w-5 h-5 shrink-0" />}
                        >
                          <Button
                            testID={`tables-hierarchy-toggle-${rec().id}`}
                            accessibilityLabel={item().isCollapsed ? "Expand" : "Collapse"}
                            style={MOTION.press}
                            class="w-5 h-5 rounded-[4px] items-center justify-center hover:bg-tint-field active:scale-[0.92]"
                            onPress={() =>
                              collapsedIds.update((cur) => toggleHierarchyCollapsed(cur, rec().id))
                            }
                          >
                            <ToneIcon
                              name={item().isCollapsed ? "chevron-right" : "chevron-down"}
                              size={12}
                              class="tint-ink-secondary"
                            />
                          </Button>
                        </If>
                      </View>
                    </If>

                    <Button
                      class="flex-1 h-full flex-row items-center min-w-0"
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
                        onTriggerButton={props.onTriggerButton}
                        onAiFillCell={props.onAiFillCell}
                        onEnsureRelatedRecords={props.onEnsureRelatedRecords}
                        onEnsureFieldOption={props.onEnsureFieldOption}
                        onOpenRowPage={props.onOpenRowPage}
                        onOpenRelation={props.onOpenRelation}
                        onImeChange={props.onImeChange}
                      />
                    </Button>
                  </View>
                )}
              </Each>

              {/* Row Hierarchy Actions */}
              <View class="w-[146px] h-full px-1.5 flex-row items-center gap-1 shrink-0">
                <Button
                  testID={`tables-hierarchy-add-child-${rec().id}`}
                  style={MOTION.press}
                  class="px-1.5 py-0.5 rounded-[5px] bg-tint-field border border-border hover:bg-tint-strong active:scale-[0.95]"
                  onPress={() => void props.onAddChildRecord(rec())}
                >
                  <Text class="text-[11px] font-medium text-foreground">
                    {zh() ? "+ 子记录" : "+ Child"}
                  </Text>
                </Button>
                <If when={Boolean(rec().parent_record_id)}>
                  <Button
                    testID={`tables-hierarchy-clear-parent-${rec().id}`}
                    style={MOTION.press}
                    class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field active:scale-[0.95]"
                    onPress={() => void props.onClearParent(rec())}
                  >
                    <Text class="text-[11px] text-ink-secondary">
                      {zh() ? "移出层级" : "Outdent"}
                    </Text>
                  </Button>
                </If>
              </View>
            </View>
          );
        }}
      </Each>
    </Scroll>
  );
}
