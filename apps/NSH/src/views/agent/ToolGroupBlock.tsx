/**
 * ToolGroupBlock & TurnProcessCollapsible (`ZC-04`, `ZC-14`, `ZC-26`).
 *
 * Shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`):
 * - Groups 2+ consecutive same-category (`explore`/`change`/`run`) tool steps while pairing
 *   `parentToolCallId` subagent children so they never leak into the parent timeline.
 * - Uses 30Hz monochrome `refresh-cw` + native `<Progress indeterminate />` while running,
 *   live-only `150ms` completion micro-scale (`isLive` gated), and bounded rolling summary
 *   (`180ms`, `maxPending = 2`, `>250ms` drift jumps to latest).
 * - Uses native `<Collapsible reveal revealSpring={{ stiffness: 420, damping: 34 }}>` (0-JS,
 *   zero global `animateAgentLayout` calls inside streaming lists).
 * - Renders outer completed turn collapsible (`TurnProcessCollapsible`: "已工作 Ns" / "Worked for Ns").
 * - ZERO `bg-tint-field border` stacking, ZERO `text-[11px]`, ZERO emoji.
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { Button, Collapsible, Progress } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/types";
import { ToneIcon } from "../../ui";
import {
  fromServerApproval,
  HitlApprovalCard,
  type HitlDecision,
} from "./HitlApprovalCard";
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
  createBoundedRollingSummary,
  formatReasoningElapsed,
  formatToolDuration,
  groupConsecutiveToolSteps,
  type GroupableToolCategory,
  type ToolStepBlock,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface ToolGroupBlockProps extends ToolStepActionHandlers {
  steps: UnifiedToolStep[];
  approvalsById?: Map<string, ApprovalItem>;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => void | Promise<void>;
  /** Enables live-only completion micro-scale (keep `false` for history/recycled rows). */
  isLive?: boolean;
  defaultExpanded?: boolean;
  /** Optional outer Turn-level collapsible wrapper ("已工作 Ns") when turn is completed. */
  wrapTurnProcess?: boolean;
  turnElapsedMs?: number | null;
  turnCompleted?: boolean;
  testIDPrefix?: string;
}

/* ── Outer Turn Process Collapsible ("已工作 Ns" / "Worked for Ns") ──── */

export interface TurnProcessCollapsibleProps {
  elapsedMs?: number | null;
  stepCount?: number;
  running?: boolean;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
  children?: JSX.Element;
}

export function TurnProcessCollapsible(props: TurnProcessCollapsibleProps): JSX.Element {
  const expanded = signal<boolean>(
    props.defaultExpanded !== undefined ? Boolean(props.defaultExpanded) : Boolean(props.running),
  );
  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "turn-process";

  const label = (): string => {
    const elapsed = formatReasoningElapsed(props.elapsedMs);
    const count = props.stepCount ?? 0;
    if (props.running) {
      return isEn()
        ? elapsed
          ? `Working · ${elapsed}`
          : "Working…"
        : elapsed
          ? `正在执行 · ${elapsed}`
          : "正在执行…";
    }
    if (isEn()) {
      if (elapsed) {
        return count > 0 ? `Worked for ${elapsed} · ${count} steps` : `Worked for ${elapsed}`;
      }
      return count > 0 ? `Completed ${count} steps` : "Process details";
    }
    if (elapsed) {
      return count > 0 ? `已工作 ${elapsed} · ${count} 步` : `已工作 ${elapsed}`;
    }
    return count > 0 ? `已完成 ${count} 步操作` : "执行过程";
  };

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={prefix()}
      class="w-full gap-1.5"
      content={<View class="w-full gap-1.5 pl-2 border-l border-border">{props.children}</View>}
    >
      <Button
        testID={`${prefix()}-toggle`}
        accessibilityLabel={label()}
        accessibilityState={{ expanded: expanded() }}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => expanded.update((v) => !v)}
        class="self-start max-w-full h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ToolStatusIndicator status={props.running ? "running" : "completed"} isLive={false} size={12} />
        <Text class="text-xs font-medium text-ink-secondary tabular-nums truncate">{label()}</Text>
        <View style={chevronStyle()} class="shrink-0">
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
        </View>
      </Button>
    </Collapsible>
  );
}

