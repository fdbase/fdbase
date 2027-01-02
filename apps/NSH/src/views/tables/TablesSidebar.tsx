/**
 * TablesSidebar — Left 272px Codync table roster (hidden when embedded in WorkspaceView).
 * Reads reactive accessors inside JSX without destructuring or snapshotting `props.*`.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { TableSchema } from "../../lib/types";
import { MOTION, ToneIcon, ToneTooltip } from "../../ui";

export interface TablesSidebarProps {
  hideSidebar?: boolean;
  tables: () => TableSchema[];
  activeTableId: () => string | null;
  onSelectTable: (table: TableSchema) => void;
  onCreateTable: () => void;
}

export function TablesSidebar(props: TablesSidebarProps): JSX.Element {
  return (
    <If when={!props.hideSidebar}>
      <View class="w-[272px] bg-sidebar border-r border-border flex-col" testID="tables-sidebar">
        <View class="h-[46px] px-4 flex-row items-center justify-between gap-2 border-b border-outline/40">
          <Text class="text-base font-semibold text-foreground">{t("tables.title")}</Text>
          <Button
            testID="tables-create-table-btn"
            accessibilityLabel={t("tables.newTable")}
            tooltip={<ToneTooltip label={t("tables.newTable")} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] border border-border items-center justify-center hover:bg-tint-field active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onCreateTable()}
          >
            <ToneIcon name="plus" size={14} />
          </Button>
        </View>
        <Scroll class="flex-1" contentClass="px-2 pb-3 gap-0.5">
          <If
            when={props.tables().length > 0}
            else={
              <View class="px-3 py-6">
                <Text class="text-xs text-ink-tertiary">{t("tables.emptyList")}</Text>
              </View>
            }
          >
            <Each of={props.tables()} key={(tb) => tb.id}>
              {(tbl) => (
                <Button
                  testID={`tables-roster-${tbl().id}`}
                  accessibilityLabel={t("tables.switchToA11y", { name: tbl().name })}
                  style={MOTION.press}
                  class={`flex-row items-center gap-2.5 px-3 py-2 rounded-[8px] active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring ${
                    props.activeTableId() === tbl().id ? "bg-tint-strong" : "hover:bg-tint-field"
                  }`}
                  onPress={() => props.onSelectTable(tbl())}
                >
                  <ToneIcon
                    name="table-2"
                    size={14}
                    class={props.activeTableId() === tbl().id ? "tint-foreground" : "tint-ink-tertiary"}
                  />
                  <Text
                    class={`text-base truncate flex-1 ${
                      props.activeTableId() === tbl().id ? "font-medium text-foreground" : "text-foreground"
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
  );
}
