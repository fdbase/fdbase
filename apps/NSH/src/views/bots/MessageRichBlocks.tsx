/**
 * MessageRichBlocks — Shared rich message presentation core for both
 * `BotsStreamPane` and `ChatStreamPane` (`ZC-02`, `ZC-03`, `ZC-05`, `ZC-14`, `ZC-18`, `ZC-19`, `ZC-26`):
 * - Native `<TextView options={{ streaming }} />` with `TONE_MARKDOWN_CLASSES` + `buildToneMarkdownStyles`
 * - Height-locked 30Hz TTFT breathing slot + 140ms first-token reveal + streaming caret
 * - Upgraded `CodeBlockCard`: language label, width-locked `ToneCopyButton` (0px jump),
 *   soft-wrap toggle, non-selectable `tabular-nums` line numbers, >30-line auto-collapse (settled only),
 *   and Send-to-Terminal / Save-as-Space-Page callbacks
 * - Semantic `path:line` / `#L30-L35` link detection & callback
 * - Eliminates legacy `ToolTraceCollapsible` (delegates directly to `ToolGroupBlock`)
 *   and unifies approvals onto shared `HitlApprovalCard`
 * - Hover noise-reduced `MessageActionBar` (fixed-width copy, quote, edit-resend, regenerate, timestamp)
 */
import { createMotion, effect, type JSX, reduceMotion, signal, Text, View } from "nsh";
import {
  Button,
  TextView,
  type TextViewCodeBlock,
  type TextViewRange,
} from "nsh/base";
import { t } from "../../lib/i18n";
import { typographyPrefs, windowActive } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { ApprovalItem } from "../../lib/types";
import {
  buildToneMarkdownStyles,
  getToneMarkdownOptions,
  TONE_MARKDOWN_CLASSES,
  ToneCopyButton,
  ToneIcon,
} from "../../ui";
import { HitlApprovalCard } from "../agent/HitlApprovalCard";
import {
  AGENT_MOTION,
  createFirstTokenRevealMotion,
  createTtftBreathSpec,
  G2,
  resolveMotionStyle,
} from "../agent/motionPresets";
import { ToolGroupBlock } from "../agent/ToolGroupBlock";
import {
  formatApprovalPresentation,
  toolTraceStepsToUnifiedSteps,
} from "../agent/zcodeChatModel";
import {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  formatQuotedMessage,
  isShellLanguage,
  linkifyFileLineRefs,
  type MessageContentSegment,
  type MessageMarkdownSection,
  normalizeToolStepStatus,
  parseFileLineLink,
  parseMessageSegments,
  parseToolTraceBlock,
  type SaveCodeAsPagePayload,
  splitToolTraceSections,
  type ToolTraceStep,
} from "./messageRichParser";

export {
  extractApprovalIdsFromContent,
  type FileLineLinkRef,
  formatQuotedMessage,
  isShellLanguage,
  linkifyFileLineRefs,
  type MessageContentSegment,
  type MessageMarkdownSection,
  normalizeToolStepStatus,
  parseFileLineLink,
  parseMessageSegments,
  parseToolTraceBlock,
  type SaveCodeAsPagePayload,
  splitToolTraceSections,
  type ToolTraceStep,
};

const CODE_COLLAPSE_THRESHOLD_LINES = 30;
const CODE_COLLAPSED_PREVIEW_LINES = 20;

/* ── ZC-02: Height-Locked TTFT Breathing Slot & Streaming Caret ───────── */

function StreamingCaret(): JSX.Element {
  return <View class="w-1.5 h-3.5 bg-foreground rounded-xs" />;
}

function TtftBreathingSlot(): JSX.Element {
  const breath = createMotion();

  effect(() => {
    if (windowActive() && !reduceMotion()) {
      void breath.play(createTtftBreathSpec(1400));
    } else {
      breath.stop();
    }
  });

  return (
    <View
      testID="bots-ttft-breathing"
      class="min-h-[26px] flex-row items-center gap-2 py-0.5"
    >
      <View style={breath.style} class="h-4 w-4 rounded-full bg-tint-strong shrink-0" />
      <StreamingCaret />
    </View>
  );
}

/* ── ZC-03: Upgraded CodeBlockCard with Native GPUI Syntax Highlight ──── */

export interface CodeBlockCardProps {
  language: string;
  code: string;
  streaming?: boolean;
  testIDPrefix?: string;
  onSendToTerminal?: (code: string) => void;
  onSaveAsPage?: (payload: SaveCodeAsPagePayload) => void;
}

