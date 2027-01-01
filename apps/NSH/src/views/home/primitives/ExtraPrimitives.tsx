/**
 * ExtraPrimitives — ADR-0004 Phase 2 business-agnostic Widget Primitives:
 * - `QuickInputPrimitive` (`kind: "quick_input"`): inline fast submission bar with CJK IME guard
 * - `MiniTablePrimitive` (`kind: "mini_table"`): compact multi-column micro-table with auto numeric right-align
 * - `TimelinePrimitive` (`kind: "timeline"`): minimalist vertical hairline timeline with semantic node dots
 *
 * Strictly obeys Tone UI 90/9/1 grayscale & semantic accents across Light, Dark, and Inverted surfaces.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale } from "../../../lib/i18n";
import type { WidgetPrimitiveSpec } from "../../../lib/types";
import { G2, MOTION } from "../../../ui";

const NUMERIC_CELL_RE =
  /^[+\-]?[¥$€£]?\s*\d{1,3}(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|K|M|B|万|亿|ms|s|px|元|条|个|次))?$|^[+\-]?[¥$€£]?\s*\d+(?:\.\d+)?(?:\s*(?:%|K|M|B|万|亿|ms|s|px|元|条|个|次))?$/i;

/**
 * Automatically detects whether a `mini_table` column contains numeric values
 * so it renders right-aligned with `tabular-nums`.
 */
export function isNumericColumn(
  rows: readonly Record<string, string>[],
  column: string,
): boolean {
  let seenNonEmpty = false;
  for (const row of rows) {
    const raw = (row[column] ?? "").trim();
    if (!raw || raw === "-" || raw === "—" || raw === "N/A") continue;
    seenNonEmpty = true;
    if (!NUMERIC_CELL_RE.test(raw)) return false;
  }
  return seenNonEmpty;
}

export type TimelineNodeStatus = "done" | "active" | "pending" | "warning";

/**
 * Resolves the Tone UI dot class for a `timeline` node status across default & inverted surfaces.
 */
export function resolveTimelineDotClass(
  status?: TimelineNodeStatus,
  inverted?: boolean,
): string {
  switch (status) {
    case "warning":
      return "bg-warning";
    case "active":
      return inverted ? "bg-background border border-background" : "bg-added";
    case "pending":
      return inverted
        ? "bg-foreground border border-background/65"
        : "bg-surface border border-ink-tertiary";
    case "done":
    default:
      return inverted ? "bg-background" : "bg-foreground";
  }
}

export interface QuickInputPrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "quick_input" }>;
  widgetId?: string;
  inverted?: boolean;
  onSubmit?: (value: string, command?: string, widgetId?: string) => void;
}

export function QuickInputPrimitive(props: QuickInputPrimitiveProps): JSX.Element {
  const inputText = signal<string>("");
  const composing = signal<boolean>(false);

  const isZh = () => resolvedLocale() === "zh-CN";
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const wellClass = () =>
    props.inverted
      ? "bg-background/12 border-background/20"
      : "bg-tint-field border-border/60";
  const submitBtnClass = () =>
    props.inverted
      ? "bg-background hover:bg-background/90"
      : "bg-foreground hover:bg-foreground/90";
  const submitBtnText = () => (props.inverted ? "text-foreground" : "text-background");

  const handleSubmit = () => {
    if (composing()) return;
    const trimmed = inputText().trim();
    if (!trimmed) return;
    props.onSubmit?.(trimmed, props.spec.submit_command, props.widgetId);
    inputText.set("");
  };

  return (
    <View class="flex-1 justify-center gap-2" testID="primitive-quick-input">
      <View
        style={G2}
        class={`flex-row items-center gap-1.5 h-9 px-2.5 rounded-[10px] border ${wellClass()}`}
      >
        <Input
          testID="quick-input-field"
          value={inputText()}
          placeholder={
            props.spec.placeholder ?? (isZh() ? "输入内容，回车提交…" : "Type and press Enter…")
          }
          submitBehavior="submit"
          autoCorrect={false}
          spellCheck={false}
          class={`flex-1 text-xs ${primaryText()} ${
            props.inverted ? "placeholder:text-background/60" : "placeholder:text-ink-tertiary"
          }`}
          onCompositionChange={({ composing: isComp }) => composing.set(isComp)}
          onChange={({ value }) => inputText.set(value)}
          onSubmit={handleSubmit}
        />
        <Button
          testID="quick-input-submit"
          style={MOTION.press}
          class={`px-2.5 h-6 rounded-[7px] items-center justify-center shrink-0 ${submitBtnClass()}`}
          onPress={handleSubmit}
        >
          <Text class={`text-[11px] font-medium leading-none ${submitBtnText()}`}>
            {props.spec.submit_label ?? (isZh() ? "提交" : "Submit")}
          </Text>
        </Button>
      </View>
      <If when={Boolean(props.spec.hint)}>
        <Text
          style={{ numberOfLines: 1 }}
          class={`text-xs line-clamp-1 truncate ${mutedText()}`}
        >
          {props.spec.hint ?? ""}
        </Text>
      </If>
    </View>
  );
}

export interface MiniTablePrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "mini_table" }>;
  inverted?: boolean;
  compact?: boolean;
}

