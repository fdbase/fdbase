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
  TableSchema,
  WidgetSize,
} from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneEmpty, ToneIcon, ToneSegmented, ToneSheet } from "../../ui";
import { getPluginDisplayLabel } from "./defaults";
import { resolveIconName } from "./WidgetPrimitives";

export interface WidgetGallerySheetProps {
  open: boolean;
  sources: CanvasSourcesResponse;
  tables: TableSchema[];
  onClose: () => void;
  onAddWidget: (widget: Omit<CanvasWidgetItem, "id" | "x" | "y">) => void;
  onOpenPlugins?: () => void;
}

type GalleryTab = "builtin" | "table" | "plugin";
type ChartKind = "bar" | "line" | "area" | "donut";
type AggOp = "count" | "sum" | "avg" | "min" | "max";

export function WidgetGallerySheet(props: WidgetGallerySheetProps): JSX.Element {
  const activeTab = signal<GalleryTab>("builtin");
  const selectedSizeMap = signal<Record<string, WidgetSize>>({});

  // Table widget configurator state
  const selectedTableId = signal<string>("");
  const tableChartType = signal<ChartKind>("bar");
  const tableAggOp = signal<AggOp>("count");
  const tableGroupBy = signal<string>("");
  const tableSize = signal<WidgetSize>("2x1");

  const activeTable = computed<TableSchema | null>(() => {
    const id = selectedTableId();
    if (id) {
      const found = props.tables.find((tb) => tb.id === id);
      if (found) return found;
    }
    return props.tables[0] ?? null;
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
    props.onAddWidget({
      source_id: `table.${tbl.id}`,
      title: tbl.name,
      icon: "table-2",
      size: tableSize(),
      supported_sizes: ["1x1", "2x1", "2x2"],
      appearance: { surface: "default" },
      uri: `fdb://space/tables/${tbl.id}`,
      config: {
        table_id: tbl.id,
        chart_type: tableChartType(),
        agg_op: tableAggOp(),
        group_by: tableGroupBy() || null,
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
                <Text class="text-xs font-medium text-ink-tertiary">
                  {t("widget.tableSelectLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={props.tables} key={(tb) => tb.id}>
                    {(tb) => {
                      const isSelected = activeTable()?.id === tb().id;
                      return (
                        <Button
                          testID={`gallery-table-pick-${tb().id}`}
                          style={MOTION.press}
                          class={`px-2.5 py-1.5 rounded-[10px] ${
                            isSelected ? "bg-foreground" : "bg-tint-group hover:bg-tint-field"
                          }`}
                          onPress={() => {
                            selectedTableId.set(tb().id);
                            tableGroupBy.set("");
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
                <Text class="text-xs font-medium text-ink-tertiary">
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

              {/* Aggregation Operator */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-tertiary">
                  {t("widget.tableAggOp")}
                </Text>
                <ToneSegmented
                  value={tableAggOp}
                  items={[
                    { value: "count", label: t("widget.agg.count") },
                    { value: "sum", label: t("widget.agg.sum") },
                    { value: "avg", label: t("widget.agg.avg") },
                  ]}
                  onChange={(v) => tableAggOp.set(v as AggOp)}
                />
              </View>

              {/* Group-by Field */}
              <If when={(activeTable()?.fields.length ?? 0) > 0}>
                <View class="gap-1.5">
                  <Text class="text-xs font-medium text-ink-tertiary">
                    {t("widget.tableGroupBy")}
                  </Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    <Button
                      class={`px-2 py-1 rounded-[8px] ${
                        tableGroupBy() === ""
                          ? "bg-foreground"
                          : "bg-tint-group hover:bg-tint-field"
                      }`}
                      onPress={() => tableGroupBy.set("")}
                    >
                      <Text
                        class={`text-xs ${
                          tableGroupBy() === "" ? "text-background" : "text-foreground"
                        }`}
                      >
                        {t("widget.tableGroupNone")}
                      </Text>
                    </Button>
                    <Each of={activeTable()?.fields ?? []} key={(f) => f.key}>
                      {(field) => {
                        const active = tableGroupBy() === field().key;
                        return (
                          <Button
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
                <Text class="text-xs font-medium text-ink-tertiary">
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