export function CodeBlockCard(props: CodeBlockCardProps): JSX.Element {
  const wrapped = signal(false);
  const showLineNumbers = signal(false);

  const lines = () => props.code.split(/\r?\n/);
  const totalLines = () => lines().length;
  const isCollapsible = () => !props.streaming && totalLines() > CODE_COLLAPSE_THRESHOLD_LINES;

  const expandedOverride = signal<boolean | null>(null);
  const isCollapsed = () => {
    if (!isCollapsible()) return false;
    const override = expandedOverride();
    return override === null ? true : !override;
  };

  const displayedCode = () => {
    if (!isCollapsed()) return props.code;
    return lines().slice(0, CODE_COLLAPSED_PREVIEW_LINES).join("\n");
  };

  const displayedLineNumbers = () => {
    const count = isCollapsed() ? CODE_COLLAPSED_PREVIEW_LINES : totalLines();
    const nums: string[] = [];
    for (let i = 1; i <= count; i += 1) {
      nums.push(String(i));
    }
    return nums.join("\n");
  };

  const codeBlockDoc = () => ({
    blocks: [
      {
        type: "codeBlock" as const,
        language: props.language || "text",
        code: displayedCode(),
        wrap: wrapped(),
      },
    ],
  });

  const monoStyle = () => ({
    fontSize: typographyPrefs().codeFontSize,
    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
  });

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-card` : undefined}
      style={G2}
      class="w-full rounded-md bg-code-bg border border-border overflow-hidden"
    >
      <View class="px-3 py-1.5 border-b border-border flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-xs font-mono text-ink-tertiary">
            {props.language || "text"}
          </Text>
          <If when={totalLines() > 1}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {`${totalLines()} 行`}
            </Text>
          </If>
        </View>

        <View class="flex-row flex-wrap items-center justify-end gap-1 shrink-0">
          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-wrap` : undefined}
            accessibilityLabel={t("agent.code.wrap")}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => wrapped.update((v) => !v)}
            class={`h-7 px-2 rounded-sm flex-row items-center gap-1 active:scale-[0.97] ${
              wrapped() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-xs font-medium ${wrapped() ? "text-foreground" : "text-ink-secondary"}`}
            >
              {t("agent.code.wrap")}
            </Text>
          </Button>

          <Button
            testID={props.testIDPrefix ? `${props.testIDPrefix}-lines` : undefined}
            accessibilityLabel={t("agent.code.lineNumbers")}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={() => showLineNumbers.update((v) => !v)}
            class={`h-7 px-2 rounded-sm flex-row items-center gap-1 active:scale-[0.97] ${
              showLineNumbers() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <Text
              class={`text-xs font-medium ${
                showLineNumbers() ? "text-foreground" : "text-ink-secondary"
              }`}
            >
              {t("agent.code.lineNumbers")}
            </Text>
          </Button>

          <If when={isCollapsible()}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-collapse` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => expandedOverride.set(isCollapsed())}
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                {isCollapsed()
                  ? `${t("agent.code.expand")} (${totalLines()})`
                  : t("agent.code.collapse")}
              </Text>
            </Button>
          </If>

          <If when={Boolean(props.onSendToTerminal && isShellLanguage(props.language))}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-terminal` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onSendToTerminal?.(props.code)}
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <ToneIcon name="terminal" size={12} class="tint-ink-secondary" />
              <Text class="text-xs font-medium text-ink-secondary">
                {t("agent.code.sendToTerminal")}
              </Text>
            </Button>
          </If>

          <If when={Boolean(props.onSaveAsPage)}>
            <Button
              testID={props.testIDPrefix ? `${props.testIDPrefix}-save-page` : undefined}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() =>
                props.onSaveAsPage?.({
                  language: props.language || "text",
                  code: props.code,
                })
              }
              class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
            >
              <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
              <Text class="text-xs font-medium text-ink-secondary">
                {t("agent.code.saveAsPage")}
              </Text>
            </Button>
          </If>

          <ToneCopyButton
            text={() => props.code}
            label={t("agent.code.copy")}
            copiedLabel={t("agent.code.copied")}
            size="sm"
            testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
          />
        </View>
      </View>

      <View class="flex-row items-start">
        <If when={showLineNumbers()}>
          <View
            testID={props.testIDPrefix ? `${props.testIDPrefix}-gutter` : undefined}
            class="pl-3 pr-2 py-2.5 border-r border-border bg-surface/50 select-none shrink-0"
          >
            <Text
              style={monoStyle()}
              class="text-xs font-mono text-ink-tertiary leading-relaxed text-right tabular-nums select-none"
            >
              {displayedLineNumbers()}
            </Text>
          </View>
        </If>

        <View class="flex-1 min-w-0 px-3 py-2">
          <TextView
            document={codeBlockDoc()}
            selectable={true}
            codeBlockLanguageLabel={false}
            codeBlockScrollbar={!wrapped()}
            classes={{
              root: "text-sm text-foreground",
              codeBlock: "bg-transparent border-0 p-0",
              codeBlockCode: "font-mono text-sm leading-relaxed text-foreground",
            }}
            styles={buildToneMarkdownStyles(typographyPrefs())}
            class="w-full"
          />
        </View>
      </View>

      <If when={isCollapsed()}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-expand-footer` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => expandedOverride.set(true)}
          class="w-full py-1.5 border-t border-border bg-surface/60 hover:bg-tint-field items-center justify-center"
        >
          <Text class="text-xs font-medium text-ink-secondary tabular-nums">
            {`${t("agent.code.expand")}（共 ${totalLines()} 行）`}
          </Text>
        </Button>
      </If>
    </View>
  );
}

