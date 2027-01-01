/**
 * TableDashboardBiWidgets.tsx — Native NSH renderers & configuration dialog for all 14
 * Feishu-parity BI Dashboard widgets persisted in `view.dashboard_config`:
 * KPI, Vertical Bar, Horizontal Bar, Line, Area, Pie, Donut, Funnel, Scatter,
 * Combo (Bar+Line), WordCloud, Progress Goal, Text Note, and Embedded View.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type {
  TableDashboardBiWidgetConfig,
  TableDashboardBiWidgetType,
  TableRecord,
  TableSavedView,
  TableSchema,
  TableViewMode,
} from "../../lib/types";
import { G2, MOTION, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { getRecordTitle } from "../workspace/workspaceData";
import {
  BI_WIDGET_TYPES,
  type ResolvedBiWidgetData,
} from "./tableDashboardBiHelpers";

const BAR_TONE_CLASSES = [
  "bg-cobalt",
  "bg-added",
  "bg-warning",
  "bg-destructive/80",
  "bg-ink-secondary",
  "bg-cobalt/65",
] as const;

export interface BiWidgetCardProps {
  widget: TableDashboardBiWidgetConfig;
  data: ResolvedBiWidgetData;
  table: TableSchema;
  records: readonly TableRecord[];
  savedViews?: readonly TableSavedView[];
  editMode: boolean;
  onEdit: (w: TableDashboardBiWidgetConfig) => void;
  onRemove: (id: string) => void;
  onJumpToView?: (viewId: string | null, viewMode?: TableViewMode | null) => void;
}

export function BiWidgetCard(props: BiWidgetCardProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const maxVal = () => {
    const vals = props.data.buckets.map((b) => Math.max(b.value, b.secondary ?? 0));
    return Math.max(1, ...vals);
  };
  const totalSum = () =>
    Math.max(
      1,
      props.data.buckets.reduce((acc, b) => acc + Math.max(0, b.value), 0),
    );

  const scatterBounds = () => {
    const pts = props.data.scatterPoints;
    if (pts.length === 0) return { minX: 0, maxX: 1, minY: 0, maxY: 1 };
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
    };
  };

  return (
    <View
      style={G2}
      testID={`bi-widget-card-${props.widget.id}`}
      class={`${
        props.widget.span === 2 ? "w-full" : "w-[48%] min-w-[300px]"
      } rounded-[14px] bg-panel border border-border p-4 gap-3`}
    >
      {/* Header */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <ToneIcon name="layout-dashboard" size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm font-semibold text-foreground truncate">{props.widget.title}</Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <View class="px-1.5 py-0.5 rounded-[4px] bg-tint-group">
            <Text class="text-[10px] font-medium text-ink-tertiary">{props.widget.type}</Text>
          </View>
          <If when={props.editMode}>
            <Button
              accessibilityLabel={t("common.edit")}
              class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-tint-field"
              onPress={() => props.onEdit(props.widget)}
            >
              <ToneIcon name="pencil" size={12} class="tint-ink-secondary" />
            </Button>
            <Button
              testID={`bi-widget-remove-${props.widget.id}`}
              accessibilityLabel={t("common.delete")}
              class="h-6 w-6 rounded-[5px] items-center justify-center hover:bg-destructive/12"
              onPress={() => props.onRemove(props.widget.id)}
            >
              <ToneIcon name="trash-2" size={12} class="tint-destructive" />
            </Button>
          </If>
        </View>
      </View>

      {/* 1. KPI Card */}
      <If when={props.widget.type === "kpi"}>
        <View class="py-3 gap-1">
          <Text class="text-3xl font-bold text-foreground tabular-nums">
            {String(props.data.primaryValue ?? 0)}
          </Text>
          <Text class="text-xs text-ink-tertiary">
            {`${(props.widget.agg_op ?? "count").toUpperCase()}${
              props.widget.metric_field ? ` · ${props.widget.metric_field}` : ""
            }`}
          </Text>
        </View>
      </If>

      {/* 2. Progress Goal */}
      <If when={props.widget.type === "progress"}>
        {(() => {
          const cur = () => props.data.primaryValue ?? 0;
          const target = () => Math.max(1, props.data.targetValue ?? 100);
          const pct = () => Math.max(0, Math.min(100, Math.round((cur() / target()) * 100)));
          return (
            <View class="py-2 gap-2">
              <View class="flex-row items-baseline justify-between">
                <Text class="text-2xl font-bold text-foreground tabular-nums">{`${pct()}%`}</Text>
                <Text class="text-xs text-ink-secondary tabular-nums">
                  {`${cur()} / ${target()}`}
                </Text>
              </View>
              <View class="h-3 rounded-full bg-tint-strong overflow-hidden">
                <View style={{ width: `${pct()}%` }} class="h-full rounded-full bg-added" />
              </View>
            </View>
          );
        })()}
      </If>

      {/* 3. Vertical Bar / Line / Area / Combo */}
      <If
        when={
          props.widget.type === "bar" ||
          props.widget.type === "line" ||
          props.widget.type === "area" ||
          props.widget.type === "combo"
        }
      >
        <If
          when={props.data.buckets.length > 0}
          else={<Text class="text-xs text-ink-tertiary py-4">{zh() ? "暂无数据" : "No data"}</Text>}
        >
          <View class="h-[148px] flex-row items-end gap-2 pt-4">
            <Each of={props.data.buckets} key={(b, i) => `vb-${props.widget.id}-${i}-${b.label}`}>
              {(bucket) => {
                const hPx = () => Math.max(8, Math.round((bucket().value / maxVal()) * 104));
                const secPx = () =>
                  bucket().secondary !== undefined
                    ? Math.max(6, Math.round(((bucket().secondary ?? 0) / maxVal()) * 104))
                    : 0;
                return (
                  <View class="flex-1 min-w-[28px] items-center gap-1">
                    <Text class="text-[10px] text-ink-secondary tabular-nums">
                      {String(bucket().value)}
                    </Text>
                    <View class="w-full h-[108px] flex-row items-end justify-center gap-0.5">
                      <View
                        style={{ height: hPx() }}
                        class={`flex-1 max-w-[26px] rounded-t-[4px] ${
                          props.widget.type === "area"
                            ? "bg-cobalt/35 border-t-2 border-cobalt"
                            : props.widget.type === "line"
                              ? "bg-cobalt/20 border-t-2 border-cobalt"
                              : "bg-cobalt"
                        }`}
                      />
                      <If when={props.widget.type === "combo" && bucket().secondary !== undefined}>
                        <View
                          style={{ height: secPx() }}
                          class="w-2 rounded-t-[3px] bg-warning"
                        />
                      </If>
                    </View>
                    <Text class="text-[10px] text-ink-tertiary truncate max-w-full">
                      {bucket().label}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </If>
      </If>

      {/* 4. Horizontal Bar & Funnel */}
      <If when={props.widget.type === "horizontal_bar" || props.widget.type === "funnel"}>
        <View class="gap-2">
          <Each of={props.data.buckets} key={(b, i) => `hb-${props.widget.id}-${i}-${b.label}`}>
            {(bucket, idx) => {
              const pct = () => Math.max(6, Math.round((bucket().value / maxVal()) * 100));
              const tone = () => BAR_TONE_CLASSES[idx() % BAR_TONE_CLASSES.length];
              return (
                <View class="gap-1">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs text-foreground truncate flex-1">{bucket().label}</Text>
                    <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                      {String(bucket().value)}
                    </Text>
                  </View>
                  <View
                    class={`h-2.5 rounded-full bg-tint-strong overflow-hidden flex-row ${
                      props.widget.type === "funnel" ? "justify-center" : "justify-start"
                    }`}
                  >
                    <View style={{ width: `${pct()}%` }} class={`h-full rounded-full ${tone()}`} />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* 5. Pie & Donut (Segmented proportional bar + legend) */}
      <If when={props.widget.type === "pie" || props.widget.type === "donut"}>
        <View class="gap-3">
          <View class="h-4 rounded-full overflow-hidden flex-row bg-tint-strong">
            <Each of={props.data.buckets} key={(b, i) => `pie-${props.widget.id}-${i}-${b.label}`}>
              {(bucket, idx) => {
                const pct = () => Math.max(2, Math.round((bucket().value / totalSum()) * 100));
                const tone = () => BAR_TONE_CLASSES[idx() % BAR_TONE_CLASSES.length];
                return <View style={{ width: `${pct()}%` }} class={`h-full ${tone()}`} />;
              }}
            </Each>
          </View>
          <View class="flex-row flex-wrap gap-2">
            <Each of={props.data.buckets} key={(b, i) => `pleg-${props.widget.id}-${i}-${b.label}`}>
              {(bucket, idx) => {
                const pct = () => Math.round((bucket().value / totalSum()) * 100);
                const tone = () => BAR_TONE_CLASSES[idx() % BAR_TONE_CLASSES.length];
                return (
                  <View class="flex-row items-center gap-1.5 px-2 py-0.5 rounded-[5px] bg-tint-group">
                    <View class={`h-2 w-2 rounded-full ${tone()}`} />
                    <Text class="text-xs text-foreground">{bucket().label}</Text>
                    <Text class="text-xs text-ink-tertiary tabular-nums">
                      {`${bucket().value} (${pct()}%)`}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </If>

      {/* 6. Scatter Plot */}
      <If when={props.widget.type === "scatter"}>
        <If
          when={props.data.scatterPoints.length > 0}
          else={<Text class="text-xs text-ink-tertiary py-4">{zh() ? "暂无散点数据" : "No scatter points"}</Text>}
        >
          <View class="relative h-[150px] rounded-[8px] bg-surface border border-border overflow-hidden">
            <Each of={props.data.scatterPoints.slice(0, 60)} key={(p, i) => `sc-${props.widget.id}-${i}-${p.x}-${p.y}`}>
              {(pt) => {
                const b = () => scatterBounds();
                const xPct = () => {
                  const span = b().maxX - b().minX;
                  return span > 0 ? 8 + ((pt().x - b().minX) / span) * 84 : 50;
                };
                const yPct = () => {
                  const span = b().maxY - b().minY;
                  return span > 0 ? 88 - ((pt().y - b().minY) / span) * 76 : 50;
                };
                return (
                  <View
                    style={{ left: `${xPct()}%`, top: `${yPct()}%` }}
                    class="absolute h-2.5 w-2.5 rounded-full bg-cobalt border border-background"
                  />
                );
              }}
            </Each>
          </View>
        </If>
      </If>

      {/* 7. WordCloud */}
      <If when={props.widget.type === "wordcloud"}>
        <If
          when={props.data.wordFrequencies.length > 0}
          else={<Text class="text-xs text-ink-tertiary py-4">{zh() ? "暂无词频数据" : "No words"}</Text>}
        >
          <View class="flex-row flex-wrap items-center gap-1.5 py-1">
            <Each of={props.data.wordFrequencies.slice(0, 24)} key={(w, i) => `wc-${props.widget.id}-${i}-${w.word}`}>
              {(wf, idx) => (
                <View class="px-2 py-0.5 rounded-[6px] bg-tint-field border border-border">
                  <Text
                    class={`${
                      idx() < 3
                        ? "text-sm font-bold text-cobalt"
                        : idx() < 8
                          ? "text-xs font-semibold text-foreground"
                          : "text-[11px] text-ink-secondary"
                    }`}
                  >
                    {`${wf().word} (${wf().count})`}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </If>

      {/* 8. Text Note */}
      <If when={props.widget.type === "text"}>
        <View class="rounded-[8px] bg-surface p-3 border border-border/70">
          <Text class="text-sm text-foreground">
            {props.data.noteMarkdown || (zh() ? "点击编辑添加说明文本…" : "Edit to add note…")}
          </Text>
        </View>
      </If>

      {/* 9. Embedded View Preview */}
      <If when={props.widget.type === "view_embed"}>
        <View class="gap-2">
          <View class="gap-1">
            <Each of={props.records.slice(0, 5)} key={(r) => `emb-${props.widget.id}-${r.id}`}>
              {(rec) => (
                <View class="px-2.5 py-1.5 rounded-[6px] bg-surface border border-border/60 flex-row items-center justify-between">
                  <Text class="text-xs text-foreground truncate">
                    {getRecordTitle(rec(), props.table.fields)}
                  </Text>
                  <Text class="text-[11px] text-ink-tertiary tabular-nums">
                    {rec().updated_at.slice(0, 10)}
                  </Text>
                </View>
              )}
            </Each>
          </View>
          <ToneButton
            label={zh() ? "跳转到关联视图" : "Open linked view"}
            variant="secondary"
            size="sm"
            onPress={() =>
              props.onJumpToView?.(props.widget.embed_view_id ?? null, props.widget.embed_view_mode)
            }
          />
        </View>
      </If>
    </View>
  );
}

export interface BiWidgetConfigDialogProps {
  open: boolean;
  table: TableSchema;
  savedViews?: readonly TableSavedView[];
  initial: TableDashboardBiWidgetConfig | null;
  onClose: () => void;
  onSave: (widget: TableDashboardBiWidgetConfig) => void;
}

export function BiWidgetConfigDialog(props: BiWidgetConfigDialogProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const typeSig = signal<TableDashboardBiWidgetType>(props.initial?.type ?? "bar");
  const titleSig = signal<string>(props.initial?.title ?? "");
  const spanSig = signal<1 | 2>(props.initial?.span ?? 1);
  const groupBySig = signal<string>(props.initial?.group_by ?? "");
  const aggOpSig = signal<"count" | "sum" | "avg" | "min" | "max">(props.initial?.agg_op ?? "count");
  const metricSig = signal<string>(props.initial?.metric_field ?? "");
  const secOpSig = signal<"count" | "sum" | "avg" | "min" | "max">(props.initial?.secondary_agg_op ?? "avg");
  const secMetricSig = signal<string>(props.initial?.secondary_metric_field ?? "");
  const xFieldSig = signal<string>(props.initial?.x_field ?? "");
  const yFieldSig = signal<string>(props.initial?.y_field ?? "");
  const textFieldSig = signal<string>(props.initial?.text_field ?? "");
  const targetSig = signal<string>(String(props.initial?.target_value ?? 100));
  const noteSig = signal<string>(props.initial?.note_markdown ?? "");
  const embedViewIdSig = signal<string>(props.initial?.embed_view_id ?? "");

  const fieldItems = () => [
    { value: "", title: zh() ? "不选择 / 默认" : "None / Default" },
    ...props.table.fields.map((f) => ({ value: f.key, title: f.name })),
  ];

  const handleConfirm = () => {
    const type = typeSig();
    const fallbackTitle =
      BI_WIDGET_TYPES.find((w) => w.type === type)?.[zh() ? "labelZh" : "labelEn"] ?? type;
    props.onSave({
      id: props.initial?.id ?? `bi-${Date.now().toString(36)}`,
      type,
      title: titleSig().trim() || fallbackTitle,
      span: spanSig(),
      group_by: groupBySig() || null,
      agg_op: aggOpSig(),
      metric_field: metricSig() || null,
      secondary_agg_op: secOpSig(),
      secondary_metric_field: secMetricSig() || null,
      x_field: xFieldSig() || null,
      y_field: yFieldSig() || null,
      text_field: textFieldSig() || null,
      target_value: Number(targetSig()) || 100,
      note_markdown: noteSig(),
      embed_view_id: embedViewIdSig() || null,
    });
    props.onClose();
  };

  return (
    <ToneDialog
      open={props.open}
      title={props.initial ? (zh() ? "配置仪表盘组件" : "Configure Widget") : (zh() ? "添加 BI 组件" : "Add BI Widget")}
      testID="bi-widget-config-dialog"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onClose} />
          <ToneButton
            label={t("common.save")}
            variant="primary"
            testID="bi-widget-save-btn"
            onPress={handleConfirm}
          />
        </View>
      }
    >
      <View class="gap-2">
        <StyledSelect
          items={BI_WIDGET_TYPES.map((w) => ({ value: w.type, title: zh() ? w.labelZh : w.labelEn }))}
          value={typeSig()}
          accessibilityLabel="BI widget type"
          onChange={(v) => {
            if (v) typeSig.set(v as TableDashboardBiWidgetType);
          }}
        />
        <ToneInput
          label={zh() ? "组件标题" : "Widget title"}
          value={titleSig()}
          placeholder={zh() ? "例如：各状态任务分布" : "e.g. Tasks by status"}
          onChange={(v) => titleSig.set(v)}
        />
        <View class="flex-row items-center gap-2">
          <ToneButton
            label={zh() ? "半宽 (1列)" : "Half width"}
            variant="secondary"
            size="sm"
            selected={spanSig() === 1}
            onPress={() => spanSig.set(1)}
          />
          <ToneButton
            label={zh() ? "全宽 (2列)" : "Full width"}
            variant="secondary"
            size="sm"
            selected={spanSig() === 2}
            onPress={() => spanSig.set(2)}
          />
        </View>

        <If
          when={
            typeSig() !== "text" &&
            typeSig() !== "view_embed" &&
            typeSig() !== "scatter" &&
            typeSig() !== "wordcloud"
          }
        >
          <If when={typeSig() !== "kpi" && typeSig() !== "progress"}>
            <StyledSelect
              items={fieldItems()}
              value={groupBySig()}
              accessibilityLabel="Group by field"
              onChange={(v) => groupBySig.set(v ?? "")}
            />
          </If>
          <View class="flex-row items-center gap-2">
            <View class="flex-1">
              <StyledSelect
                items={[
                  { value: "count", title: "COUNT" },
                  { value: "sum", title: "SUM" },
                  { value: "avg", title: "AVG" },
                  { value: "min", title: "MIN" },
                  { value: "max", title: "MAX" },
                ]}
                value={aggOpSig()}
                accessibilityLabel="Aggregate op"
                onChange={(v) => {
                  if (v) aggOpSig.set(v as "count" | "sum" | "avg" | "min" | "max");
                }}
              />
            </View>
            <View class="flex-1">
              <StyledSelect
                items={fieldItems()}
                value={metricSig()}
                accessibilityLabel="Metric field"
                onChange={(v) => metricSig.set(v ?? "")}
              />
            </View>
          </View>
        </If>

        <If when={typeSig() === "combo"}>
          <View class="flex-row items-center gap-2">
            <View class="flex-1">
              <StyledSelect
                items={[
                  { value: "count", title: "Line: COUNT" },
                  { value: "sum", title: "Line: SUM" },
                  { value: "avg", title: "Line: AVG" },
                ]}
                value={secOpSig()}
                accessibilityLabel="Secondary aggregate op"
                onChange={(v) => {
                  if (v) secOpSig.set(v as "count" | "sum" | "avg" | "min" | "max");
                }}
              />
            </View>
            <View class="flex-1">
              <StyledSelect
                items={fieldItems()}
                value={secMetricSig()}
                accessibilityLabel="Secondary metric field"
                onChange={(v) => secMetricSig.set(v ?? "")}
              />
            </View>
          </View>
        </If>

        <If when={typeSig() === "scatter"}>
          <View class="flex-row items-center gap-2">
            <View class="flex-1">
              <StyledSelect
                items={fieldItems()}
                value={xFieldSig()}
                accessibilityLabel="X field"
                onChange={(v) => xFieldSig.set(v ?? "")}
              />
            </View>
            <View class="flex-1">
              <StyledSelect
                items={fieldItems()}
                value={yFieldSig()}
                accessibilityLabel="Y field"
                onChange={(v) => yFieldSig.set(v ?? "")}
              />
            </View>
          </View>
        </If>

        <If when={typeSig() === "wordcloud"}>
          <StyledSelect
            items={fieldItems()}
            value={textFieldSig()}
            accessibilityLabel="Text field"
            onChange={(v) => textFieldSig.set(v ?? "")}
          />
        </If>

        <If when={typeSig() === "progress"}>
          <ToneInput
            label={zh() ? "目标值" : "Target value"}
            value={targetSig()}
            onChange={(v) => targetSig.set(v)}
          />
        </If>

        <If when={typeSig() === "text"}>
          <ToneInput
            label={zh() ? "文本内容" : "Note text"}
            value={noteSig()}
            onChange={(v) => noteSig.set(v)}
          />
        </If>

        <If when={typeSig() === "view_embed"}>
          <StyledSelect
            items={[
              { value: "", title: zh() ? "默认主视图" : "Default view" },
              ...(props.savedViews ?? []).map((sv) => ({ value: sv.id, title: sv.name })),
            ]}
            value={embedViewIdSig()}
            accessibilityLabel="Embed view"
            onChange={(v) => embedViewIdSig.set(v ?? "")}
          />
        </If>
      </View>
    </ToneDialog>
  );
}
