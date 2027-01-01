/**
 * ToolGroupBlock — ZCode-grade categorized tool call & consecutive read/search grouping
 * block shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`) (ZC-04/ZC-26).
 * - Uses native `<Collapsible reveal revealSpring={COLLAPSIBLE_SPRING}>` (zero JS height clip).
 * - Delegates specialized tool rendering to `ToolStepRenderers` (Edit/Execute/Read&Search/MCP/Subagent).
 * - Renders inline approvals via shared `HitlApprovalCard` (eliminating duplicate approval cards).
 * - Fill-OR-Border (no `bg-tint-field border`), zero `text-[11px]`, zero `transition-all`.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button, Collapsible } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/types";
import { ToneIcon } from "../../ui";
import { HitlApprovalCard } from "./HitlApprovalCard";
import {
  AGENT_MOTION,
  COLLAPSIBLE_SPRING,
  G2,
  resolveMotionStyle,
} from "./motionPresets";
import {
  CategorizedToolStepBody,
  SubagentSummaryRow,
  toolCategoryLabel,
  ToolStatusGlyph,
  type ToolStepActionCallbacks,
} from "./ToolStepRenderers";
import {
  classifyToolStep,
  computeTurnWorkSummary,
  formatApprovalPresentation,
  formatToolDuration,
  groupConsecutiveToolSteps,
  type ToolStepBlock,
  type UnifiedToolStatus,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface ToolGroupBlockProps extends ToolStepActionCallbacks {
  steps: UnifiedToolStep[];
  approvalsById?: Map<string, ApprovalItem>;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => void | Promise<void>;
  defaultExpanded?: boolean;
  isLive?: boolean;
  testIDPrefix?: string;
}

function toolStatusLabel(status: UnifiedToolStatus): string {
  if (status === "failed") return t("agent.status.failed");
  if (status === "running") return t("agent.status.running");
  if (status === "pending_approval") return t("agent.approval.pending");
  return t("agent.status.done");
}

function SingleToolCard(props: {
  step: UnifiedToolStep;
  approval?: ApprovalItem | null;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => void | Promise<void>;
  callbacks?: ToolStepActionCallbacks;
  defaultExpanded?: boolean;
  isLive?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const category = () => classifyToolStep(props.step);
  const autoOpenEditOrExec = () =>
    (category() === "edit" && Boolean(props.step.filePath || props.step.diffPatch)) ||
    (category() === "execute" && props.step.status === "running");

  const expanded = signal(
    Boolean(props.defaultExpanded) ||
      props.step.status === "failed" ||
      autoOpenEditOrExec(),
  );

  const durationLabel = () => formatToolDuration(props.step.durationMs);
  const canExpand = () =>
    Boolean(
      props.step.args ||
        props.step.output ||
        props.step.error ||
        props.step.diffPatch ||
        props.step.filePath ||
        props.step.backgroundTaskId,
    );

  const headline = () => {
    const raw = props.step.summary?.trim() || props.step.name;
    if (/^Execute\s+tool:/i.test(raw) || /\bin\s+space\s+[0-9a-f-]{36}/i.test(raw)) {
      return formatApprovalPresentation({ title: raw, toolName: props.step.name }).title;
    }
    return raw;
  };

  if (category() === "subagent") {
    return (
      <SubagentSummaryRow
        step={props.step}
        onInspectSubagent={props.callbacks?.onInspectSubagent}
        testIDPrefix={props.testIDPrefix}
      />
    );
  }

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-md px-3 py-2 gap-1.5 ${
        props.step.status === "failed" ? "bg-destructive/8" : "bg-tint-field"
      }`}
    >
      <Collapsible
        open={expanded()}
        reveal={true}
        revealSpring={COLLAPSIBLE_SPRING}
        class="w-full"
        content={
          <CategorizedToolStepBody
            step={props.step}
            callbacks={props.callbacks}
            testIDPrefix={
              props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}` : undefined
            }
          />
        }
      >
        <Button
          testID={
            props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}-toggle` : undefined
          }
          accessibilityState={{ expanded: expanded() }}
          style={resolveMotionStyle(AGENT_MOTION.hover)}
          onPress={() => {
            if (canExpand()) expanded.update((v) => !v);
          }}
          class="w-full flex-row items-center justify-between gap-2"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToolStatusGlyph
              status={props.step.status}
              isLive={props.step.isLive ?? props.isLive}
            />
            <Text class="text-xs font-medium text-ink-tertiary shrink-0">
              {toolCategoryLabel(category())}
            </Text>
            <Text class="text-xs font-medium text-foreground truncate flex-1">
              {headline()}
            </Text>
            <If when={props.step.name && props.step.name !== headline()}>
              <Text class="text-xs font-mono text-ink-tertiary shrink-0">
                {props.step.name}
              </Text>
            </If>
          </View>

          <View class="flex-row items-center gap-1.5 shrink-0">
            <If when={Boolean(durationLabel())}>
              <Text class="text-xs text-ink-tertiary tabular-nums">{durationLabel()}</Text>
            </If>
            <Text
              class={`text-xs ${
                props.step.status === "failed"
                  ? "text-destructive font-medium"
                  : props.step.status === "running" || props.step.status === "pending_approval"
                    ? "text-attention font-medium"
                    : "text-ink-tertiary"
              }`}
            >
              {toolStatusLabel(props.step.status)}
            </Text>
            <If when={canExpand()}>
              <View
                style={{
                  ...resolveMotionStyle(AGENT_MOTION.chevron),
                  transform: expanded() ? [{ rotate: "90deg" }] : [{ rotate: "0deg" }],
                }}
                class="shrink-0"
              >
                <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
              </View>
            </If>
          </View>
        </Button>
      </Collapsible>

      <If when={Boolean(props.approval && props.onDecideApproval)}>
        <View class="pt-1">
          {(() => {
            const apr = props.approval!;
            const pres = formatApprovalPresentation({
              title: apr.title,
              toolName: apr.tool_name,
              payloadPreview: apr.payload_preview,
            });
            return (
              <HitlApprovalCard
                approvalId={apr.id}
                title={pres.title}
                detail={pres.payloadPreview}
                toolCode={pres.toolCode}
                riskLevel={apr.risk_level ?? "medium"}
                status={apr.status}
                isLive={props.isLive}
                showAllowWorkspace={false}
                enableShortcuts={false}
                onDecision={(decision) => {
                  const mapped = decision === "reject" ? "rejected" : "approved";
                  void props.onDecideApproval?.(apr, mapped);
                }}
              />
            );
          })()}
        </View>
      </If>
    </View>
  );
}

function ReadSearchGroupCard(props: {
  block: Extract<ToolStepBlock, { kind: "group" }>;
  callbacks?: ToolStepActionCallbacks;
  defaultExpanded?: boolean;
  isLive?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(
    Boolean(props.defaultExpanded) || props.block.status === "failed",
  );
  const expandedStepId = signal<string | null>(null);

  const count = () => props.block.steps.length;
  const durationLabel = () => formatToolDuration(props.block.totalDurationMs);

  const summaryText = () => {
    const status = props.block.status;
    if (status === "running") {
      return t("agent.tools.groupRunning", { count: count() });
    }
    if (status === "failed") {
      return t("agent.tools.groupFailed", { count: count() });
    }
    return t("agent.tools.groupDone", { count: count() });
  };

  return (
    <Collapsible
      testID={props.testIDPrefix ? `${props.testIDPrefix}-group` : undefined}
      open={expanded()}
      reveal={true}
      revealSpring={COLLAPSIBLE_SPRING}
      class="w-full gap-1.5"
      content={
        <View
          testID={props.testIDPrefix ? `${props.testIDPrefix}-group-list` : undefined}
          style={G2}
          class="w-full rounded-md bg-tint-field px-3 py-2 gap-1.5"
        >
          <Each of={props.block.steps} key={(s) => s.id}>
            {(step) => {
              const hasDetail = () =>
                Boolean(step().args || step().output || step().error || step().filePath);
              const isRowOpen = () => expandedStepId() === step().id;
              const dur = () => formatToolDuration(step().durationMs);
              return (
                <Collapsible
                  open={isRowOpen()}
                  reveal={true}
                  revealSpring={COLLAPSIBLE_SPRING}
                  class="gap-1"
                  content={
                    <CategorizedToolStepBody
                      step={step()}
                      callbacks={props.callbacks}
                      testIDPrefix={
                        props.testIDPrefix
                          ? `${props.testIDPrefix}-group-item-${step().id}`
                          : undefined
                      }
                    />
                  }
                >
                  <Button
                    testID={
                      props.testIDPrefix
                        ? `${props.testIDPrefix}-group-item-${step().id}`
                        : undefined
                    }
                    accessibilityState={{ expanded: isRowOpen() }}
                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                    onPress={() => {
                      if (!hasDetail()) return;
                      expandedStepId.set(isRowOpen() ? null : step().id);
                    }}
                    class="w-full flex-row items-center justify-between gap-2 py-0.5"
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <ToolStatusGlyph
                        status={step().status}
                        isLive={step().isLive ?? props.isLive}
                      />
                      <Text class="text-xs text-foreground truncate flex-1">
                        {step().summary?.trim() || step().name}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <Text class="text-xs font-mono text-ink-tertiary">{step().name}</Text>
                      <If when={Boolean(dur())}>
                        <Text class="text-xs text-ink-tertiary tabular-nums">{dur()}</Text>
                      </If>
                      <If when={hasDetail()}>
                        <ToneIcon
                          name={isRowOpen() ? "chevron-down" : "chevron-right"}
                          size={12}
                          class="tint-ink-tertiary shrink-0"
                        />
                      </If>
                    </View>
                  </Button>
                </Collapsible>
              );
            }}
          </Each>
        </View>
      }
    >
      <Button
        testID={props.testIDPrefix ? `${props.testIDPrefix}-group-toggle` : undefined}
        accessibilityState={{ expanded: expanded() }}
        style={resolveMotionStyle(AGENT_MOTION.hover)}
        onPress={() => expanded.update((v) => !v)}
        class="self-start max-w-full h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
      >
        <ToolStatusGlyph status={props.block.status} isLive={props.isLive} />
        <Text class="text-xs font-medium text-ink-secondary tabular-nums truncate">
          {summaryText()}
        </Text>
        <If when={Boolean(durationLabel())}>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {durationLabel()}
          </Text>
        </If>
        <View
          style={{
            ...resolveMotionStyle(AGENT_MOTION.chevron),
            transform: expanded() ? [{ rotate: "90deg" }] : [{ rotate: "0deg" }],
          }}
          class="shrink-0"
        >
          <ToneIcon name="chevron-right" size={12} class="tint-ink-tertiary" />
        </View>
      </Button>
    </Collapsible>
  );
}

export function ToolGroupBlock(props: ToolGroupBlockProps): JSX.Element {
  const blocks = () => groupConsecutiveToolSteps(props.steps);
  const workSummary = () => computeTurnWorkSummary(props.steps);
  const turnCollapsed = signal(false);

  const callbacks: ToolStepActionCallbacks = {
    onOpenFile: props.onOpenFile,
    onOpenBackgroundTask: props.onOpenBackgroundTask,
    onInspectSubagent: props.onInspectSubagent,
  };

  const showTurnSummaryPill = () =>
    !workSummary().running &&
    workSummary().totalSteps >= 3 &&
    workSummary().totalDurationMs > 0;

  return (
    <If when={props.steps.length > 0}>
      <View
        testID={props.testIDPrefix ? `${props.testIDPrefix}-tools` : undefined}
        class="w-full gap-1.5"
      >
        <If when={showTurnSummaryPill()}>
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-turn-work-toggle` : undefined}
            accessibilityState={{ expanded: !turnCollapsed() }}
            style={resolveMotionStyle(AGENT_MOTION.hover)}
            onPress={() => turnCollapsed.update((v) => !v)}
            class="self-start h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
          >
            <ToneIcon name="check" size={12} class="tint-added shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary tabular-nums">
              {`${t("agent.status.done")} · ${workSummary().totalSteps} · ${formatToolDuration(workSummary().totalDurationMs)}`}
            </Text>
            <ToneIcon
              name={turnCollapsed() ? "chevron-right" : "chevron-down"}
              size={12}
              class="tint-ink-tertiary shrink-0"
            />
          </Button>
        </If>

        <Collapsible
          open={!turnCollapsed()}
          reveal={true}
          revealSpring={COLLAPSIBLE_SPRING}
          class="w-full"
          content={
            <View class="w-full gap-1.5">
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
                        <SingleToolCard
                          step={single.step}
                          approval={linkedApproval}
                          onDecideApproval={props.onDecideApproval}
                          callbacks={callbacks}
                          defaultExpanded={props.defaultExpanded}
                          isLive={props.isLive}
                          testIDPrefix={props.testIDPrefix}
                        />
                      );
                    })()}
                  >
                    <ReadSearchGroupCard
                      block={block() as Extract<ToolStepBlock, { kind: "group" }>}
                      callbacks={callbacks}
                      defaultExpanded={props.defaultExpanded}
                      isLive={props.isLive}
                      testIDPrefix={props.testIDPrefix}
                    />
                  </If>
                )}
              </Each>
            </View>
          }
        />
      </View>
    </If>
  );
}
