/**
 * TimelineMarkerDivider — Subtle horizontal milestone divider for context compaction,
 * model/engine switches, and worktree creation inside chat streams (ZC-16).
 */
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";

export type TimelineMarkerKind = "compacted" | "model_change" | "worktree_created" | "custom";

export interface TimelineMarkerDividerProps {
  kind: TimelineMarkerKind;
  label?: string;
  timestamp?: string;
  testID?: string;
}

export function TimelineMarkerDivider(props: TimelineMarkerDividerProps): JSX.Element {
  const displayLabel = () => {
    if (props.label?.trim()) return props.label.trim();
    if (props.kind === "compacted") return t("agent.context.compactedDivider");
    return "";
  };

  return (
    <View
      testID={props.testID}
      class="w-full py-2.5 flex-row items-center gap-3"
    >
      <View class="flex-1 h-[1px] bg-border" />
      <View class="flex-row items-center gap-1.5 shrink-0">
        <Text class="text-xs text-ink-tertiary">{displayLabel()}</Text>
        <If when={Boolean(props.timestamp)}>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {props.timestamp ?? ""}
          </Text>
        </If>
      </View>
      <View class="flex-1 h-[1px] bg-border" />
    </View>
  );
}