/* ── Grouped Tool Summary Card (`explore` / `change` / `run`) ────────── */

function formatGroupHeadline(
  category: GroupableToolCategory,
  status: Extract<ToolStepBlock, { kind: "group" }>["status"],
  count: number,
): string {
  const isEn = resolvedLocale() === "en";
  if (category === "explore") {
    if (status === "running") return t("agent.tools.groupRunning", { count });
    if (status === "failed") return t("agent.tools.groupFailed", { count });
    return t("agent.tools.groupDone", { count });
  }
  if (category === "change") {
    if (isEn) {
      if (status === "running") return `Editing ${count} files…`;
      if (status === "failed") return `Failed editing ${count} files`;
      return `Edited ${count} files`;
    }
    if (status === "running") return `正在修改 ${count} 处文件…`;
    if (status === "failed") return `修改 ${count} 处文件时出错`;
    return `已修改 ${count} 处文件`;
  }
  if (isEn) {
    if (status === "running") return `Running ${count} commands…`;
    if (status === "failed") return `Failed running ${count} commands`;
    return `Ran ${count} commands`;
  }
  if (status === "running") return `正在执行 ${count} 条命令…`;
  if (status === "failed") return `执行 ${count} 条命令时出错`;
  return `已执行 ${count} 条命令`;
}

