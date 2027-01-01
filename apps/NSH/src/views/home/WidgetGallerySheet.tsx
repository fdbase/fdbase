/**
 * WidgetGallerySheet — Right-side ToneSheet for discovering & adding widgets.
 * Features:
 * - Real-time keyword search bar (with CJK IME guard & clear button) across builtins, tables, and plugins
 * - Monochrome added-count capsule (`已添加 · N`) per source card to prevent accidental duplicates
 * - Live table chart/aggregation/group-by summary preview strip
 * - 100% backward-compatible `builtin` / `table` / `plugin` tabs + optional `template` tab
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  CanvasSourcesResponse,
  CanvasWidgetItem,
  CanvasWidgetSourceItem,
  TableField,
  TableSchema,
  WidgetSize,
  WidgetSurface,
} from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  type ToneIconName,
  ToneSegmented,
  ToneSheet,
} from "../../ui";
import { getPluginDisplayLabel } from "./defaults";
import { resolveIconName } from "./WidgetPrimitives";

export type GalleryTab = "builtin" | "table" | "plugin" | "template";

export type GalleryTemplateId = "overview" | "focus" | "knowledge";

export interface WidgetGallerySheetProps {
  open: boolean;
  sources: CanvasSourcesResponse;
  tables: TableSchema[];
  onClose: () => void;
  onAddWidget: (widget: Omit<CanvasWidgetItem, "id" | "x" | "y">) => void;
  onOpenPlugins?: () => void;
  /** Optional list of widgets currently on the active canvas (shows `已添加 · N` count). */
  existingWidgets?: readonly CanvasWidgetItem[];
  /** Optional handler to switch the active canvas to a curated template layout. */
  onApplyTemplate?: (templateId: GalleryTemplateId) => void;
  /** Optional pre-selected table ID (e.g. for single-table Dashboard view reuse). */
  defaultTableId?: string;
  /** Optional initial category tab when opening the gallery. */
  defaultTab?: GalleryTab;
}

type ChartKind = "bar" | "line" | "area" | "donut";
type AggOp = "count" | "sum" | "avg" | "min" | "max";

interface TemplateCardSpec {
  id: GalleryTemplateId;
  icon: ToneIconName;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  metaZh: string;
  metaEn: string;
}

const TEMPLATE_SPECS: readonly TemplateCardSpec[] = [
  {
    id: "overview",
    icon: "layout-dashboard",
    titleZh: "综合总览",
    titleEn: "Workspace Overview",
    descZh: "日程、最近对话、自动触发器、文档、多维表与倒计时一站式排布",
    descEn: "Balanced view of schedule, chats, triggers, docs, tables, and countdown",
    metaZh: "7 张卡片 · 推荐默认",
    metaEn: "7 widgets · Recommended",
  },
  {
    id: "focus",
    icon: "target",
    titleZh: "专注模式",
    titleEn: "Focus Mode",
    descZh: "聚焦今日日程、待办清单与关键节点倒计时，减少信息干扰",
    descEn: "Distraction-free layout with schedule, checklist, and milestone countdown",
    metaZh: "3 张卡片 · 深度推进",
    metaEn: "3 widgets · Deep work",
  },
  {
    id: "knowledge",
    icon: "book-open",
    titleZh: "知识驾驶舱",
    titleEn: "Knowledge Cockpit",
    descZh: "集中呈现最近文档、置顶记忆、数据表概览与空间核心指标",
    descEn: "Centered on recent docs, pinned memories, tables overview, and workspace stats",
    metaZh: "4 张卡片 · 知识沉淀",
    metaEn: "4 widgets · Knowledge hub",
  },
];

const GROUPABLE_FIELD_TYPES = new Set([
  "select",
  "multi_select",
  "date",
  "text",
  "boolean",
]);

function isZhLocale(): boolean {
  return resolvedLocale() === "zh-CN";
}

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

function matchesKeyword(needle: string, fields: readonly (string | null | undefined)[]): boolean {
  if (!needle) return true;
  return fields.some((value) => Boolean(value) && String(value).toLowerCase().includes(needle));
}

