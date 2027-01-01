/**
 * MeetingCanvasBody — Feishu Minutes + Granola-inspired clean document-first reading canvas.
 * Borderless editable title, understated metadata bar, focused AI structured minutes
 * (Summary / Key Decisions / Action Items) with compact 3-way dispatch chips, and an
 * uncluttered empty/live state without stacked dashboard chrome.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button, Input, type SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { MeetingMinutesTemplate } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  formatDurationSec,
  type MinutesGenerationMode,
  type StructuredMeetingMinutesPayload,
} from "./meetingsBridge";

export interface MeetingCanvasBodyProps {
  title: () => string;
  onTitleChange: (val: string) => void;
  onTitleBlur?: () => void;
  durationSec: () => number;
  segmentCount: () => number;
  recording: () => boolean;
  minutes: () => StructuredMeetingMinutesPayload | null;
  template: () => MeetingMinutesTemplate;
  onTemplateChange: (tpl: MeetingMinutesTemplate) => void;
  generating: () => boolean;
  savingPage: () => boolean;
  savingTable: () => boolean;
  savingMemory: () => boolean;
  savedPageId: () => string | null;
  savedTableCount: () => number;
  savedMemoryCount: () => number;
  onGenerateMinutes: () => void;
  onSaveAsPage: () => void;
  onWriteToTable: () => void;
  onDistillToMemory: () => void;
  onOpenPage?: (pageId: string) => void;
  onOpenTables?: () => void;
  onOpenMemory?: () => void;
  onOpenTranscript: () => void;
}

export function formatGenerationModeLabel(
  mode: MinutesGenerationMode | undefined,
  isZh: boolean,
): { label: string; tone: "accent" | "warning" | "neutral" } {
  switch (mode) {
    case "llm":
      return { label: isZh ? "AI Gateway LLM 生成" : "AI Gateway LLM", tone: "accent" };
    case "heuristic_fallback":
      return {
        label: isZh ? "服务端规则降级抽取" : "Server Heuristic Fallback",
        tone: "warning",
      };
    default:
      return { label: isZh ? "本机离线抽取" : "Local Offline", tone: "neutral" };
  }
}

export function MeetingCanvasBody(props: MeetingCanvasBodyProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  let titleComposing = false;

  const templateItems = (): SelectItem[] => [
    { value: "general", title: isZh() ? "通用纪要" : "General" },
    { value: "standup", title: isZh() ? "日常例会" : "Standup" },
    { value: "review", title: isZh() ? "方案评审" : "Review" },
    { value: "interview", title: isZh() ? "访谈纪要" : "Interview" },
    { value: "one_on_one", title: isZh() ? "1:1 沟通" : "1:1 Sync" },
  ];

  const modeBadge = () =>
    formatGenerationModeLabel(props.minutes()?.generationMode, isZh());

  return (
    <Scroll
      testID="meetings-minutes-pane"
      class="flex-1"
      contentClass="px-8 pt-7 pb-28 items-center"
    >
      <View class="w-full max-w-[740px] gap-6">
        {/* Document-style Borderless Title + Restrained Metadata Strip */}
        <View class="gap-2.5">
          <Input
            testID="meetings-title-input"
            value={props.title()}
            placeholder={isZh() ? "无标题会议…" : "Untitled meeting…"}
            autoCorrect={false}
            spellCheck={false}
            accessibilityLabel={isZh() ? "会议标题" : "Meeting title"}
            class="h-11 py-1 text-[24px] font-semibold text-foreground placeholder:text-ink-tertiary bg-transparent"
            onCompositionChange={({ composing }) => {
              titleComposing = composing;
            }}
            onChange={({ value }) => props.onTitleChange(value)}
            onBlur={() => {
              if (!titleComposing) props.onTitleBlur?.();
            }}
            onSubmit={() => {
              if (!titleComposing) props.onTitleBlur?.();
            }}
          />

          <View class="flex-row items-center justify-between gap-3 flex-wrap">
            <View class="flex-row items-center gap-3 flex-wrap">
              <If when={props.durationSec() > 0}>
                <View class="flex-row items-center gap-1">
                  <ToneIcon name="clock" size={12} class="tint-ink-tertiary" />
                  <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                    {formatDurationSec(props.durationSec())}
                  </Text>
                </View>
              </If>
              <If when={props.segmentCount() > 0}>
                <Button
                  style={MOTION.hover}
                  onPress={() => props.onOpenTranscript()}
                  class="flex-row items-center gap-1 rounded-sm px-1.5 py-0.5 hover:bg-tint-field"
                >
                  <ToneIcon name="align-left" size={12} class="tint-ink-tertiary" />
                  <Text class="text-xs text-ink-secondary tabular-nums">
                    {isZh() ? `${props.segmentCount()} 段转写` : `${props.segmentCount()} segments`}
                  </Text>
                </Button>
              </If>
              <If when={props.minutes() !== null}>
                <View testID="meetings-generation-mode-badge">
                  <ToneBadge label={modeBadge().label} tone={modeBadge().tone} />
                </View>
              </If>
            </View>

            <View class="w-[116px]">
              <StyledSelect
                testID="meetings-template-select"
                items={templateItems()}
                value={props.template()}
                accessibilityLabel={isZh() ? "纪要模板" : "Minutes template"}
                onChange={(val) => {
                  if (val) props.onTemplateChange(val as MeetingMinutesTemplate);
                }}
              />
            </View>
          </View>
        </View>

        <View class="h-[1px] bg-border/70" />

        {/* Body Content: Structured Minutes Document OR Restrained Stage Prompt */}
        <If
          when={props.minutes() !== null}
          else={
            <View class="py-12 items-center gap-4">
              <View
                style={G2}
                class="h-11 w-11 rounded-[14px] bg-tint-field items-center justify-center"
              >
                <ToneIcon
                  name={props.recording() ? "activity" : props.segmentCount() > 0 ? "sparkles" : "mic"}
                  size={20}
                  class={props.recording() ? "tint-destructive" : "tint-ink-secondary"}
                />
              </View>

              <View class="items-center gap-1.5 max-w-[420px]">
                <Text class="text-base font-medium text-foreground text-center">
                  {props.recording()
                    ? isZh()
                      ? "正在专注记录会议…"
                      : "Capturing meeting…"
                    : props.segmentCount() > 0
                      ? isZh()
                        ? `已收集 ${props.segmentCount()} 条听写记录`
                        : `${props.segmentCount()} transcript segments ready`
                      : isZh()
                        ? "准备好记录下一场会议了吗？"
                        : "Ready for your next meeting"}
                </Text>
                <Text class="text-xs text-ink-tertiary text-center leading-relaxed">
                  {props.recording()
                    ? isZh()
                      ? "右侧逐字稿栏可实时查看听写与随手补充要点，结束录音后一键生成结构化纪要。"
                      : "Watch live dictation or jot key points in the transcript drawer, then generate structured minutes when done."
                    : props.segmentCount() > 0
                      ? isZh()
                        ? "选择右上角模板，一键提炼会议摘要、关键决策与待办事项。"
                        : "Generate structured summary, key decisions, and action items with one click."
                      : isZh()
                        ? "点击下方悬浮胶囊即可一键开录；录音设备与合规选项已收纳在齿轮设置中。"
                        : "Press Start Recording below. Audio devices and compliance options live neatly in the gear menu."}
                </Text>
              </View>

              <If when={props.segmentCount() > 0 && !props.recording()}>
                <ToneButton
                  testID="meetings-empty-generate-btn"
                  variant="primary"
                  size="sm"
                  disabled={props.generating()}
                  label={
                    props.generating()
                      ? isZh()
                        ? "正在提炼纪要…"
                        : "Generating…"
                      : isZh()
                        ? "一键生成结构化纪要"
                        : "Generate Structured Minutes"
                  }
                  onPress={() => props.onGenerateMinutes()}
                >
                  <ToneIcon name="sparkles" size={13} class="tint-background" />
                </ToneButton>
              </If>
            </View>
          }
        >
          <View testID="meetings-minutes-content" class="gap-7">
            {/* Section 1: Summary */}
            <View class="gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold uppercase tracking-wide text-ink-tertiary">
                  {isZh() ? "会议摘要" : "Summary"}
                </Text>
                <If
                  when={Boolean(props.savedPageId())}
                  else={
                    <ToneButton
                      testID="meetings-save-page-btn"
                      variant="ghost"
                      size="sm"
                      disabled={props.savingPage()}
                      label={isZh() ? "存为文档" : "Save as Page"}
                      onPress={() => props.onSaveAsPage()}
                    >
                      <ToneIcon name="file-text" size={12} class="tint-ink-secondary" />
                    </ToneButton>
                  }
                >
                  <ToneButton
                    testID="meetings-open-page-btn"
                    variant="ghost"
                    size="sm"
                    label={isZh() ? "已存文档 · 打开" : "Saved · Open Page"}
                    onPress={() => {
                      const pid = props.savedPageId();
                      if (pid) props.onOpenPage?.(pid);
                    }}
                  >
                    <ToneIcon name="check" size={12} class="tint-added" />
                  </ToneButton>
                </If>
              </View>

              <View
                style={G2}
                class="rounded-[12px] bg-tint-field/60 border border-border/60 px-4 py-3.5"
              >
                <Text
                  testID="meetings-minutes-summary"
                  class="text-sm text-foreground leading-relaxed"
                >
                  {props.minutes()!.summary}
                </Text>
              </View>
            </View>

            {/* Section 2: Action Items */}
            <View class="gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-semibold uppercase tracking-wide text-ink-tertiary">
                    {isZh() ? "待办清单" : "Action Items"}
                  </Text>
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {String(props.minutes()!.actionItems.length)}
                  </Text>
                </View>

                <If
                  when={props.savedTableCount() > 0}
                  else={
                    <ToneButton
                      testID="meetings-write-table-btn"
                      variant="ghost"
                      size="sm"
                      disabled={props.savingTable() || props.minutes()!.actionItems.length === 0}
                      label={isZh() ? "写入多维表" : "Write to Table"}
                      onPress={() => props.onWriteToTable()}
                    >
                      <ToneIcon name="table-2" size={12} class="tint-ink-secondary" />
                    </ToneButton>
                  }
                >
                  <ToneButton
                    testID="meetings-open-tables-btn"
                    variant="ghost"
                    size="sm"
                    label={
                      isZh()
                        ? `已写入 ${props.savedTableCount()} 条 · 查看`
                        : `${props.savedTableCount()} synced · Open`
                    }
                    onPress={() => props.onOpenTables?.()}
                  >
                    <ToneIcon name="check" size={12} class="tint-added" />
                  </ToneButton>
                </If>
              </View>

              <If
                when={props.minutes()!.actionItems.length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary py-1">
                    {isZh() ? "本次会议未提取到明确待办事项。" : "No action items detected."}
                  </Text>
                }
              >
                <View testID="meetings-action-items-list" class="gap-1">
                  <Each
                    of={props.minutes()!.actionItems}
                    key={(it, idx) => `${it.sourceSegmentId ?? idx}`}
                  >
                    {(item) => (
                      <View class="flex-row items-center justify-between gap-3 py-2 border-b border-border/50">
                        <View class="flex-row items-start gap-2.5 flex-1 min-w-0">
                          <ToneIcon
                            name="check-square"
                            size={14}
                            class="tint-ink-tertiary mt-0.5 shrink-0"
                          />
                          <Text class="flex-1 text-sm text-foreground leading-snug">
                            {item().title}
                          </Text>
                        </View>
                        <ToneBadge
                          label={item().owner || (isZh() ? "待认领" : "Unassigned")}
                          tone="neutral"
                        />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>

            {/* Section 3: Key Decisions */}
            <View class="gap-2.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-semibold uppercase tracking-wide text-ink-tertiary">
                    {isZh() ? "关键决策" : "Key Decisions"}
                  </Text>
                  <Text class="text-xs text-ink-tertiary tabular-nums">
                    {String(props.minutes()!.decisions.length)}
                  </Text>
                </View>

                <If
                  when={props.savedMemoryCount() > 0}
                  else={
                    <ToneButton
                      testID="meetings-distill-memory-btn"
                      variant="ghost"
                      size="sm"
                      disabled={props.savingMemory() || props.minutes()!.decisions.length === 0}
                      label={isZh() ? "沉淀入记忆库" : "Save to Memory"}
                      onPress={() => props.onDistillToMemory()}
                    >
                      <ToneIcon name="brain" size={12} class="tint-ink-secondary" />
                    </ToneButton>
                  }
                >
                  <ToneButton
                    testID="meetings-open-memory-btn"
                    variant="ghost"
                    size="sm"
                    label={
                      isZh()
                        ? `已沉淀 ${props.savedMemoryCount()} 条 · 查看`
                        : `${props.savedMemoryCount()} saved · Open`
                    }
                    onPress={() => props.onOpenMemory?.()}
                  >
                    <ToneIcon name="check" size={12} class="tint-added" />
                  </ToneButton>
                </If>
              </View>

              <If
                when={props.minutes()!.decisions.length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary py-1">
                    {isZh() ? "未检测到明确决策条款。" : "No explicit decisions detected."}
                  </Text>
                }
              >
                <View testID="meetings-decisions-list" class="gap-2">
                  <Each of={props.minutes()!.decisions} key={(d) => d}>
                    {(decision) => (
                      <View class="flex-row items-start gap-2.5 py-1.5">
                        <View class="h-1.5 w-1.5 rounded-full bg-cobalt mt-2 shrink-0" />
                        <Text class="flex-1 text-sm text-foreground leading-relaxed">
                          {decision()}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