/* ── ZC-18: Hover Noise-Reduced MessageActionBar ──────────────────────── */

export interface MessageActionBarProps {
  content: string;
  timestamp?: string;
  hoverReveal?: boolean;
  onQuote?: () => void;
  onEditResend?: () => void;
  onRegenerate?: () => void;
  testIDPrefix?: string;
  align?: "start" | "end";
}

export function MessageActionBar(props: MessageActionBarProps): JSX.Element {
  const revealClass = () =>
    props.hoverReveal
      ? "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      : "";

  return (
    <View
      testID={props.testIDPrefix ? `${props.testIDPrefix}-actions` : undefined}
      class={`flex-row flex-wrap items-center gap-1 pt-0.5 ${
        props.align === "end" ? "justify-end" : "justify-start"
      } ${revealClass()}`}
    >
      <If when={Boolean(props.timestamp)}>
        <Text class="text-xs text-ink-tertiary tabular-nums px-1">
          {props.timestamp ?? ""}
        </Text>
      </If>

      <ToneCopyButton
        text={() => props.content}
        label={t("agent.msg.copy")}
        copiedLabel={t("agent.msg.copied")}
        size="sm"
        testID={props.testIDPrefix ? `${props.testIDPrefix}-copy` : undefined}
      />

      <If when={Boolean(props.onQuote)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-quote` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onQuote?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <Text class="text-xs text-ink-secondary">引用回复</Text>
        </Button>
      </If>

      <If when={Boolean(props.onEditResend)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-edit-resend` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onEditResend?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="pencil" size={12} class="tint-ink-secondary" />
          <Text class="text-xs text-ink-secondary">{t("agent.msg.editResend")}</Text>
        </Button>
      </If>

      <If when={Boolean(props.onRegenerate)}>
        <Button
          testID={props.testIDPrefix ? `${props.testIDPrefix}-regenerate` : undefined}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={() => props.onRegenerate?.()}
          class="h-7 px-2 rounded-sm bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
        >
          <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary" />
          <Text class="text-xs text-ink-secondary">{t("agent.msg.regenerate")}</Text>
        </Button>
      </If>
    </View>
  );
}

/* ── ZC-05: Unified Approval Adapter Delegating to HitlApprovalCard ───── */

export function InlineApprovalCard(props: {
  approval: ApprovalItem;
  isLive?: boolean;
  onDecide: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => void | Promise<void>;
  testID?: string;
}): JSX.Element {
  const presentation = () =>
    formatApprovalPresentation({
      title: props.approval.title,
      toolName: props.approval.tool_name,
      payloadPreview: props.approval.payload_preview,
    });

  return (
    <HitlApprovalCard
      approvalId={props.approval.id}
      title={presentation().title}
      detail={presentation().payloadPreview}
      toolCode={presentation().toolCode}
      riskLevel={props.approval.risk_level}
      status={props.approval.status}
      isLive={props.isLive ?? false}
      showAllowWorkspace={false}
      testID={props.testID ?? `inline-approval-${props.approval.id}`}
      approveTestID={`approval-approve-${props.approval.id}`}
      rejectTestID={`approval-reject-${props.approval.id}`}
      onDecision={(decision, note) => {
        const mapped = decision === "reject" ? "rejected" : "approved";
        void props.onDecide(props.approval, mapped, note);
      }}
    />
  );
}

/* ── ZC-02 / ZC-03 / ZC-26: Unified MessageRichBody ───────────────────── */

export interface MessageRichBodyProps {
  content: string;
  streaming?: boolean;
  isUser?: boolean;
  liveToolSteps?: ToolTraceStep[];
  approvalsById?: Map<string, ApprovalItem>;
  onDecideApproval?: (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    note?: string,
  ) => void | Promise<void>;
  onSendToTerminal?: (code: string) => void;
  onSaveAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  searchMatches?: TextViewRange[];
  currentSearchMatch?: number | null;
  testIDPrefix?: string;
}

export function MessageRichBody(props: MessageRichBodyProps): JSX.Element {
  const sections = () => splitToolTraceSections(props.content);
  const firstTokenMotion = createFirstTokenRevealMotion(Boolean(props.streaming));

  const handleLinkPress = (ev: { url: string }) => {
    const parsed = parseFileLineLink(ev.url);
    if (parsed) {
      props.onOpenFileLink?.(parsed);
    }
  };

  return (
    <View class="gap-2 w-full">
      <If when={Boolean(props.liveToolSteps && props.liveToolSteps.length > 0)}>
        <ToolGroupBlock
          steps={toolTraceStepsToUnifiedSteps(props.liveToolSteps ?? [])}
          approvalsById={props.approvalsById}
          onDecideApproval={props.onDecideApproval}
          testIDPrefix={props.testIDPrefix ? `${props.testIDPrefix}-live-trace` : undefined}
        />
      </If>

      <If
        when={sections().length > 0}
        else={
          <If when={Boolean(props.streaming)}>
            <TtftBreathingSlot />
          </If>
        }
      >
        <View style={props.streaming ? firstTokenMotion.style : undefined} class="gap-2 w-full">
          <Each of={sections()} key={(_, idx) => String(idx)}>
            {(sec, idx) => {
              let blockCodeIdx = 0;
              return (
                <If
                  when={sec().kind === "tool_trace"}
                  else={
                    <If
                      when={!props.isUser}
                      else={
                        <Text
                          style={{ fontWeight: typographyPrefs().uiFontWeight }}
                          class="text-base text-foreground leading-relaxed"
                        >
                          {(sec() as { kind: "markdown"; content: string }).content}
                        </Text>
                      }
                    >
                      <TextView
                        markdown={linkifyFileLineRefs(
                          (sec() as { kind: "markdown"; content: string }).content,
                        )}
                        options={getToneMarkdownOptions(Boolean(props.streaming))}
                        classes={TONE_MARKDOWN_CLASSES}
                        styles={buildToneMarkdownStyles(typographyPrefs())}
                        selectable={true}
                        links="report"
                        codeBlockLanguageLabel={false}
                        searchMatches={props.searchMatches}
                        currentSearchMatch={props.currentSearchMatch}
                        streamingCaret={
                          props.streaming && idx() === sections().length - 1 ? (
                            <StreamingCaret />
                          ) : undefined
                        }
                        onLinkPress={handleLinkPress}
                        renderCodeBlock={(cb: TextViewCodeBlock) => {
                          const currentIdx = blockCodeIdx;
                          blockCodeIdx += 1;
                          return (
                            <CodeBlockCard
                              language={cb.language || "text"}
                              code={cb.code}
                              streaming={props.streaming}
                              testIDPrefix={
                                props.testIDPrefix
                                  ? `${props.testIDPrefix}-code-${currentIdx}`
                                  : undefined
                              }
                              onSendToTerminal={props.onSendToTerminal}
                              onSaveAsPage={props.onSaveAsPage}
                            />
                          );
                        }}
                        class="text-base text-foreground"
                      />
                    </If>
                  }
                >
                  <ToolGroupBlock
                    steps={toolTraceStepsToUnifiedSteps(
                      (sec() as { kind: "tool_trace"; steps: ToolTraceStep[] }).steps,
                    )}
                    approvalsById={props.approvalsById}
                    onDecideApproval={props.onDecideApproval}
                    testIDPrefix={
                      props.testIDPrefix ? `${props.testIDPrefix}-trace-${idx()}` : undefined
                    }
                  />
                </If>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
