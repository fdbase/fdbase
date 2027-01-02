/**
 * ToolStepRenderers — Specialized tool call cards by category (ZC-04 / ZC-26):
 * - Edit: `+A -D` stats, inline compact micro-diff, clickable file path to open `AssetPreviewPane`
 * - Execute: 5-line bottom-pinned output (`max-h-[112px]`) + background task expand trigger
 * - Read & Search: clean single-line entry
 * - MCP: result-first layout with collapsed arguments via native `<Collapsible>`
 * - SubagentSummaryRow: single-line summary with drill-down into `SubagentInspectorPane`
 * - 30Hz rotating `refresh-cw` spinner -> 150ms live completion `check`/`alert-circle` micro-pop
 *   (zero replay on historical cards; Fill-OR-Border; strictly semantic typography tokens).
 */
import { createMotion, effect, type JSX, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button, Collapsible, Progress } from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs, windowActive } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneBadge, ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  COLLAPSIBLE_SPRING,
  createCompletionPopMotion,
  createToolSpinSpec,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  type BoundedExpandStateStore,
  classifyToolStep,
  formatToolDuration,
  type ToolStepCategory,
  type UnifiedToolStatus,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface ToolStepActionCallbacks {
  onOpenFile?: (relPath: string, line?: number | null) => void;
  onOpenBackgroundTask?: (taskId: string) => void;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
}

export function ToolStatusGlyph(props: {
  status: UnifiedToolStatus;
  isLive?: boolean;
}): JSX.Element {
  const spinMotion = createMotion();
  const donePop = createCompletionPopMotion(Boolean(props.isLive) && props.status !== "running");

  effect(() => {
    const shouldSpin =
      props.status === "running" && windowActive() && !reduceMotion();
    if (shouldSpin) {
      void spinMotion.play(createToolSpinSpec(900));
    } else {
      spinMotion.stop();
    }
  });

  return (
    <View class="w-3.5 h-3.5 items-center justify-center shrink-0">
      <If when={props.status === "running"}>
        <View style={spinMotion.style} class="items-center justify-center">
          <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary" />
        </View>
      </If>
      <If when={props.status === "pending_approval"}>
        <View class="w-2 h-2 rounded-full bg-warning" />
      </If>
      <If when={props.status === "completed"}>
        <View style={donePop.style} class="items-center justify-center">
          <ToneIcon name="check" size={12} class="tint-added" />
        </View>
      </If>
      <If when={props.status === "failed"}>
        <View style={donePop.style} class="items-center justify-center">
          <ToneIcon name="alert-circle" size={12} class="tint-destructive" />
        </View>
      </If>
    </View>
  );
}

export function toolCategoryLabel(category: ToolStepCategory): string {
  switch (category) {
    case "read":
      return t("agent.tools.categoryRead");
    case "search":
      return t("agent.tools.categorySearch");
    case "edit":
      return t("agent.tools.categoryWrite");
    case "execute":
      return t("agent.tools.categoryShell");
    case "subagent":
      return t("agent.tools.categorySubagent");
    default:
      return t("agent.tools.categoryMcp");
  }
}

function MonoCodeBox(props: { text: string; danger?: boolean; maxLines?: number }): JSX.Element {
  const displayText = () => {
    if (!props.maxLines) return props.text;
    const lines = props.text.split(/\r?\n/);
    if (lines.length <= props.maxLines) return props.text;
    return lines.slice(-props.maxLines).join("\n");
  };

  return (
    <View
      style={G2}
      class={`rounded-md px-2.5 py-2 ${
        props.danger ? "bg-destructive/12" : "bg-code-bg"
      }`}
    >
      <Scroll class="max-h-[120px]">
        <Text
          style={{
            fontSize: typographyPrefs().codeFontSize,
            fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
          }}
          class={`text-xs font-mono leading-relaxed ${
            props.danger ? "text-destructive" : "text-foreground"
          }`}
        >
          {displayText()}
        </Text>
      </Scroll>
    </View>
  );
}