function CategorizedToolGroupCard(props: {
  block: Extract<ToolStepBlock, { kind: "group" }>;
  isLive?: boolean;
  defaultExpanded?: boolean;
  onInspectFile?: (path: string, line?: number) => void;
  onOpenDiffInspector?: (path: string) => void;
  onInspectSubagent?: (step: UnifiedToolStep) => void;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.block.status === "failed");
  const rollingTail = signal<string>("");

  const roller = createBoundedRollingSummary((next) => {
    rollingTail.set(next);
  });

  effect(() => {
    const steps = props.block.steps;
    const active = steps.find((s) => s.status === "running") ?? steps[steps.length - 1];
    const text = active?.summary?.trim() || active?.name || "";
    if (text) {
      roller.push(text);
    }
    if (props.block.status !== "running") {
      roller.flush();
    }
  });

  cleanup(() => {
    roller.dispose();
  });

  const count = () => props.block.steps.length;
  const durationLabel = () => formatToolDuration(props.block.totalDurationMs);
  const summaryText = () =>
    formatGroupHeadline(props.block.category, props.block.status, count());

  const chevronStyle = () => ({
    ...resolveMotionStyle(AGENT_MOTION.chevron),
    transform: [{ rotate: expanded() ? "90deg" : "0deg" }],
  });

  return (
    <Collapsible
      open={expanded()}
      reveal
      revealSpring={COLLAPSIBLE_REVEAL_SPRING}
      testID={props.testIDPrefix ? `${props.testIDPrefix}-group` : undefined}
      class="w-full gap-1.5"
      content={
        <View
          testID={props.testIDPrefix ? `${props.testIDPrefix}-group-list` : undefined}
          style={G2}
          class="w-full rounded-lg bg-surface px-2.5 py-2 gap-1.5"
        >
          <Each of={props.block.steps} key={(s) => s.id}>
            {(step) => (
              <View
                testID={
                  props.testIDPrefix
                    ? `${props.testIDPrefix}-group-item-${step().id}`
                    : undefined
                }
                class="w-full"
              >
                <ToolStepRenderer
                  step={step()}
                  isLive={props.isLive}
                  onInspectFile={props.onInspectFile}
                  onOpenDiffInspector={props.onOpenDiffInspector}
                  onInspectSubagent={props.onInspectSubagent}
                  testIDPrefix={props.testIDPrefix}
                />
              </View>
            )}
          </Each>
        </View>
      }
    >
      <View class="w-full gap-1">
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-group-toggle` : undefined}
          accessibilityLabel={summaryText()}
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => expanded.update((v) => !v)}
          class="self-start max-w-full h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5 focus-visible:outline-2 focus-visible:outline-ring"
        >
          <ToolStatusIndicator status={props.block.status} isLive={props.isLive} size={12} />
          <Text class="text-xs font-medium text-ink-secondary tabular-nums shrink-0">
            {summaryText()}
          </Text>
          <If when={props.block.status === "running" && Boolean(rollingTail()) && !expanded()}>
            <Text class="text-xs text-ink-tertiary truncate flex-1 min-w-0">
              {rollingTail()}
            </Text>
          </If>
          <If when={Boolean(durationLabel())}>
            <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
              {durationLabel()}
            </Text>
          </If>
          <View style={chevronStyle()} class="shrink-0">
            <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary shrink-0" />
          </View>
        </Button>

        <If when={props.block.status === "running"}>
          <Progress
            indeterminate
            accessibilityLabel={summaryText()}
            class="w-36"
            trackClass="h-[2px] w-full rounded-full bg-tint-field overflow-hidden"
            indicatorClass="h-full w-1/3 rounded-full bg-ink-secondary"
          />
        </If>
      </View>
    </Collapsible>
  );
}

/* ── Main ToolGroupBlock Component ────────────────────────────────────── */

export function ToolGroupBlock(props: ToolGroupBlockProps): JSX.Element {
  const blocks = () => groupConsecutiveToolSteps(props.steps);
  const anyRunning = () => props.steps.some((s) => s.status === "running");

  const renderBlocks = (): JSX.Element => (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-tools` : undefined}
      class="w-full gap-1.5"
    >
      <Each of={blocks()} key={(b) => b.id}>
        {(block) => (
          <If
            when={block().kind === "group"}
            else={(() => {
              const single = block() as Extract<ToolStepBlock, { kind: "single" }>;
              const linkedApproval = single.step.approvalId
                ? props.approvalsById?.get(single.step.approvalId) ?? null
                : null;
              return (
                <View class="w-full gap-1.5">
                  <ToolStepRenderer
                    step={single.step}
                    isLive={props.isLive}
                    defaultExpanded={props.defaultExpanded}
                    onInspectFile={props.onInspectFile}
                    onOpenDiffInspector={props.onOpenDiffInspector}
                    onInspectSubagent={props.onInspectSubagent}
                    testIDPrefix={props.testIDPrefix}
                  />
                  <If when={Boolean(linkedApproval && props.onDecideApproval)}>
                    <HitlApprovalCard
                      item={fromServerApproval(linkedApproval!)}
                      isLive={props.isLive}
                      enableHotkeys={false}
                      onDecide={(decision: HitlDecision, reason?: string) => {
                        const mapped = decision === "deny" ? "rejected" : "approved";
                        return props.onDecideApproval?.(linkedApproval!, mapped, reason);
                      }}
                    />
                  </If>
                </View>
              );
            })()}
          >
            <CategorizedToolGroupCard
              block={block() as Extract<ToolStepBlock, { kind: "group" }>}
              isLive={props.isLive}
              defaultExpanded={props.defaultExpanded}
              onInspectFile={props.onInspectFile}
              onOpenDiffInspector={props.onOpenDiffInspector}
              onInspectSubagent={props.onInspectSubagent}
              testIDPrefix={props.testIDPrefix}
            />
          </If>
        )}
      </Each>
    </View>
  );

  return (
    <If when={props.steps.length > 0}>
      <If when={Boolean(props.wrapTurnProcess)} else={renderBlocks()}>
        <TurnProcessCollapsible
          elapsedMs={props.turnElapsedMs}
          stepCount={props.steps.length}
          running={anyRunning() || props.turnCompleted === false}
          defaultExpanded={props.defaultExpanded}
          testIDPrefix={props.testIDPrefix ? `${props.testIDPrefix}-turn-process` : undefined}
        >
          {renderBlocks()}
        </TurnProcessCollapsible>
      </If>
    </If>
  );
}
