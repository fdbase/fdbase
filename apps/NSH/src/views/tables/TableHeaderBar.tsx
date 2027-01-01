/**
 * TableHeaderBar — Notion-style database title + single-row view / saved-view / action bar
 * rendered inside the `WorkspacePageChrome` header slot of `TableCanvas`.
 *
 * All state lives in `TableCanvas`; this component only reads reactive accessors inside JSX
 * and never snapshots `props.*` at top level so NSH fine-grained reactivity is preserved.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedBcp47, resolvedLocale, t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import type { TableSavedView, TableSchema, TableViewMode } from "../../lib/types";
import {
  animateLayout,
  MOTION,
  ToneButton,
  ToneIcon,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneTooltip,
} from "../../ui";
import { chromeCopy } from "../workspace/chrome/chromeI18n";
import { HiddenColumnsPopover } from "./TableColumnHeaderMenu";
import type { ExtendedFieldMeta, ExtendedTableSavedView } from "./tableContract";

function dashboardViewLabel(): string {
  const translated = (t as (key: string) => string)("tables.view.dashboard");
  if (translated && translated !== "tables.view.dashboard") return translated;
  return resolvedBcp47().toLowerCase().startsWith("zh") ? "仪表盘" : "Dashboard";
}

export const viewSegments = (): readonly ToneSegmentedItem<TableViewMode>[] => {
  const zh = resolvedBcp47().toLowerCase().startsWith("zh");
  return [
    { value: "grid", label: t("tables.view.grid"), testID: "tables-view-tab-grid" },
    { value: "kanban", label: t("tables.view.kanban"), testID: "tables-view-tab-kanban" },
    { value: "gallery", label: t("tables.view.gallery"), testID: "tables-view-tab-gallery" },
    { value: "calendar", label: t("tables.view.calendar"), testID: "tables-view-tab-calendar" },
    { value: "gantt", label: zh ? "甘特图" : "Gantt", testID: "tables-view-tab-gantt" },
    { value: "form", label: zh ? "表单" : "Form", testID: "tables-view-tab-form" },
    { value: "dashboard", label: dashboardViewLabel(), testID: "tables-view-tab-dashboard" },
  ];
};

export interface TableHeaderBarProps {
  activeTable: () => TableSchema | null;
  viewMode: () => TableViewMode;
  savedViews: () => ExtendedTableSavedView[];
  activeSavedViewId: () => string | null;
  filterBarOpen: () => boolean;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  hiddenColumnKeys: () => string[];
  hierarchyEnabled?: () => boolean;
  viewLocked?: () => boolean;
  personalView?: () => boolean;
  onToggleHierarchy?: () => void;
  onToggleViewLock?: () => void;
  onTogglePersonalView?: () => void;
  onViewModeChange: (mode: TableViewMode) => void;
  onResetToDefaultView: () => void;
  onApplySavedView: (view: ExtendedTableSavedView) => void;
  onDeleteSavedView: (view: TableSavedView) => void;
  onOpenSaveView: () => void;
  onToggleFilterBar: () => void;
  onToggleColumn: (fieldKey: string) => void;
  onRestoreAllColumns: () => void;
  onOpenFieldManager: () => void;
  onOpenImport: () => void;
  onExportCsv: () => void | Promise<void>;
  onExportObsidian: () => void | Promise<void>;
  onRequestRename: () => void;
  onRequestDelete: () => void;
  onRequestCreateRecord: () => void;
}

export function TableHeaderBar(props: TableHeaderBarProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";

  return (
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
          {props.activeTable()?.name ?? ""}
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
            value={props.viewMode}
            accessibilityLabel={t("tables.viewSwitchA11y")}
            onChange={(mode) => props.onViewModeChange(mode)}
          />

          <View class="w-[1px] h-4 bg-border mx-1 shrink-0" />

          <Button
            testID="tables-saved-view-default"
            selected={props.activeSavedViewId() === null}
            style={MOTION.press}
            class={`px-2 py-0.5 rounded-[6px] shrink-0 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring ${
              props.activeSavedViewId() === null ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => props.onResetToDefaultView()}
          >
            <Text
              class={`text-xs ${
                props.activeSavedViewId() === null
                  ? "font-medium text-foreground"
                  : "text-ink-secondary"
              }`}
            >
              {t("tables.savedViews.default")}
            </Text>
          </Button>

          <Each of={props.savedViews()} key={(sv) => sv.id}>
            {(sv) => {
              const isActive = () => props.activeSavedViewId() === sv().id;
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
                    onPress={() => props.onApplySavedView(sv())}
                  >
                    <Text
                      class={`text-xs ${
                        isActive() ? "font-medium text-foreground" : "text-ink-secondary"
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
                    onPress={() => props.onDeleteSavedView(sv())}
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
            onPress={() => props.onOpenSaveView()}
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
              props.filterBarOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => {
              animateLayout(180);
              props.onToggleFilterBar();
            }}
          >
            <ToneIcon name="search" size={14} class="tint-ink-secondary" />
          </Button>

          <If when={props.viewMode() === "grid" && Boolean(props.onToggleHierarchy)}>
            <Button
              testID="tables-hierarchy-toggle-btn"
              accessibilityLabel={zh() ? "父子层级视图" : "Hierarchy tree"}
              tooltip={<ToneTooltip label={zh() ? "父子层级视图" : "Hierarchy tree"} />}
              style={MOTION.press}
              class={`h-7 w-7 rounded-[6px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                props.hierarchyEnabled?.() ? "bg-cobalt/15" : "hover:bg-tint-field"
              }`}
              onPress={() => props.onToggleHierarchy?.()}
            >
              <ToneIcon
                name="git-branch"
                size={14}
                class={props.hierarchyEnabled?.() ? "tint-cobalt" : "tint-ink-secondary"}
              />
            </Button>
          </If>

          <If when={Boolean(props.onToggleViewLock)}>
            <Button
              testID="tables-view-lock-btn"
              accessibilityLabel={
                props.viewLocked?.()
                  ? zh() ? "解锁视图" : "Unlock view"
                  : zh() ? "锁定视图" : "Lock view"
              }
              tooltip={
                <ToneTooltip
                  label={
                    props.viewLocked?.()
                      ? zh() ? "视图已锁定（点击解锁）" : "View locked (click to unlock)"
                      : zh() ? "锁定当前视图" : "Lock view"
                  }
                />
              }
              style={MOTION.press}
              class={`h-7 w-7 rounded-[6px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                props.viewLocked?.() ? "bg-warning/18" : "hover:bg-tint-field"
              }`}
              onPress={() => props.onToggleViewLock?.()}
            >
              <ToneIcon
                name="lock"
                size={13}
                class={props.viewLocked?.() ? "tint-warning" : "tint-ink-secondary"}
              />
            </Button>
          </If>

          <If when={Boolean(props.onTogglePersonalView)}>
            <Button
              testID="tables-view-personal-btn"
              accessibilityLabel={zh() ? "切换个人视图" : "Toggle personal view"}
              tooltip={
                <ToneTooltip
                  label={
                    props.personalView?.()
                      ? zh() ? "个人视图（仅自己可见）" : "Personal view (only me)"
                      : zh() ? "转为个人视图" : "Make personal view"
                  }
                />
              }
              style={MOTION.press}
              class={`h-7 w-7 rounded-[6px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                props.personalView?.() ? "bg-cobalt/15" : "hover:bg-tint-field"
              }`}
              onPress={() => props.onTogglePersonalView?.()}
            >
              <ToneIcon
                name="users"
                size={13}
                class={props.personalView?.() ? "tint-cobalt" : "tint-ink-secondary"}
              />
            </Button>
          </If>

          <If when={props.viewMode() === "grid" && (props.activeTable()?.fields.length ?? 0) > 0}>
            <HiddenColumnsPopover
              fields={props.activeTable()?.fields ?? []}
              fieldMetaByKey={props.fieldMetaByKey()}
              hiddenKeys={props.hiddenColumnKeys()}
              onToggleColumn={(key) => props.onToggleColumn(key)}
              onRestoreAll={() => props.onRestoreAllColumns()}
            />
          </If>

          <Button
            testID="tables-manage-fields-btn"
            accessibilityLabel={t("tables.fields")}
            tooltip={<ToneTooltip label={t("tables.fields")} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onOpenFieldManager()}
          >
            <ToneIcon name="blocks" size={14} class="tint-ink-secondary" />
          </Button>

          <Button
            testID="tables-import-btn"
            accessibilityLabel={zh() ? "导入 CSV / JSON" : "Import CSV / JSON"}
            tooltip={<ToneTooltip label={zh() ? "导入 CSV / JSON" : "Import CSV / JSON"} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onOpenImport()}
          >
            <ToneIcon name="upload" size={14} class="tint-ink-secondary" />
          </Button>

          <Button
            testID="tables-export-csv-btn"
            accessibilityLabel={zh() ? "导出 CSV" : "Export CSV"}
            tooltip={<ToneTooltip label={zh() ? "导出 CSV" : "Export CSV"} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => void props.onExportCsv()}
          >
            <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary" />
          </Button>

          <Button
            testID="tables-export-obsidian-btn"
            accessibilityLabel={t("tables.exportObsidian")}
            tooltip={<ToneTooltip label={t("tables.exportObsidian")} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => void props.onExportObsidian()}
          >
            <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
          </Button>

          <Button
            testID="tables-rename-table-btn"
            accessibilityLabel={t("common.rename")}
            tooltip={<ToneTooltip label={t("common.rename")} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onRequestRename()}
          >
            <ToneIcon name="pencil" size={14} class="tint-ink-secondary" />
          </Button>

          <Button
            testID="tables-delete-table-btn"
            accessibilityLabel={t("common.delete")}
            tooltip={<ToneTooltip label={t("common.delete")} />}
            style={MOTION.press}
            class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
            onPress={() => props.onRequestDelete()}
          >
            <ToneIcon name="trash-2" size={13} class="tint-ink-tertiary" />
          </Button>

          <View class="w-[1px] h-4 bg-border mx-0.5" />

          <ToneButton
            label={t("tables.newRecord")}
            variant={props.viewMode() === "dashboard" ? "secondary" : "primary"}
            size="sm"
            testID="tables-create-record-btn"
            onPress={() => props.onRequestCreateRecord()}
          />
        </View>
      </View>
    </View>
  );
}