/** Edit tool specialized body: clickable file path + `+A -D` stats + inline micro-diff. */
export function EditToolStepBody(props: {
  step: UnifiedToolStep;
  onOpenFile?: (relPath: string, line?: number | null) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const diffLines = () => {
    const patch = props.step.diffPatch ?? "";
    if (!patch) return [];
    return patch.split(/\r?\n/).slice(0, 18);
  };

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-body` : undefined}
      class="gap-1.5 pt-1"
    >
      <If when={Boolean(props.step.filePath)}>
        <View class="flex-row items-center justify-between gap-2">
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-open-file` : undefined}
            accessibilityLabel={t("agent.tools.openInContext")}
            style={resolveMotionStyle(AGENT_MOTION.hover)}
            onPress={() => {
              if (props.step.filePath) {
                props.onOpenFile?.(props.step.filePath, null);
              }
            }}
            class="flex-row items-center gap-1.5 px-2 py-1 rounded-sm bg-code-bg hover:bg-tint-strong max-w-full"
          >
            <FileTypeIcon name={props.step.filePath ?? ""} size={13} />
            <Text class="text-sm font-mono text-cobalt truncate">
              {props.step.filePath}
            </Text>
          </Button>
          <If when={(props.step.addedLines ?? 0) > 0 || (props.step.deletedLines ?? 0) > 0}>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
              {`+${props.step.addedLines ?? 0} -${props.step.deletedLines ?? 0}`}
            </Text>
          </If>
        </View>
      </If>

      <If when={diffLines().length > 0}>
        <View style={G2} class="rounded-md bg-code-bg px-2.5 py-2 gap-0.5">
          <Each of={diffLines()} key={(line, idx) => `${idx}-${line.slice(0, 16)}`}>
            {(line) => {
              const cls = () => {
                if (line().startsWith("+") && !line().startsWith("+++")) return "text-added";
                if (line().startsWith("-") && !line().startsWith("---")) return "text-destructive";
                if (line().startsWith("@@")) return "text-cobalt";
                return "text-ink-secondary";
              };
              return (
                <Text
                  style={{
                    fontSize: typographyPrefs().codeFontSize,
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                  }}
                  class={`text-xs font-mono ${cls()}`}
                >
                  {line()}
                </Text>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={Boolean(props.step.error)}>
        <MonoCodeBox text={props.step.error ?? ""} danger={true} />
      </If>
    </View>
  );
}

/** Execute / Shell specialized body: 5-line bottom-tail preview + background task inspector button. */
export function ExecuteToolStepBody(props: {
  step: UnifiedToolStep;
  onOpenBackgroundTask?: (taskId: string) => void;
  testIDPrefix?: string;
}): JSX.Element {
  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-exec-body` : undefined}
      class="gap-1.5 pt-1"
    >
      <If when={props.step.status === "running"}>
        <Progress
          value={undefined}
          accessibilityLabel={t("agent.status.running")}
          trackClass="h-1 w-full rounded-full bg-tint-strong overflow-hidden"
          indicatorClass="h-full rounded-full bg-foreground"
        />
      </If>

      <If when={Boolean(props.step.args)}>
        <MonoCodeBox text={props.step.args ?? ""} maxLines={2} />
      </If>

      <If when={Boolean(props.step.error)}>
        <MonoCodeBox text={props.step.error ?? ""} danger={true} maxLines={5} />
      </If>

      <If when={Boolean(props.step.output) && !props.step.error}>
        <MonoCodeBox text={props.step.output ?? ""} maxLines={5} />
      </If>

      <If when={Boolean(props.step.backgroundTaskId && props.onOpenBackgroundTask)}>
        <View class="flex-row items-center justify-between gap-2 pt-0.5">
          <ToneBadge label={t("agent.tools.backgroundStatus")} tone="neutral" />
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-open-bg-task` : undefined}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => {
              if (props.step.backgroundTaskId) {
                props.onOpenBackgroundTask?.(props.step.backgroundTaskId);
              }
            }}
            class="px-2.5 py-1 rounded-sm bg-tint-strong hover:bg-panel active:scale-[0.97]"
          >
            <Text class="text-base font-medium text-foreground">
              {t("agent.tools.tailOutput")}
            </Text>
          </Button>
        </View>
      </If>
    </View>
  );
}

