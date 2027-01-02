/**
 * SubagentInspectorPane — Read-only drill-down inspector for subagent executions
 * launched from `SubagentSummaryRow` (ZC-26).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneBadge, ToneEmpty } from "../../ui";
import { G2 } from "./motionPresets";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { formatToolDuration, type UnifiedToolStep } from "./zcodeChatModel";

export interface SubagentInspectorPaneProps {
  step: UnifiedToolStep | null;
  onOpenFile?: (relPath: string, line?: number | null) => void;
  testID?: string;
}

export function SubagentInspectorPane(props: SubagentInspectorPaneProps): JSX.Element {
  return (
    <View
      testID={props.testID ?? "agent-subagent-inspector-pane"}
      class="flex-1 bg-background flex-col min-h-0"
    >
      <If
        when={Boolean(props.step)}
        else={<ToneEmpty title={t("agent.tools.categorySubagent")} />}
      >
        <View class="px-3 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-base font-medium text-foreground truncate">
              {t("agent.subagent.summary", {
                name: props.step?.subagentType || props.step?.summary || props.step?.name || "",
              })}
            </Text>
            <If when={Boolean(props.step?.durationMs)}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {formatToolDuration(props.step?.durationMs)}
              </Text>
            </If>
          </View>
          <ToneBadge
            label={
              props.step?.status === "running"
                ? t("agent.subagent.running")
                : t("agent.subagent.completed")
            }
            tone={props.step?.status === "running" ? "warning" : "neutral"}
          />
        </View>

        <Scroll class="flex-1" contentClass="p-3 gap-3">
          <If when={Boolean(props.step?.args)}>
            <View style={G2} class="rounded-md bg-surface p-3 gap-1">
              <Text class="text-sm font-medium text-ink-tertiary">{t("agent.tools.args")}</Text>
              <Text class="text-sm font-mono text-foreground">{props.step?.args}</Text>
            </View>
          </If>

          <If when={(props.step?.childSteps?.length ?? 0) > 0}>
            <View class="gap-1.5">
              <ToolGroupBlock
                steps={props.step?.childSteps ?? []}
                onOpenFile={props.onOpenFile}
                defaultExpanded={true}
                testIDPrefix="subagent-child"
              />
            </View>
          </If>

          <If when={Boolean(props.step?.output || props.step?.error)}>
            <View style={G2} class="rounded-md bg-surface p-3 gap-1">
              <Text class="text-sm font-medium text-ink-tertiary">
                {props.step?.error ? t("agent.tools.error") : t("agent.tools.output")}
              </Text>
              <Text
                class={`text-sm font-mono ${
                  props.step?.error ? "text-destructive" : "text-foreground"
                }`}
              >
                {props.step?.error ?? props.step?.output}
              </Text>
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
