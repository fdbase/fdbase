/**
 * TimelineMarkerDivider — Unified system milestone divider (`ZC-16`).
 *
 * Renders hairlines + centered monochrome capsule for:
 * - `compaction` (context compaction summary)
 * - `model_change` (model switch committed on new turn)
 * - `worktree_created` / `worktree_merged` (Git worktree milestones)
 * - `system` (generic timeline milestone)
 *
 * Expandable detail card uses native `<Collapsible reveal revealSpring={{ stiffness: 420, damping: 34 }}>`
 * on a solid `bg-surface` paper card (zero `bg-tint-field border`, zero `text-[11px]`, bilingual zh/en).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon, type ToneIconName } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";

export type TimelineMarkerKind =
  | "compaction"
  | "model_change"
  | "worktree_created"
  | "worktree_merged"
  | "system";

export interface TimelineMarkerData {
  id?: string;
  kind: TimelineMarkerKind;
  label?: string;
  detail?: string | null;
  compactedCount?: number;
  fromModel?: string | null;
  toModel?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  createdAt?: string | null;
}

export interface TimelineMarkerDividerProps {
  marker: TimelineMarkerData;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}

function markerIcon(kind: TimelineMarkerKind): ToneIconName {
  switch (kind) {
    case "compaction":
      return "layers";
    case "model_change":
      return "sliders-horizontal";
    case "worktree_created":
    case "worktree_merged":
      return "git-branch";
    default:
      return "info";
  }
}

export function formatTimelineMarkerLabel(
  marker: TimelineMarkerData,
  locale: "zh-CN" | "en",
): string {
  if (marker.label && marker.label.trim()) return marker.label.trim();
  const isEn = locale === "en";

  switch (marker.kind) {
    case "compaction": {
      const count = Math.max(0, Math.floor(marker.compactedCount ?? 0));
      if (isEn) {
        return count > 0
          ? `Compacted ${count} ${count === 1 ? "message" : "messages"}`
          : "Context compacted";
      }
      return count > 0 ? `已压缩 ${count} 条历史消息` : "已压缩历史上下文";
    }
    case "model_change": {
      const from = marker.fromModel?.trim();
      const to = marker.toModel?.trim();
      if (from && to) {
        return isEn ? `Switched model: ${from} -> ${to}` : `切换模型：${from} -> ${to}`;
      }
      if (to) {
        return isEn ? `Model switched to ${to}` : `已切换模型为 ${to}`;
      }
      return isEn ? "Model updated" : "已切换模型";
    }
    case "worktree_created": {
      const branch = marker.branch?.trim();
      return isEn
        ? branch
          ? `Worktree created (${branch})`
          : "Worktree created"
        : branch
          ? `已创建隔离工作树（${branch}）`
          : "已创建隔离工作树";
    }
    case "worktree_merged": {
      const branch = marker.branch?.trim();
      return isEn
        ? branch
          ? `Worktree merged (${branch})`
          : "Worktree merged"
        : branch
          ? `已合并工作树（${branch}）`
          : "已合并工作树";
    }
    default:
      return isEn ? "Timeline milestone" : "系统里程碑";
  }
}

export function TimelineMarkerDivider(props: TimelineMarkerDividerProps): JSX.Element {
  const expanded = signal<boolean>(Boolean(props.defaultExpanded));
  const isEn = () => resolvedLocale() === "en";
  const prefix = () =>
    props.testIDPrefix ?? `timeline-marker-${props.marker.id ?? props.marker.kind}`;

  const detailText = () => {
    const raw = (props.marker.detail ?? "").trim();
    if (raw) return raw;
    if (props.marker.worktreePath?.trim()) {
      return props.marker.worktreePath.trim();
    }
    return "";
  };
  const hasDetail = () => detailText().length > 0;
  const baseLabel = () => formatTimelineMarkerLabel(props.marker, resolvedLocale());
  const label = () => {
    const base = baseLabel();
    if (props.marker.kind === "compaction" && hasDetail()) {
      if (isEn()) {
        return expanded() ? `${base} · Hide summary` : `${base} · View summary`;
      }
      return expanded() ? `${base} · 收起摘要` : `${base} · 查看摘要`;
    }
    return base;
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded() && hasDetail()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={prefix()}
      class="w-full py-2 gap-2"
      content={
        <View
          testID={`${prefix()}-detail`}
          style={G2}
          class="w-full rounded-xl bg-surface px-3.5 py-2.5 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-foreground">
              {props.marker.kind === "compaction"
                ? isEn()
                  ? "Context summary"
                  : "上下文摘要"
                : isEn()
                  ? "Milestone details"
                  : "详情"}
            </Text>
            <If when={Boolean(props.marker.createdAt)}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {props.marker.createdAt ?? ""}
              </Text>
            </If>
          </View>
          <Text class="text-xs text-ink-secondary leading-relaxed">{detailText()}</Text>
        </View>
      }
    >
      <View class="w-full flex-row items-center gap-3">
        <View class="flex-1 border-b border-border" />
        <Button
          testID={`${prefix()}-toggle`}
          disabled={!hasDetail()}
          accessibilityLabel={label()}
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => {
            if (hasDetail()) expanded.update((v) => !v);
          }}
          class="px-3 py-1 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToneIcon name={markerIcon(props.marker.kind)} size={12} class="tint-ink-tertiary shrink-0" />
          <Text class="text-xs font-medium text-ink-secondary tabular-nums">{label()}</Text>
          <If when={hasDetail()}>
            <View style={chevronStyle()} class="shrink-0">
              <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
            </View>
          </If>
        </Button>
        <View class="flex-1 border-b border-border" />
      </View>
    </Collapsible>
  );
}