export function WidgetGallerySheet(props: WidgetGallerySheetProps): JSX.Element {
  const activeTab = signal<GalleryTab>(
    props.defaultTab ?? (props.defaultTableId ? "table" : "builtin"),
  );
  const selectedSizeMap = signal<Record<string, WidgetSize>>({});

  // Independent real-time search state with CJK IME guard
  const searchQuery = signal<string>("");
  const searchFocused = signal<boolean>(false);
  const searchComposing = signal<boolean>(false);

  // Table widget configurator state
  const selectedTableId = signal<string>(props.defaultTableId ?? "");
  const tableChartType = signal<ChartKind>("bar");
  const tableAggOp = signal<AggOp>("count");
  const tableMetricField = signal<string>("");
  const tableGroupBy = signal<string>("");
  const tableSize = signal<WidgetSize>("2x1");
  const tableSurface = signal<WidgetSurface>("default");

  const normalizedQuery = computed(() => searchQuery().trim().toLowerCase());

  const addedCountMap = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const w of props.existingWidgets ?? []) {
      counts[w.source_id] = (counts[w.source_id] ?? 0) + 1;
    }
    return counts;
  });

  const getAddedCount = (sourceId: string): number => addedCountMap()[sourceId] ?? 0;

  const filteredBuiltins = computed<CanvasWidgetSourceItem[]>(() => {
    const q = normalizedQuery();
    if (!q) return props.sources.builtins;
    return props.sources.builtins.filter((src) =>
      matchesKeyword(q, [src.title, src.description, src.source_id]),
    );
  });

  const filteredTables = computed<TableSchema[]>(() => {
    const q = normalizedQuery();
    if (!q) return props.tables;
    return props.tables.filter((tb) =>
      matchesKeyword(q, [
        tb.name,
        tb.description,
        tb.id,
        ...tb.fields.map((f) => f.name),
      ]),
    );
  });

  const filteredPlugins = computed<CanvasWidgetSourceItem[]>(() => {
    const q = normalizedQuery();
    if (!q) return props.sources.plugins;
    return props.sources.plugins.filter((src) =>
      matchesKeyword(q, [
        src.title,
        src.description,
        src.source_id,
        src.plugin_id,
        getPluginDisplayLabel(src.plugin_id),
      ]),
    );
  });

  const activeTable = computed<TableSchema | null>(() => {
    const list = filteredTables();
    const id = selectedTableId() || props.defaultTableId || "";
    if (id) {
      const found = list.find((tb) => tb.id === id);
      if (found) return found;
    }
    return list[0] ?? null;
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

  const tableConfigSummary = computed<string>(() => {
    const zh = isZhLocale();
    const chartLabel = t(`widget.chart.${tableChartType()}`);
    const op = effectiveAggOp();
    const opLabel = t(`widget.agg.${op}`);
    const metricKey = effectiveMetricField();
    const metricName = numericFields().find((f) => f.key === metricKey)?.name;
    const aggSegment =
      op === "count" || !metricName ? opLabel : `${opLabel}(${metricName})`;

    const groupKey = effectiveGroupBy();
    const groupName = groupableFields().find((f) => f.key === groupKey)?.name;
    const parts: string[] = [chartLabel];
    if (groupName) {
      parts.push(zh ? `按${groupName}分组` : `By ${groupName}`);
    }
    parts.push(aggSegment);
    parts.push(tableSize());
    return parts.join(" · ");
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
    filteredPlugins().filter((p) => !p.plugin_id || p.plugin_id.startsWith("core.")),
  );
  const externalPluginSources = computed<CanvasWidgetSourceItem[]>(() =>
    filteredPlugins().filter((p) => Boolean(p.plugin_id && !p.plugin_id.startsWith("core."))),
  );

  const tabItems = computed(() => {
    const base = [
      { value: "builtin", label: t("widget.group.builtin") },
      { value: "table", label: t("widget.group.table") },
      { value: "plugin", label: t("widget.group.plugin") },
    ];
    if (props.onApplyTemplate) {
      base.push({
        value: "template",
        label: isZhLocale() ? "场景模板" : "Templates",
      });
    }
    return base;
  });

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
        {/* Real-time keyword search bar across builtins, tables, and plugins */}
        <View
          class={`h-[36px] rounded-[12px] bg-tint-field px-3 flex-row items-center gap-2 border ${
            searchFocused() ? "border-ring" : "border-transparent"
          }`}
          testID="gallery-search-bar"
        >
          <ToneIcon name="search" size={14} class="tint-ink-tertiary" />
          <View class="flex-1 min-w-0">
            <Input
              value={searchQuery()}
              placeholder={
                isZhLocale()
                  ? "搜索内置组件、多维表或插件…"
                  : "Search widgets, tables, or plugins…"
              }
              autoCorrect={false}
              spellCheck={false}
              accessibilityLabel={isZhLocale() ? "搜索组件" : "Search widgets"}
              testID="gallery-search-input"
              class="w-full text-xs text-foreground placeholder:text-ink-tertiary"
              onFocus={() => searchFocused.set(true)}
              onBlur={() => searchFocused.set(false)}
              onCompositionChange={({ composing }) => searchComposing.set(composing)}
              onChange={({ value }) => {
                if (searchComposing()) {
                  searchQuery.set(value);
                  return;
                }
                searchQuery.set(value);
              }}
            />
          </View>
          <If when={searchQuery().length > 0}>
            <Button
              testID="gallery-search-clear"
              accessibilityLabel={isZhLocale() ? "清空搜索" : "Clear search"}
              style={MOTION.press}
              class="w-5 h-5 rounded-full bg-tint-group items-center justify-center hover:bg-tint-field"
              onPress={() => searchQuery.set("")}
            >
              <ToneIcon name="x" size={11} class="tint-ink-secondary" />
            </Button>
          </If>
        </View>

        <ToneSegmented
          value={activeTab}
          items={tabItems()}
          onChange={(v) => activeTab.set(v as GalleryTab)}
        />

        <If when={activeTab() === "builtin"}>
          <If
            when={filteredBuiltins().length > 0}
            else={
              <ToneEmpty
                title={
                  normalizedQuery()
                    ? isZhLocale()
                      ? "未找到匹配的内置组件"
                      : "No matching builtin widgets"
                    : t("common.empty")
                }
              />
            }
          >
            <View class="gap-2.5">
              <Each of={filteredBuiltins()} key={(item) => item.source_id}>
                {(src) => {
                  const sizes =
                    src().supported_sizes.length > 0
                      ? src().supported_sizes
                      : [src().default_size];
                  const addedCount = () => getAddedCount(src().source_id);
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
                            <View class="flex-row items-center gap-1.5 flex-wrap">
                              <Text class="text-sm font-medium text-foreground truncate">
                                {src().title}
                              </Text>
                              <If when={addedCount() > 0}>
                                <View
                                  testID={`gallery-added-count-${src().source_id}`}
                                  class="px-1.5 py-0.5 rounded-full bg-tint-group"
                                >
                                  <Text class="text-[10px] font-medium text-ink-secondary tabular-nums">
                                    {isZhLocale()
                                      ? `已添加 · ${addedCount()}`
                                      : `Added · ${addedCount()}`}
                                  </Text>
                                </View>
                              </If>
                            </View>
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
            when={filteredTables().length > 0}
            else={
              <ToneEmpty
                title={
                  normalizedQuery()
                    ? isZhLocale()
                      ? "未找到匹配的多维表"
                      : "No matching tables"
                    : t("widget.noTables")
                }
              />
            }
          >
            <View style={G2} class="rounded-[16px] bg-surface border border-border/60 p-4 gap-3.5">
              {/* Table Selector */}
              <View class="gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">
                  {t("widget.tableSelectLabel")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={filteredTables()} key={(tb) => tb.id}>
                    {(tb) => {
                      const isSelected = activeTable()?.id === tb().id;
                      const tblCount = () => getAddedCount(`table.${tb().id}`);
                      return (
                        <Button
                          testID={`gallery-table-pick-${tb().id}`}
                          accessibilityLabel={tb().name}
                          style={MOTION.press}
                          class={`px-2.5 py-1.5 rounded-[10px] flex-row items-center gap-1.5 ${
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
                          <If when={tblCount() > 0}>
                            <Text
                              class={`text-[10px] tabular-nums ${
                                isSelected ? "text-background" : "text-ink-tertiary"
                              }`}
                            >
                              {isZhLocale() ? `· ${tblCount()}` : `· ${tblCount()}`}
                            </Text>
                          </If>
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
                    if (
                      nextOp !== "count" &&
                      !effectiveMetricField() &&
                      numericFields().length > 0
                    ) {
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

              {/* Live WYSIWYG configuration summary preview strip */}
              <View
                testID="gallery-table-summary"
                class="rounded-[10px] bg-tint-group px-3 py-2 flex-row items-center gap-2"
              >
                <ToneIcon name="eye" size={13} class="tint-ink-tertiary" />
                <Text class="text-xs text-ink-secondary flex-1 truncate tabular-nums">
                  {tableConfigSummary()}
                </Text>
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
            when={filteredPlugins().length > 0}
            else={
              <ToneEmpty
                title={
                  normalizedQuery()
                    ? isZhLocale()
                      ? "未找到匹配的插件组件"
                      : "No matching plugin widgets"
                    : t("widget.noPlugins")
                }
              />
            }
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
                      const addedCount = () => getAddedCount(src().source_id);
                      return (
                        <View
                          testID={`gallery-source-${src().source_id}`}
                          style={G2}
                          class={`rounded-[16px] border p-3.5 gap-3 ${
                            isDisabled
                              ? "bg-tint-group border-border/40"
                              : "bg-surface border-border/60"
                          }`}
                        >
                          <View class="flex-row items-start justify-between gap-2">
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <ToneIcon
                                name={resolveIconName(src().icon, "blocks")}
                                size={16}
                                class={isDisabled ? "tint-ink-tertiary" : "tint-ink-secondary"}
                              />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <View class="flex-row items-center gap-1.5 flex-wrap">
                                  <Text
                                    class={`text-sm font-medium truncate ${
                                      isDisabled ? "text-ink-secondary" : "text-foreground"
                                    }`}
                                  >
                                    {src().title}
                                  </Text>
                                  <If when={Boolean(pluginTag)}>
                                    <ToneBadge label={pluginTag} tone="neutral" />
                                  </If>
                                  <If when={addedCount() > 0}>
                                    <View
                                      testID={`gallery-added-count-${src().source_id}`}
                                      class="px-1.5 py-0.5 rounded-full bg-tint-group"
                                    >
                                      <Text class="text-[10px] font-medium text-ink-secondary tabular-nums">
                                        {isZhLocale()
                                          ? `已添加 · ${addedCount()}`
                                          : `Added · ${addedCount()}`}
                                      </Text>
                                    </View>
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
                                        active
                                          ? "text-background"
                                          : isDisabled
                                            ? "text-ink-tertiary"
                                            : "text-foreground"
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
                      const addedCount = () => getAddedCount(src().source_id);
                      return (
                        <View
                          testID={`gallery-source-${src().source_id}`}
                          style={G2}
                          class={`rounded-[16px] border p-3.5 gap-3 ${
                            isDisabled
                              ? "bg-tint-group border-border/40"
                              : "bg-surface border-border/60"
                          }`}
                        >
                          <View class="flex-row items-start justify-between gap-2">
                            <View class="flex-row items-center gap-2 flex-1 min-w-0">
                              <ToneIcon
                                name={resolveIconName(src().icon, "blocks")}
                                size={16}
                                class={isDisabled ? "tint-ink-tertiary" : "tint-ink-secondary"}
                              />
                              <View class="flex-1 min-w-0 gap-0.5">
                                <View class="flex-row items-center gap-1.5 flex-wrap">
                                  <Text
                                    class={`text-sm font-medium truncate ${
                                      isDisabled ? "text-ink-secondary" : "text-foreground"
                                    }`}
                                  >
                                    {src().title}
                                  </Text>
                                  <If when={Boolean(pluginTag)}>
                                    <ToneBadge label={pluginTag} tone="neutral" />
                                  </If>
                                  <If when={addedCount() > 0}>
                                    <View
                                      testID={`gallery-added-count-${src().source_id}`}
                                      class="px-1.5 py-0.5 rounded-full bg-tint-group"
                                    >
                                      <Text class="text-[10px] font-medium text-ink-secondary tabular-nums">
                                        {isZhLocale()
                                          ? `已添加 · ${addedCount()}`
                                          : `Added · ${addedCount()}`}
                                      </Text>
                                    </View>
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
                                        active
                                          ? "text-background"
                                          : isDisabled
                                            ? "text-ink-tertiary"
                                            : "text-foreground"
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

        {/* Optional 4th tab: Curated Scene Templates */}
        <If when={activeTab() === "template" && Boolean(props.onApplyTemplate)}>
          <View class="gap-2.5" testID="gallery-template-list">
            <Each of={TEMPLATE_SPECS} key={(tpl) => tpl.id}>
              {(tpl) => (
                <View
                  testID={`gallery-template-${tpl().id}`}
                  style={G2}
                  class="rounded-[16px] bg-surface border border-border/60 p-3.5 gap-2.5"
                >
                  <View class="flex-row items-start justify-between gap-2">
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <ToneIcon name={tpl().icon} size={16} class="tint-ink-secondary" />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-sm font-medium text-foreground truncate">
                          {isZhLocale() ? tpl().titleZh : tpl().titleEn}
                        </Text>
                        <Text class="text-xs text-ink-tertiary">
                          {isZhLocale() ? tpl().descZh : tpl().descEn}
                        </Text>
                      </View>
                    </View>
                    <ToneButton
                      testID={`gallery-apply-template-${tpl().id}`}
                      label={isZhLocale() ? "应用" : "Apply"}
                      variant="primary"
                      size="sm"
                      onPress={() => {
                        props.onApplyTemplate?.(tpl().id);
                        props.onClose();
                      }}
                    />
                  </View>
                  <View class="flex-row items-center">
                    <View class="px-2 py-0.5 rounded-full bg-tint-group">
                      <Text class="text-[11px] text-ink-secondary">
                        {isZhLocale() ? tpl().metaZh : tpl().metaEn}
                      </Text>
                    </View>
                  </View>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </ToneSheet>
  );
}
