/**
 * ToolGroupBlock — ZCode-style native tool call & consecutive read/search grouping
 * block shared by BOTH `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`).
 * - Groups consecutive read/search tools into a compact collapsible summary card.
 * - Shows running/completed/failed/approval status dot, tabular duration, expandable
 *   parameters/output, error highlight (error-first clarity), and inline HITL approvals.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import { ToneIcon } from "../../ui";
import { InlineApprovalCard } from "../bots/MessageRichBlocks";
import { AGENT_MOTION, G2 } from "./motionPresets";
import {
  formatApprovalPresentation,
  formatToolDuration,
  groupConsecutiveToolSteps,
  type ToolStepBlock,
  type UnifiedToolStatus,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export interface ToolGroupBlockProps {
  steps: UnifiedToolStep[];
  approvalsById?: Map<string, ApprovalItem>;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => void | Promise<void>;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}

function toolStatusDotClass(status: UnifiedToolStatus): string {
  if (status === "failed") return "bg-destructive";
  if (status === "running" || status === "pending_approval") return "bg-warning";
  return "bg-added";
}

function toolStatusLabel(status: UnifiedToolStatus): string {
  if (status === "failed") return t("agent.status.failed");
  if (status === "running") return t("agent.status.running");
  if (status === "pending_approval") return t("agent.approval.pending");
  return t("agent.status.done");
}

function ToolStepDetailBody(props: {
  step: UnifiedToolStep;
  testIDPrefix?: string;
}): JSX.Element {
  const hasDetails = () =>
    Boolean(props.step.args || props.step.output || props.step.error);

  return (
    <If when={hasDetails()}>
      <View
        testID={props.testIDPrefix ? `${props.testIDPrefix}-details` : undefined}
        class="gap-2 pt-1.5"
      >
        <If when={Boolean(props.step.args)}>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-ink-tertiary">{t("agent.tools.args")}</Text>
            <View style={G2} class="rounded-[8px] bg-code-bg border border-border px-2.5 py-2">
              <Text
                style={{
                  fontSize: typographyPrefs().codeFontSize,
                  fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                }}
                class="text-xs font-mono text-foreground"
              >
                {props.step.args}
              </Text>
            </View>
          </View>
        </If>

        <If when={Boolean(props.step.error)}>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-destructive">{t("agent.tools.error")}</Text>
            <View
              testID={props.testIDPrefix ? `${props.testIDPrefix}-error` : undefined}
              style={G2}
              class="rounded-[8px] bg-destructive/12 border border-destructive/30 px-2.5 py-2"
            >
              <Text class="text-xs font-mono text-destructive">{props.step.error}</Text>
            </View>
          </View>
        </If>

        <If when={Boolean(props.step.output) && !props.step.error}>
          <View class="gap-1">
            <Text class="text-[11px] font-medium text-ink-tertiary">{t("agent.tools.output")}</Text>
            <View style={G2} class="rounded-[8px] bg-code-bg border border-border px-2.5 py-2">
              <Text
                style={{
                  fontSize: typographyPrefs().codeFontSize,
                  fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                }}
                class="text-xs font-mono text-foreground"
              >
                {props.step.output}
              </Text>
            </View>
          </View>
        </If>
      </View>
    </If>
  );
}

function SingleToolCard(props: {
  step: UnifiedToolStep;
  approval?: ApprovalItem | null;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => void | Promise<void>;
  defaultExpanded?: boolean;
  testIDPrefix?: string;
}): JSX.Element {
  const expanded = signal(Boolean(props.defaultExpanded) || props.step.status === "failed");
  const durationLabel = () => formatToolDuration(props.step.durationMs);
  const canExpand = () =>
    Boolean(props.step.args || props.step.output || props.step.error);
  const headline = () => {
    const raw = props.step.summary?.trim() || props.step.name;
    if (/^Execute\s+tool:/i.test(raw) || /\bin\s+space\s+[0-9a-f-]{36}/i.test(raw)) {
      return formatApprovalPresentation({ title: raw, toolName: props.step.name }).title;
    }
    return raw;
  };

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}` : undefined}
      style={G2}
      class={`w-full rounded-[10px] border px-3 py-2 gap-1.5 ${
        props.step.status === "failed"
          ? "bg-destructive/6 border-destructive/30"
          : "bg-tint-field border-border"
      }`}
    >
      <Button
        testID={
          props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}-toggle` : undefined
        }
        style={AGENT_MOTION.hover}
        onPress={() => {
          if (canExpand()) expanded.update((v) => !v);
        }}
        class="w-full flex-row items-center justify-between gap-2"
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View
            class={`w-1.5 h-1.5 rounded-full shrink-0 ${toolStatusDotClass(props.step.status)}`}
          />
          <Text class="text-xs font-medium text-foreground truncate flex-1">
            {headline()}
          </Text>
          <If when={props.step.name && props.step.name !== headline()}>
            <Text class="text-[11px] font-mono text-ink-tertiary shrink-0">
              {props.step.name}
            </Text>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5 shrink-0">
          <If when={Boolean(durationLabel())}>
            <Text class="text-[11px] text-ink-tertiary tabular-nums">{durationLabel()}</Text>
          </If>
          <Text
            class={`text-[11px] ${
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
            <ToneIcon
              name={expanded() ? "chevron-down" : "chevron-right"}
              size={12}
              class="tint-ink-tertiary shrink-0"
            />
          </If>
        </View>
      </Button>

      <If when={expanded()}>
        <ToolStepDetailBody
          step={props.step}
          testIDPrefix={
            props.testIDPrefix ? `${props.testIDPrefix}-step-${props.step.id}` : undefined
          }
        />
      </If>

      <If when={Boolean(props.approval && props.onDecideApproval)}>
        <View class="pt-1">
          <InlineApprovalCard
            approval={props.approval!}
            onDecide={props.onDecideApproval!}
          />
        </View>
      </If>
    </View>
  );
}

function ReadSearchGroupCard(props: {
  block: Extract<ToolStepBlock, { kind: "group" }>;
  defaultExpanded?: boolean;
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
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-group` : undefined}
      class="w-full gap-1.5"
    >
      <Button
        testID={props.testIDPrefix ? `${props.testIDPrefix}-group-toggle` : undefined}
        style={AGENT_MOTION.hover}
        onPress={() => expanded.update((v) => !v)}
        class="self-start max-w-full px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
      >
        <View
          class={`w-1.5 h-1.5 rounded-full shrink-0 ${toolStatusDotClass(props.block.status)}`}
        />
        <Text class="text-xs font-medium text-ink-secondary tabular-nums truncate">
          {summaryText()}
        </Text>
        <If when={Boolean(durationLabel())}>
          <Text class="text-[11px] text-ink-tertiary tabular-nums shrink-0">
            {durationLabel()}
          </Text>
        </If>
        <ToneIcon
          name={expanded() ? "chevron-down" : "chevron-right"}
          size={12}
          class="tint-ink-tertiary shrink-0"
        />
      </Button>

      <If when={expanded()}>
        <View
          testID={props.testIDPrefix ? `${props.testIDPrefix}-group-list` : undefined}
          style={G2}
          class="w-full rounded-[10px] bg-tint-field border border-border px-3 py-2 gap-1.5"
        >
          <Each of={props.block.steps} key={(s) => s.id}>
            {(step) => {
              const hasDetail = () => Boolean(step().args || step().output || step().error);
              const isRowOpen = () => expandedStepId() === step().id;
              const dur = () => formatToolDuration(step().durationMs);
              return (
                <View class="gap-1">
                  <Button
                    testID={
                      props.testIDPrefix
                        ? `${props.testIDPrefix}-group-item-${step().id}`
                        : undefined
                    }
                    style={AGENT_MOTION.hover}
                    onPress={() => {
                      if (!hasDetail()) return;
                      expandedStepId.set(isRowOpen() ? null : step().id);
                    }}
                    class="w-full flex-row items-center justify-between gap-2 py-0.5"
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <View
                        class={`w-1.5 h-1.5 rounded-full shrink-0 ${toolStatusDotClass(step().status)}`}
                      />
                      <Text class="text-xs text-foreground truncate flex-1">
                        {step().summary?.trim() || step().name}
                      </Text>
                    </View>
                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <Text class="text-[11px] font-mono text-ink-tertiary">{step().name}</Text>
                      <If when={Boolean(dur())}>
                        <Text class="text-[11px] text-ink-tertiary tabular-nums">{dur()}</Text>
                      </If>
                      <If when={hasDetail()}>
                        <ToneIcon
                          name={isRowOpen() ? "chevron-down" : "chevron-right"}
                          size={11}
                          class="tint-ink-tertiary shrink-0"
                        />
                      </If>
                    </View>
                  </Button>

                  <If when={isRowOpen()}>
                    <ToolStepDetailBody
                      step={step()}
                      testIDPrefix={
                        props.testIDPrefix
                          ? `${props.testIDPrefix}-group-item-${step().id}`
                          : undefined
                      }
                    />
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function ToolGroupBlock(props: ToolGroupBlockProps): JSX.Element {
  const blocks = () => groupConsecutiveToolSteps(props.steps);

  return (
    <If when={props.steps.length > 0}>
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
                  <SingleToolCard
                    step={single.step}
                    approval={linkedApproval}
                    onDecideApproval={props.onDecideApproval}
                    defaultExpanded={props.defaultExpanded}
                    testIDPrefix={props.testIDPrefix}
                  />
                );
              })()}
            >
              <ReadSearchGroupCard
                block={block() as Extract<ToolStepBlock, { kind: "group" }>}
                defaultExpanded={props.defaultExpanded}
                testIDPrefix={props.testIDPrefix}
              />
            </If>
          )}
        </Each>
      </View>
    </If>
  );
}