/** MCP / generic specialized body: result-first layout, args folded behind `<Collapsible>`. */
export function McpToolStepBody(props: {
  step: UnifiedToolStep;
  expandStore?: BoundedExpandStateStore;
  expandKey?: string;
  testIDPrefix?: string;
}): JSX.Element {
  const storeKey = () => props.expandKey ?? `mcp-args:${props.step.id}`;
  const showArgs = signal(props.expandStore?.get(storeKey()) ?? false);
  const toggleArgs = () => {
    const next = !showArgs();
    showArgs.set(next);
    props.expandStore?.set(storeKey(), next);
  };

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-details` : undefined}
      class="gap-2 pt-1.5"
    >
      <If when={Boolean(props.step.error)}>
        <View class="gap-1">
          <Text class="text-sm font-medium text-destructive">{t("agent.tools.error")}</Text>
          <View testID={props.testIDPrefix ? `${props.testIDPrefix}-error` : undefined}>
            <MonoCodeBox text={props.step.error ?? ""} danger={true} />
          </View>
        </View>
      </If>

      <If when={Boolean(props.step.output) && !props.step.error}>
        <View class="gap-1">
          <Text class="text-sm font-medium text-ink-tertiary">{t("agent.tools.output")}</Text>
          <MonoCodeBox text={props.step.output ?? ""} />
        </View>
      </If>

      <If when={Boolean(props.step.args)}>
        <Collapsible
          open={showArgs()}
          reveal={true}
          revealSpring={COLLAPSIBLE_SPRING}
          class="gap-1"
          content={<MonoCodeBox text={props.step.args ?? ""} />}
        >
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-args-toggle` : undefined}
            accessibilityState={{ expanded: showArgs() }}
            style={resolveMotionStyle(AGENT_MOTION.hover)}
            onPress={toggleArgs}
            class="self-start flex-row items-center gap-1 px-1.5 py-0.5 rounded-sm hover:bg-tint-strong"
          >
            <ToneIcon
              name={showArgs() ? "chevron-down" : "chevron-right"}
              size={11}
              class="tint-ink-tertiary"
            />
            <Text class="text-sm font-medium text-ink-tertiary">{t("agent.tools.args")}</Text>
          </Button>
        </Collapsible>
      </If>
    </View>
  );
}

/** Single-line Subagent summary row with drill-down button into `SubagentInspectorPane` (ZC-26). */
export function SubagentSummaryRow(props: {
  step: UnifiedToolStep;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const childCount = () => props.step.childSteps?.length ?? 0;
  const durationLabel = () => formatToolDuration(props.step.durationMs);
  const subagentName = () => props.step.subagentType || props.step.summary || props.step.name;

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-subagent-${props.step.id}` : undefined}
      style={G2}
      class="w-full rounded-md bg-tint-field px-3 py-2 flex-row items-center justify-between gap-2"
    >
      <View class="flex-row items-center gap-2 flex-1 min-w-0">
        <ToolStatusGlyph status={props.step.status} isLive={props.step.isLive} />
        <Text class="text-sm font-medium text-foreground truncate flex-1">
          {t("agent.subagent.summary", { name: subagentName() })}
        </Text>
        <If when={childCount() > 0}>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {`${childCount()}`}
          </Text>
        </If>
      </View>

      <View class="flex-row items-center gap-2 shrink-0">
        <If when={Boolean(durationLabel())}>
          <Text class="text-xs text-ink-tertiary tabular-nums">{durationLabel()}</Text>
        </If>
        <ToneBadge
          label={
            props.step.status === "running"
              ? t("agent.subagent.running")
              : t("agent.subagent.completed")
          }
          tone={props.step.status === "running" ? "warning" : "neutral"}
        />
        <If when={Boolean(props.onInspectSubagent)}>
          <Button
            testID={
              props.testIDPrefix ? `${props.testIDPrefix}-subagent-inspect-${props.step.id}` : undefined
            }
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => props.onInspectSubagent?.(props.step)}
            class="px-2.5 py-1 rounded-sm bg-tint-strong hover:bg-panel active:scale-[0.97]"
          >
            <Text class="text-base font-medium text-foreground">
              {t("agent.subagent.inspect")}
            </Text>
          </Button>
        </If>
      </View>
    </View>
  );
}

/** Dispatches to the matching specialized tool renderer body by step category. */
export function CategorizedToolStepBody(props: {
  step: UnifiedToolStep;
  callbacks?: ToolStepActionCallbacks;
  expandStore?: BoundedExpandStateStore;
  expandKey?: string;
  testIDPrefix?: string;
}): JSX.Element {
  const category = () => classifyToolStep(props.step);

  return (
    <View class="w-full">
      <If when={category() === "edit"}>
        <EditToolStepBody
          step={props.step}
          onOpenFile={props.callbacks?.onOpenFile}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() === "execute"}>
        <ExecuteToolStepBody
          step={props.step}
          onOpenBackgroundTask={props.callbacks?.onOpenBackgroundTask}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
      <If when={category() !== "edit" && category() !== "execute"}>
        <McpToolStepBody
          step={props.step}
          expandStore={props.expandStore}
          expandKey={props.expandKey}
          testIDPrefix={props.testIDPrefix}
        />
      </If>
    </View>
  );
}
