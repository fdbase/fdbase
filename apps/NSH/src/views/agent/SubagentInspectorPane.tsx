/**
 * SubagentInspectorPane — Read-only right-hand inspector pane (`ZC-26`).
 *
 * Opened when clicking a single-line `SubagentSummaryRow` in the main conversation stream:
 * - Keeps child subagent tool calls isolated from the parent transcript.
 * - Shows read-only badge, 3-state `subagent_type`, elapsed duration (`tabular-nums`),
 *   delegated task prompt, full child tool timeline (via `ToolStepRenderer`), and final output
 *   with fixed-width `<ToneCopyButton />`.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneBadge, ToneCopyButton, ToneEmpty, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_REVEAL_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  ToolStatusIndicator,
  type ToolStepActionHandlers,
  ToolStepRenderer,
} from "./ToolStepRenderers";
import {
  formatToolDuration,
  resolveSubagentType,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface SubagentInspectorPaneProps extends Omit<ToolStepActionHandlers, "onInspectSubagent"> {
  subagent: UnifiedToolStep | null;
  onClose?: () => void;
  testIDPrefix?: string;
}

export function SubagentInspectorPane(props: SubagentInspectorPaneProps): JSX.Element {
  const promptOpen = signal(false);
  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "subagent-inspector";

  const resolvedType = () =>
    props.subagent
      ? resolveSubagentType(props.subagent.subagentType, resolvedLocale())
      : null;

  const childSteps = () => props.subagent?.childSteps ?? [];
  const totalDuration = () => formatToolDuration(props.subagent?.durationMs);
  const finalOutput = () =>
    props.subagent?.subagentSummary?.trim() ||
    props.subagent?.output?.trim() ||
    props.subagent?.error?.trim() ||
    "";

  return (
    <View testID={prefix()} class="flex-1 min-h-0 flex-col bg-background">
      <If
        when={Boolean(props.subagent)}
        else={
          <View testID={`${prefix()}-empty`} class="flex-1 items-center justify-center p-6">
            <ToneEmpty
              title={isEn() ? "No subagent selected" : "未选择子代理任务"}
              description={
                isEn()
                  ? "Select a subagent row in the conversation to inspect its read-only trace."
                  : "在对话流中点击任意子代理摘要行，即可在此只读检视完整执行轨迹。"
              }
            />
          </View>
        }
      >
        <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToolStatusIndicator status={props.subagent!.status} isLive={false} size={14} />
            <Text class="text-sm font-semibold text-foreground truncate flex-1 min-w-0">
              {props.subagent!.summary?.trim() || resolvedType()?.label || props.subagent!.name}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <ToneBadge label={isEn() ? "Read-only" : "只读"} tone="neutral" />
            <If when={Boolean(props.onClose)}>
              <Button
                testID={`${prefix()}-close`}
                accessibilityLabel={isEn() ? "Close subagent inspector" : "关闭子代理检视"}
                style={resolveMotionStyle(AGENT_MOTION.press)}
                onPress={() => props.onClose?.()}
                class="h-7 w-7 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.98]"
              >
                <ToneIcon name="x" size={14} class="tint-ink-secondary" />
              </Button>
            </If>
          </View>
        </View>

        <Scroll class="flex-1 min-h-0">
          <View class="p-3.5 gap-3">
            {/* Metadata summary bar */}
            <View class="flex-row items-center gap-2 flex-wrap">
              <If when={Boolean(resolvedType())}>
                <ToneBadge
                  label={resolvedType()!.label}
                  tone={resolvedType()!.state === "known" ? "accent" : "neutral"}
                />
              </If>
              <Text class="text-xs text-ink-secondary tabular-nums">
                {isEn()
                  ? `${childSteps().length} tool calls`
                  : `${childSteps().length} 次子工具调用`}
              </Text>
              <If when={Boolean(totalDuration())}>
                <Text class="text-xs text-ink-tertiary tabular-nums">{totalDuration()}</Text>
              </If>
            </View>

            {/* Delegated task prompt (collapsible) */}
            <If when={Boolean(props.subagent!.subagentPrompt)}>
              <Collapsible
                open={promptOpen()}
                reveal
                revealSpring={COLLAPSIBLE_REVEAL_SPRING}
                style={G2}
                class="rounded-lg bg-surface px-3 py-2 gap-1.5"
                content={
                  <Text class="text-xs text-ink-secondary leading-relaxed pt-1">
                    {props.subagent!.subagentPrompt ?? ""}
                  </Text>
                }
              >
                <Button
                  style={resolveMotionStyle(AGENT_MOTION.hover)}
                  onPress={() => promptOpen.update((v) => !v)}
                  class="w-full flex-row items-center justify-between gap-2"
                >
                  <Text class="text-xs font-medium text-foreground">
                    {isEn() ? "Delegated prompt" : "委派指令"}
                  </Text>
                  <ToneIcon
                    name={promptOpen() ? "chevron-down" : "chevron-right"}
                    size={12}
                    class="tint-ink-tertiary"
                  />
                </Button>
              </Collapsible>
            </If>

            {/* Child tool timeline */}
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">
                {isEn() ? "Tool trace" : "子代理工具轨迹"}
              </Text>
              <If
                when={childSteps().length > 0}
                else={
                  <View style={G2} class="rounded-lg bg-surface px-3 py-2.5">
                    <Text class="text-xs text-ink-tertiary">
                      {isEn() ? "No child tool calls recorded." : "暂无子工具调用记录。"}
                    </Text>
                  </View>
                }
              >
                <View testID={`${prefix()}-steps`} class="gap-1.5">
                  <Each of={childSteps()} key={(s) => s.id}>
                    {(child) => (
                      <ToolStepRenderer
                        step={child()}
                        isLive={false}
                        onInspectFile={props.onInspectFile}
                        onOpenDiffInspector={props.onOpenDiffInspector}
                        testIDPrefix={prefix()}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </View>

            {/* Final summary / output */}
            <If when={Boolean(finalOutput())}>
              <View style={G2} class="rounded-lg bg-surface p-3 gap-2">
                <View class="flex-row items-center justify-between gap-2">
                  <Text
                    class={`text-xs font-medium ${
                      props.subagent!.status === "failed" ? "text-destructive" : "text-foreground"
                    }`}
                  >
                    {props.subagent!.status === "failed"
                      ? isEn()
                        ? "Error summary"
                        : "错误摘要"
                      : isEn()
                        ? "Result summary"
                        : "结果摘要"}
                  </Text>
                  <ToneCopyButton
                    text={() => finalOutput()}
                    size="icon"
                    tooltip={isEn() ? "Copy summary" : "复制摘要"}
                  />
                </View>
                <Text class="text-xs text-ink-secondary leading-relaxed">
                  {finalOutput()}
                </Text>
              </View>
            </If>
          </View>
        </Scroll>
      </If>
    </View>
  );
}
