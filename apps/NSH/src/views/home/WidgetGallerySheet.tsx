/**
 * WidgetGallerySheet — Right-side ToneSheet for discovering & adding widgets.
 * Grouped into 3 categories: Standard Blocks (通用积木), Tables (多维表格),
 * and Plugin Widgets (插件小组件), with table chart/aggregation/group-by builder
 * and discrete size selection.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type {
  CanvasSourcesResponse,
  CanvasWidgetItem,
  CanvasWidgetSourceItem,
  TableField,
  TableSchema,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneEmpty, ToneIcon, ToneSegmented, ToneSheet } from "../../ui";
import { getPluginDisplayLabel } from "./defaults";
import { resolveIconName } from "./WidgetPrimitives";

export type GalleryTab = "builtin" | "table" | "plugin";

export interface WidgetGallerySheetProps {
  open: boolean;
  sources: CanvasSourcesResponse;
  tables: TableSchema[];
  onClose: () => void;
  onAddWidget: (widget: Omit<CanvasWidgetItem, "id" | "x" | "y">) => void;
  onOpenPlugins?: () => void;
  /** Optional pre-selected table ID (e.g. for single-table Dashboard view reuse). */
  defaultTableId?: string;
  /** Optional initial category tab when opening the gallery. */
  defaultTab?: GalleryTab;
}

type ChartKind = "bar" | "line" | "area" | "donut";
type AggOp = "count" | "sum" | "avg" | "min" | "max";

const GROUPABLE_FIELD_TYPES = new Set([
  "select",
  "multi_select",
  "date",
  "text",
  "boolean",
]);

function resolveTableFieldType(field: TableField): string {
  const raw = (field as TableField & { field_type?: string }).field_type ?? field.type;
  return String(raw || "text").toLowerCase();
}

export function filterNumericTableFields(fields: readonly TableField[]): TableField[] {
  return fields.filter((f) => resolveTableFieldType(f) === "number");
}

export function filterGroupableTableFields(fields: readonly TableField[]): TableField[] {
  return fields.filter((f) => GROUPABLE_FIELD_TYPES.has(resolveTableFieldType(f)));
}