export function MiniTablePrimitive(props: MiniTablePrimitiveProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/85" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const hairline = () => (props.inverted ? "border-background/15" : "border-border/50");
  const headerBg = () => (props.inverted ? "bg-background/10" : "bg-tint-group");

  const hasData = () => props.spec.columns.length > 0 && props.spec.rows.length > 0;
  const numericFlags = () =>
    props.spec.columns.map((col) => isNumericColumn(props.spec.rows, col));

  return (
    <View class="flex-1 min-h-0 overflow-hidden" testID="primitive-mini-table">
      <If
        when={hasData()}
        else={
          <View class="flex-1 items-center justify-center py-3">
            <Text class={`text-xs ${mutedText()}`}>
              {props.spec.empty_text ?? (isZh() ? "暂无表格数据" : "No table data")}
            </Text>
          </View>
        }
      >
        <View class="flex-1 min-h-0 overflow-hidden">
          {/* Header Row */}
          <View
            class={`flex-row items-center gap-2 px-2 py-1.5 rounded-[7px] shrink-0 ${headerBg()}`}
          >
            <Each of={props.spec.columns} key={(col, idx) => `th-${col}-${idx}`}>
              {(col, idx) => (
                <Text
                  style={{ numberOfLines: 1 }}
                  class={`flex-1 min-w-0 text-[11px] font-medium line-clamp-1 truncate ${secondaryText()} ${
                    numericFlags()[idx()] ? "text-right" : "text-left"
                  }`}
                >
                  {col()}
                </Text>
              )}
            </Each>
          </View>

          {/* Data Rows */}
          <Scroll class="flex-1 min-h-0" contentClass="pt-0.5">
            <Each of={props.spec.rows} key={(_, rIdx) => `tr-${rIdx}`}>
              {(row, rIdx) => (
                <View
                  class={`flex-row items-center gap-2 px-2 ${
                    props.compact ? "py-1" : "py-1.5"
                  } ${rIdx() > 0 ? `border-t ${hairline()}` : ""}`}
                >
                  <Each of={props.spec.columns} key={(col, cIdx) => `td-${cIdx}-${col}`}>
                    {(col, cIdx) => {
                      const isNum = () => Boolean(numericFlags()[cIdx()]);
                      return (
                        <Text
                          style={{ numberOfLines: 1 }}
                          class={`flex-1 min-w-0 text-xs line-clamp-1 truncate ${primaryText()} ${
                            isNum() ? "text-right tabular-nums font-medium" : "text-left"
                          }`}
                        >
                          {row()[col()] ?? ""}
                        </Text>
                      );
                    }}
                  </Each>
                </View>
              )}
            </Each>
          </Scroll>
        </View>
      </If>
    </View>
  );
}

export interface TimelinePrimitiveProps {
  spec: Extract<WidgetPrimitiveSpec, { kind: "timeline" }>;
  inverted?: boolean;
  onNodePress?: (uri: string) => void;
}

export function TimelinePrimitive(props: TimelinePrimitiveProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const primaryText = () => (props.inverted ? "text-background" : "text-foreground");
  const secondaryText = () => (props.inverted ? "text-background/80" : "text-ink-secondary");
  const mutedText = () => (props.inverted ? "text-background/75" : "text-ink-tertiary");
  const lineClass = () => (props.inverted ? "bg-background/20" : "bg-border/70");
  const hoverRow = () =>
    props.inverted
      ? "hover:bg-background/15 active:bg-background/20"
      : "hover:bg-tint-field active:bg-tint-strong";

  const totalNodes = () => props.spec.nodes.length;

  return (
    <View class="flex-1 min-h-0 overflow-hidden" testID="primitive-timeline">
      <If
        when={totalNodes() > 0}
        else={
          <View class="flex-1 items-center justify-center py-3">
            <Text class={`text-xs ${mutedText()}`}>
              {props.spec.empty_text ?? (isZh() ? "暂无时间线记录" : "No timeline events")}
            </Text>
          </View>
        }
      >
        <Scroll class="flex-1 min-h-0" contentClass="py-0.5">
          <Each of={props.spec.nodes} key={(node, idx) => node.id ?? `tl-${idx}`}>
            {(node, idx) => {
              const isLast = () => idx() === totalNodes() - 1;
              const hasUri = () => Boolean(node().uri);
              const dotClass = () => resolveTimelineDotClass(node().status, props.inverted);

              const rowBody = () => (
                <View class="flex-row items-stretch gap-2.5 flex-1 min-w-0">
                  {/* Minimalist vertical hairline + semantic status dot */}
                  <View class="w-3 items-center shrink-0">
                    <View class={`w-2 h-2 rounded-full mt-1 shrink-0 ${dotClass()}`} />
                    <If when={!isLast()}>
                      <View class={`w-[1px] flex-1 my-0.5 min-h-[14px] ${lineClass()}`} />
                    </If>
                  </View>

                  {/* Node content */}
                  <View class="flex-1 min-w-0 pb-2 gap-0.5">
                    <View class="flex-row items-baseline justify-between gap-2 min-w-0">
                      <Text
                        style={{ numberOfLines: 1 }}
                        class={`text-xs font-medium line-clamp-1 truncate flex-1 ${primaryText()}`}
                      >
                        {node().title}
                      </Text>
                      <Text class={`text-[11px] tabular-nums shrink-0 ${mutedText()}`}>
                        {node().time}
                      </Text>
                    </View>
                    <If when={Boolean(node().subtitle)}>
                      <Text
                        style={{ numberOfLines: 1 }}
                        class={`text-[11px] line-clamp-1 truncate ${secondaryText()}`}
                      >
                        {node().subtitle ?? ""}
                      </Text>
                    </If>
                  </View>
                </View>
              );

              return (
                <If
                  when={hasUri()}
                  else={<View class="px-1 rounded-[8px]">{rowBody()}</View>}
                >
                  <Button
                    testID={node().id ? `timeline-node-${node().id}` : undefined}
                    style={MOTION.press}
                    class={`px-1 rounded-[8px] ${hoverRow()}`}
                    onPress={() => {
                      const target = node().uri;
                      if (target) props.onNodePress?.(target);
                    }}
                  >
                    {rowBody()}
                  </Button>
                </If>
              );
            }}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