export function WidgetGallerySheet(props: WidgetGallerySheetProps): JSX.Element {
  const activeTab = signal<GalleryTab>(
    props.defaultTab ?? (props.defaultTableId ? "table" : "builtin"),
  );
  const selectedSizeMap = signal<Record<string, WidgetSize>>({});

  // Table widget configurator state
  const selectedTableId = signal<string>(props.defaultTableId ?? "");
  const tableChartType = signal<ChartKind>("bar");
  const tableAggOp = signal<AggOp>("count");
  const tableMetricField = signal<string>("");
  const tableGroupBy = signal<string>("");
  const tableSize = signal<WidgetSize>("2x1");
  const tableSurface = signal<WidgetSurface>("default");

  const activeTable = computed<TableSchema | null>(() => {
    const id = selectedTableId() || props.defaultTableId || "";
    if (id) {
      const found = props.tables.find((tb) => tb.id === id);
      if (found) return found;
    }
    return props.tables[0] ?? null;
  });

  // Strict field-type guards: numeric-only for metric aggregation, categorical/date/text/bool for grouping
  const numericFields = computed<TableField[]>(() =>
    filterNumericTableFields(activeTable()?.fields ?? []),
  );
  const groupableFields = computed<TableField[]>(() =>
    filterGroupableTableFields(activeTable()?.fields ?? []),
  );

  const effectiveAggOp = computed<AggOp>(() => {
    const op = tableAggOp();
    if (op !== "count" && numericFields().length === 0) return "count";
    return op;
  });

  const effectiveMetricField = computed<string>(() => {
    if (effectiveAggOp() === "count") return "";
    const nums = numericFields();
    if (nums.length === 0) return "";
    const current = tableMetricField();
    return nums.some((f) => f.key === current) ? current : nums[0].key;
  });

  const effectiveGroupBy = computed<string>(() => {
    const current = tableGroupBy();
    if (!current) return "";
    return groupableFields().some((f) => f.key === current) ? current : "";
  });

  const getSelectedSize = (src: CanvasWidgetSourceItem): WidgetSize => {
    return selectedSizeMap()[src.source_id] ?? src.default_size;
  };

  const setSelectedSize = (sourceId: string, size: WidgetSize) => {
    selectedSizeMap.update((m) => ({ ...m, [sourceId]: size }));
  };

  const handleAddSource = (src: CanvasWidgetSourceItem) => {
    if (src.enabled === false) return;
    props.onAddWidget({
      source_id: src.source_id,
      title: src.title,
      icon: src.icon,
      size: getSelectedSize(src),
      supported_sizes: src.supported_sizes,
      appearance: src.default_appearance ?? { surface: "default" },
      uri: src.uri,
      config: src.default_config ? { ...src.default_config } : undefined,
    });
    props.onClose();
  };

  const corePluginSources = computed<CanvasWidgetSourceItem[]>(() =>
    props.sources.plugins.filter((p) => !p.plugin_id || p.plugin_id.startsWith("core.")),
  );
  const externalPluginSources = computed<CanvasWidgetSourceItem[]>(() =>
    props.sources.plugins.filter((p) => Boolean(p.plugin_id && !p.plugin_id.startsWith("core."))),
  );

  const handleAddTableWidget = () => {
    const tbl = activeTable();
    if (!tbl) return;
    const op = effectiveAggOp();
    const metricField = effectiveMetricField() || null;
    const groupBy = effectiveGroupBy() || null;
    props.onAddWidget({
      source_id: `table.${tbl.id}`,
      title: tbl.name,
      icon: "table-2",
      size: tableSize(),
      supported_sizes: ["1x1", "2x1", "2x2"],
      appearance: { surface: tableSurface() },
      uri: `fdb://space/tables/${tbl.id}`,
      config: {
        table_id: tbl.id,
        chart_type: tableChartType(),
        agg_op: op,
        agg_field: metricField,
        group_by: groupBy,
        aggregate: {
          group_by: groupBy ? { field: groupBy } : null,
          metrics: [
            {
              alias: "value",
              op,
              field: op === "count" ? null : metricField,
            },
          ],
          limit: 12,
        },
      },
    });
    props.onClose();
  };

  return (
    <ToneSheet
      open={props.open}
      title={t("widget.galleryTitle")}
      subtitle={t("widget.gallerySubtitle")}
      side="right"
      onClose={() => props.onClose()}
    >
      <View class="gap-4 pb-4" testID="widget-gallery-sheet">
        <ToneSegmented
          value={activeTab}
          items={[
            { value: "builtin", label: t("widget.group.builtin") },
            { value: "table", label: t("widget.group.table") },
            { value: "plugin", label: t("widget.group.plugin") },
          ]}
          onChange={(v) => activeTab.set(v as GalleryTab)}
        />

        <If when={activeTab() === "builtin"}>
          <If
            when={props.sources.builtins.length > 0}
            else={<ToneEmpty title={t("common.empty")} />}
          >
            <View class="gap-2.5">
              <Each of={props.sources.builtins} key={(item) => item.source_id}>
                {(src) => {
                  const sizes =
                    src().supported_sizes.length > 0
                      ? src().supported_sizes
                      : [src().default_size];
                  return (
                    <View
                      testID={`gallery-source-${src().source_id}`}
                      style={G2}
                      class="rounded-[16px] bg-surface border border-border/60 p-3.5 gap-3"
                    >
                      <View class="flex-row items-start justify-between gap-2">
                        <View class="flex-row items-center gap-2 flex-1 min-w-0">
                          <ToneIcon name={resolveIconName(src().icon, "blocks")} size={16} />
                          <View class="flex-1 min-w-0">
                            <Text class="text-sm font-medium text-foreground truncate">
                              {src().title}
                            </Text>
                            <If when={Boolean(src().description)}>
                              <Text class="text-xs text-ink-tertiary truncate">
                                {src().description ?? ""}
                              </Text>
                            </If>
                          </View>
                        </View>
                        <ToneButton
                          testID={`gallery-add-${src().source_id}`}
                          label={t("widget.addToHome")}
                          variant="primary"
                          size="sm"
                          onPress={() => handleAddSource(src())}
                        />
                      </View>

                      <View class="flex-row items-center gap-1.5 flex-wrap">
                        <Text class="text-[11px] text-ink-tertiary mr-1">
                          {t("widget.sizeLabel")}
                        </Text>
                        <Each of={sizes} key={(sz) => sz}>
                          {(sz) => {
                            const active = getSelectedSize(src()) === sz();
                            return (
                              <Button
                                style={MOTION.press}
                                class={`px-2 py-0.5 rounded-[7px] ${
                                  active
                                    ? "bg-foreground"
                                    : "bg-tint-group hover:bg-tint-field"
                                }`}
                                onPress={() => setSelectedSize(src().source_id, sz())}
                              >
                                <Text
                                  class={`text-[11px] font-medium ${
                                    active ? "text-background" : "text-foreground"
                                  }`}
                                >
                                  {sz()}
                                </Text>
                              </Button>
                            );
                          }}
                        </Each>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </If>
        </If>

        <If when={activeTab() === "table"}>
          <If
            when={props.tables.length > 0}
            else={<ToneEmpty title={t("widget.noTables")} />}
          >
            <View style={G2} class="rounded-[16px] bg-surface border border-border/60 p-4 gap-3.5">
              {/* Table Selector */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {t("widget.tableSelectLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={props.tables} key={(tb) => tb.id}>
                    {(tb) => {
                      const isSelected = activeTable()?.id === tb().id;
                      return (
                        <Button
                          testID={`gallery-table-pick-${tb().id}`}
                          accessibilityLabel={tb().name}
                          style={MOTION.press}
                          class={`px-2.5 py-1.5 rounded-[10px] ${
                            isSelected ? "bg-foreground" : "bg-tint-group hover:bg-tint-field"
                          }`}
                          onPress={() => {
                            selectedTableId.set(tb().id);
                            tableGroupBy.set("");
                            tableMetricField.set("");
                            if (filterNumericTableFields(tb().fields).length === 0) {
                              tableAggOp.set("count");
                            }
                          }}
                        >
                          <Text
                            class={`text-xs font-medium ${
                              isSelected ? "text-background" : "text-foreground"
                            }`}
                          >
                            {tb().name}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>

              {/* Chart Style */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {t("widget.tableChartType")}
                </Text>
                <ToneSegmented
                  value={tableChartType}
                  items={[
                    { value: "bar", label: t("widget.chart.bar") },
                    { value: "line", label: t("widget.chart.line") },
                    { value: "area", label: t("widget.chart.area") },
                    { value: "donut", label: t("widget.chart.donut") },
                  ]}
                  onChange={(v) => tableChartType.set(v as ChartKind)}
                />
              </View>

              {/* Aggregation Operator (always allows count; numeric ops require numeric columns) */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {t("widget.tableAggOp")}
                </Text>
                <ToneSegmented
                  value={effectiveAggOp}
                  items={
                    numericFields().length > 0
                      ? [
                          { value: "count", label: t("widget.agg.count") },
                          { value: "sum", label: t("widget.agg.sum") },
                          { value: "avg", label: t("widget.agg.avg") },
                          { value: "min", label: t("widget.agg.min") },
                          { value: "max", label: t("widget.agg.max") },
                        ]
                      : [{ value: "count", label: t("widget.agg.count") }]
                  }
                  onChange={(v) => {
                    const nextOp = v as AggOp;
                    tableAggOp.set(nextOp);
                    if (nextOp !== "count" && !effectiveMetricField() && numericFields().length > 0) {
                      tableMetricField.set(numericFields()[0].key);
                    }
                  }}
                />
              </View>

              {/* Numeric Metric Field Selector (strictly field_type === "number") */}
              <If when={effectiveAggOp() !== "count" && numericFields().length > 0}>
                <View class="gap-1.5" testID="gallery-table-metric-fields">
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={numericFields()} key={(f) => f.key}>
                      {(field) => {
                        const active = effectiveMetricField() === field().key;
                        return (
                          <Button
                            testID={`gallery-table-metric-${field().key}`}
                            accessibilityLabel={field().name}
                            style={MOTION.press}
                            class={`px-2 py-1 rounded-[8px] ${
                              active
                                ? "bg-foreground"
                                : "bg-tint-group hover:bg-tint-field"
                            }`}
                            onPress={() => tableMetricField.set(field().key)}
                          >
                            <Text
                              class={`text-xs ${
                                active ? "text-background" : "text-foreground"
                              }`}
                            >
                              {field().name}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              {/* Group-by Field (strictly select / multi_select / date / text / boolean) */}
              <If when={groupableFields().length > 0}>
                <View class="gap-1.5" testID="gallery-table-group-fields">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {t("widget.tableGroupBy")}
                  </Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Button
                      testID="gallery-table-group-none"
                      accessibilityLabel={t("widget.tableGroupNone")}
                      class={`px-2 py-1 rounded-[8px] ${
                        effectiveGroupBy() === ""
                          ? "bg-foreground"
                          : "bg-tint-group hover:bg-tint-field"
                      }`}
                      onPress={() => tableGroupBy.set("")}
                    >
                      <Text
                        class={`text-xs ${
                          effectiveGroupBy() === "" ? "text-background" : "text-foreground"
                        }`}
                      >
                        {t("widget.tableGroupNone")}
                      </Text>
                    </Button>
                    <Each of={groupableFields()} key={(f) => f.key}>
                      {(field) => {
                        const active = effectiveGroupBy() === field().key;
                        return (
                          <Button
                            testID={`gallery-table-group-${field().key}`}
                            accessibilityLabel={field().name}
                            class={`px-2 py-1 rounded-[8px] ${
                              active
                                ? "bg-foreground"
                                : "bg-tint-group hover:bg-tint-field"
                            }`}
                            onPress={() => tableGroupBy.set(field().key)}
                          >
                            <Text
                              class={`text-xs ${
                                active ? "text-background" : "text-foreground"
                              }`}
                            >
                              {field().name}
                            </Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              </If>

              {/* Size Picker */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {t("widget.sizeLabel")}
                </Text>
                <ToneSegmented
                  value={tableSize}
                  items={[
                    { value: "1x1", label: "1×1" },
                    { value: "2x1", label: "2×1" },
                    { value: "2x2", label: "2×2" },
                  ]}
                  onChange={(v) => tableSize.set(v as WidgetSize)}
                />
              </View>

              {/* Surface Style Picker (default vs inverted) */}
              <View class="gap-1.5" testID="gallery-table-surface">
                <ToneSegmented
                  value={tableSurface}
                  items={[
                    { value: "default", label: t("widget.menu.surfaceDefault") },
                    { value: "inverted", label: t("widget.menu.surfaceInverted") },
                  ]}
                  onChange={(v) => tableSurface.set(v as WidgetSurface)}
                />
              </View>

              <ToneButton
                testID="gallery-add-table-confirm"
                label={t("widget.addToHome")}
                variant="primary"
                size="md"
                onPress={handleAddTableWidget}
              />
            </View>
          </If>
        </If>

        <If when={activeTab() === "plugin"}>
          <If
            when={props.sources.plugins.length > 0}
            else={<ToneEmpty title={t("widget.noPlugins")} />}
          >
            <View class="gap-4" testID="gallery-plugin-list">
              <If when={corePluginSources().length > 0}>
                <View class="gap-2.5">
                  <Text class="text-[11px] font-medium text-ink-tertiary px-0.5">
                    {t("widget.plugin.coreGroup")}
                  </Text>
                  <Each of={corePluginSources()} key={(item) => item.source_id}>
                    {(src) => {
                      const sizes =
                        src().supported_sizes.length > 0
                          ? src().supported_sizes
                          : [src().default_size];
                      const isDisabled = src().enabled === false;
                      const pluginTag = getPluginDisplayLabel(src().plugin_id);
                      return (
                        <View
                          testID={`gallery-source-${src().source_id}`}
                          style={G2}
                          class={`rounded-[16px] bg-surface border border-border/60 p-3.5 gap-3 ${
                            isDisabled ? "opacity-80" : ""
                          }`}
                        >
                          <View class="flex-row items-start justify-between gap-2">
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <ToneIcon name={resolveIconName(src().icon, "blocks")} size={16} />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <View class="flex-row items-center gap-1.5 flex-wrap">
                                  <Text class="text-sm font-medium text-foreground truncate">
                                    {src().title}
                                  </Text>
                                  <If when={Boolean(pluginTag)}>
                                    <ToneBadge label={pluginTag} tone="neutral" />
                                  </If>
                                  <If when={isDisabled}>
                                    <ToneBadge
                                      label={t("widget.plugin.disabledBadge")}
                                      tone="warning"
                                    />
                                  </If>
                                </View>
                                <If when={Boolean(src().description)}>
                                  <Text class="text-xs text-ink-tertiary truncate">
                                    {src().description ?? ""}
                                  </Text>
                                </If>
                              </View>
                            </View>
                            <If
                              when={!isDisabled}
                              else={
                                <ToneButton
                                  testID={`gallery-open-plugins-${src().source_id}`}
                                  label={t("widget.plugin.openPluginCenter")}
                                  variant="secondary"
                                  size="sm"
                                  onPress={() => {
                                    props.onClose();
                                    props.onOpenPlugins?.();
                                  }}
                                />
                              }
                            >
                              <ToneButton
                                testID={`gallery-add-${src().source_id}`}
                                label={t("widget.addToHome")}
                                variant="primary"
                                size="sm"
                                onPress={() => handleAddSource(src())}
                              />
                            </If>
                          </View>

                          <View class="flex-row items-center gap-1.5 flex-wrap">
                            <Text class="text-[11px] text-ink-tertiary mr-1">
                              {t("widget.sizeLabel")}
                            </Text>
                            <Each of={sizes} key={(sz) => sz}>
                              {(sz) => {
                                const active = !isDisabled && getSelectedSize(src()) === sz();
                                return (
                                  <Button
                                    disabled={isDisabled}
                                    style={MOTION.press}
                                    class={`px-2 py-0.5 rounded-[7px] ${
                                      active
                                        ? "bg-foreground"
                                        : "bg-tint-group hover:bg-tint-field"
                                    }`}
                                    onPress={() => {
                                      if (!isDisabled) setSelectedSize(src().source_id, sz());
                                    }}
                                  >
                                    <Text
                                      class={`text-[11px] font-medium ${
                                        active ? "text-background" : "text-foreground"
                                      }`}
                                    >
                                      {sz()}
                                    </Text>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>

              <If when={externalPluginSources().length > 0}>
                <View class="gap-2.5">
                  <Text class="text-[11px] font-medium text-ink-tertiary px-0.5">
                    {t("widget.plugin.externalGroup")}
                  </Text>
                  <Each of={externalPluginSources()} key={(item) => item.source_id}>
                    {(src) => {
                      const sizes =
                        src().supported_sizes.length > 0
                          ? src().supported_sizes
                          : [src().default_size];
                      const isDisabled = src().enabled === false;
                      const pluginTag = getPluginDisplayLabel(src().plugin_id);
                      return (
                        <View
                          testID={`gallery-source-${src().source_id}`}
                          style={G2}
                          class={`rounded-[16px] bg-surface border border-border/60 p-3.5 gap-3 ${
                            isDisabled ? "opacity-80" : ""
                          }`}
                        >
                          <View class="flex-row items-start justify-between gap-2">
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <ToneIcon name={resolveIconName(src().icon, "blocks")} size={16} />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <View class="flex-row items-center gap-1.5 flex-wrap">
                                  <Text class="text-sm font-medium text-foreground truncate">
                                    {src().title}
                                  </Text>
                                  <If when={Boolean(pluginTag)}>
                                    <ToneBadge label={pluginTag} tone="neutral" />
                                  </If>
                                  <If when={isDisabled}>
                                    <ToneBadge
                                      label={t("widget.plugin.disabledBadge")}
                                      tone="warning"
                                    />
                                  </If>
                                </View>
                                <If when={Boolean(src().description)}>
                                  <Text class="text-xs text-ink-tertiary truncate">
                                    {src().description ?? ""}
                                  </Text>
                                </If>
                              </View>
                            </View>
                            <If
                              when={!isDisabled}
                              else={
                                <ToneButton
                                  testID={`gallery-open-plugins-${src().source_id}`}
                                  label={t("widget.plugin.openPluginCenter")}
                                  variant="secondary"
                                  size="sm"
                                  onPress={() => {
                                    props.onClose();
                                    props.onOpenPlugins?.();
                                  }}
                                />
                              }
                            >
                              <ToneButton
                                testID={`gallery-add-${src().source_id}`}
                                label={t("widget.addToHome")}
                                variant="primary"
                                size="sm"
                                onPress={() => handleAddSource(src())}
                              />
                            </If>
                          </View>

                          <View class="flex-row items-center gap-1.5 flex-wrap">
                            <Text class="text-[11px] text-ink-tertiary mr-1">
                              {t("widget.sizeLabel")}
                            </Text>
                            <Each of={sizes} key={(sz) => sz}>
                              {(sz) => {
                                const active = !isDisabled && getSelectedSize(src()) === sz();
                                return (
                                  <Button
                                    disabled={isDisabled}
                                    style={MOTION.press}
                                    class={`px-2 py-0.5 rounded-[7px] ${
                                      active
                                        ? "bg-foreground"
                                        : "bg-tint-group hover:bg-tint-field"
                                    }`}
                                    onPress={() => {
                                      if (!isDisabled) setSelectedSize(src().source_id, sz());
                                    }}
                                  >
                                    <Text
                                      class={`text-[11px] font-medium ${
                                        active ? "text-background" : "text-foreground"
                                      }`}
                                    >
                                      {sz()}
                                    </Text>
                                  </Button>
                                );
                              }}
                            </Each>
                          </View>
                        </View>
                      );
                    }}
                  </Each>
                </View>
              </If>
            </View>
          </If>
        </If>
      </View>
    </ToneSheet>
  );
}
