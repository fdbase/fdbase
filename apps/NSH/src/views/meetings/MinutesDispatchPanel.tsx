/**
 * MinutesDispatchPanel — Structured meeting minutes preview (LLM / Heuristic / Offline),
 * template selector, and idempotent 3-way dispatch:
 * 1) Save structured minutes as a Space Page
 * 2) Batch-write extracted action items into the exact `meeting_action_items` Space Table
 * 3) Distill key decisions into MemoryHub with canonical `fdb://{spaceId}/meetings/{meetingId}` provenance
 */
import { type JSX, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { MeetingMinutesTemplate } from "../../lib/types";
import { G2, ToneBadge, ToneButton, ToneEmpty } from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import type {
  MinutesGenerationMode,
  StructuredMeetingMinutesPayload,
} from "./meetingsBridge";

export interface MinutesDispatchPanelProps {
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
  hasSegments: () => boolean;
  onGenerateMinutes: () => void;
  onSaveAsPage: () => void;
  onWriteToTable: () => void;
  onDistillToMemory: () => void;
  onOpenPage?: (pageId: string) => void;
  onOpenTables?: () => void;
  onOpenMemory?: () => void;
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

export function MinutesDispatchPanel(props: MinutesDispatchPanelProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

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
    <View testID="meetings-minutes-pane" class="gap-4 flex-1 min-w-0">
      <View style={G2} class="rounded-[16px] bg-surface border border-border p-4 gap-4">
        <View class="flex-row items-center justify-between gap-2 flex-wrap">
          <View class="gap-0.5 flex-1 min-w-[180px]">
            <Text class="text-base font-semibold text-foreground">
              {isZh() ? "结构化纪要与闭环分发" : "Structured Minutes & Dispatch"}
            </Text>
            <Text class="text-xs text-ink-tertiary">
              {isZh()
                ? "优先走服务端 AI Gateway 生成，离线时自动降级本机抽取"
                : "Prefers server AI Gateway LLM with automatic local offline fallback"}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <View class="w-[126px]">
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
            <ToneButton
              testID="meetings-generate-minutes-btn"
              variant="secondary"
              size="sm"
              disabled={props.generating() || !props.hasSegments()}
              label={
                props.generating()
                  ? isZh()
                    ? "生成中..."
                    : "Generating..."
                  : isZh()
                    ? "一键生成结构化纪要"
                    : "Generate Minutes"
              }
              onPress={() => props.onGenerateMinutes()}
            />
          </View>
        </View>

        <If
          when={props.minutes() !== null}
          else={
            <ToneEmpty
              title={isZh() ? "尚未生成结构化纪要" : "Minutes not generated yet"}
              description={
                isZh()
                  ? "录音或添加听写分段后，选择模板并点击「一键生成结构化纪要」即可自动提炼摘要、关键决策与待办清单。"
                  : "Once transcript segments are ready, select a template and generate structured summary, decisions, and action items."
              }
            />
          }
        >
          <View testID="meetings-minutes-content" class="gap-4">
            {/* Generation Mode & Provenance Strip */}
            <View class="flex-row items-center justify-between gap-2 flex-wrap">
              <View testID="meetings-generation-mode-badge">
                <ToneBadge label={modeBadge().label} tone={modeBadge().tone} />
              </View>
              <If when={Boolean(props.minutes()?.meetingId)}>
                <Text class="text-xs font-mono text-ink-tertiary truncate">
                  {`ID: ${props.minutes()!.meetingId}`}
                </Text>
              </If>
            </View>

            {/* Summary */}
            <View class="rounded-[12px] bg-background border border-border p-3 gap-1.5">
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs font-semibold text-ink-secondary">
                  {isZh() ? "会议摘要" : "Summary"}
                </Text>
                <ToneButton
                  testID="meetings-save-page-btn"
                  variant="secondary"
                  size="sm"
                  disabled={props.savingPage() || Boolean(props.savedPageId())}
                  label={
                    props.savedPageId()
                      ? isZh()
                        ? "已存为 Space Page"
                        : "Saved to Page"
                      : isZh()
                        ? "保存为 Space Page"
                        : "Save as Space Page"
                  }
                  onPress={() => props.onSaveAsPage()}
                />
              </View>
              <Text testID="meetings-minutes-summary" class="text-sm text-foreground leading-relaxed">
                {props.minutes()!.summary}
              </Text>
              <If when={Boolean(props.savedPageId())}>
                <View class="flex-row items-center justify-between pt-1">
                  <ToneBadge label={isZh() ? "已写入文档树" : "Saved to Space Page"} tone="success" />
                  <ToneButton
                    testID="meetings-open-page-btn"
                    variant="ghost"
                    size="sm"
                    label={isZh() ? "打开文档" : "Open Page"}
                    onPress={() => {
                      const pid = props.savedPageId();
                      if (pid) props.onOpenPage?.(pid);
                    }}
                  />
                </View>
              </If>
            </View>

            {/* Action Items -> Space Table */}
            <View class="rounded-[12px] bg-background border border-border p-3 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-semibold text-ink-secondary">
                    {isZh() ? "自动抽取待办清单" : "Extracted Action Items"}
                  </Text>
                  <ToneBadge
                    label={String(props.minutes()!.actionItems.length)}
                    tone="accent"
                  />
                </View>
                <ToneButton
                  testID="meetings-write-table-btn"
                  variant="secondary"
                  size="sm"
                  disabled={
                    props.savingTable() ||
                    props.savedTableCount() > 0 ||
                    props.minutes()!.actionItems.length === 0
                  }
                  label={
                    props.savedTableCount() > 0
                      ? isZh()
                        ? `已写入 ${props.savedTableCount()} 条`
                        : `Written (${props.savedTableCount()})`
                      : isZh()
                        ? "一键写入 Space Table"
                        : "Write to Space Table"
                  }
                  onPress={() => props.onWriteToTable()}
                />
              </View>

              <If
                when={props.minutes()!.actionItems.length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary">
                    {isZh() ? "未检测到待办事项。" : "No action items detected."}
                  </Text>
                }
              >
                <View testID="meetings-action-items-list" class="gap-1.5">
                  <Each of={props.minutes()!.actionItems} key={(it, idx) => `${it.sourceSegmentId ?? idx}`}>
                    {(item) => (
                      <View class="flex-row items-center justify-between gap-2 py-1 border-b border-border/60">
                        <Text class="flex-1 text-xs text-foreground">{item().title}</Text>
                        <ToneBadge label={item().owner || (isZh() ? "待认领" : "Unassigned")} tone="neutral" />
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              <If when={props.savedTableCount() > 0}>
                <View class="flex-row items-center justify-between pt-1">
                  <ToneBadge
                    label={isZh() ? `已同步 ${props.savedTableCount()} 条至多维表` : `${props.savedTableCount()} rows synced`}
                    tone="success"
                  />
                  <ToneButton
                    testID="meetings-open-tables-btn"
                    variant="ghost"
                    size="sm"
                    label={isZh() ? "查看多维表" : "Open Tables"}
                    onPress={() => props.onOpenTables?.()}
                  />
                </View>
              </If>
            </View>

            {/* Key Decisions -> MemoryHub */}
            <View class="rounded-[12px] bg-background border border-border p-3 gap-2">
              <View class="flex-row items-center justify-between gap-2">
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs font-semibold text-ink-secondary">
                    {isZh() ? "关键决策沉淀" : "Key Decisions"}
                  </Text>
                  <ToneBadge label={String(props.minutes()!.decisions.length)} tone="accent" />
                </View>
                <ToneButton
                  testID="meetings-distill-memory-btn"
                  variant="secondary"
                  size="sm"
                  disabled={
                    props.savingMemory() ||
                    props.savedMemoryCount() > 0 ||
                    props.minutes()!.decisions.length === 0
                  }
                  label={
                    props.savedMemoryCount() > 0
                      ? isZh()
                        ? `已沉淀 ${props.savedMemoryCount()} 条`
                        : `Distilled (${props.savedMemoryCount()})`
                      : isZh()
                        ? "一键沉淀入 MemoryHub"
                        : "Distill to MemoryHub"
                  }
                  onPress={() => props.onDistillToMemory()}
                />
              </View>

              <If
                when={props.minutes()!.decisions.length > 0}
                else={
                  <Text class="text-xs text-ink-tertiary">
                    {isZh() ? "未检测到明确决策条款。" : "No explicit decisions detected."}
                  </Text>
                }
              >
                <View testID="meetings-decisions-list" class="gap-1.5">
                  <Each of={props.minutes()!.decisions} key={(d) => d}>
                    {(decision) => (
                      <View class="flex-row items-start gap-2 py-1 border-b border-border/60">
                        <ToneBadge label={isZh() ? "决策" : "Decision"} tone="accent" />
                        <Text class="flex-1 text-xs text-foreground">{decision()}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>

              <If when={props.savedMemoryCount() > 0}>
                <View class="flex-row items-center justify-between pt-1">
                  <ToneBadge
                    label={isZh() ? `已写入 ${props.savedMemoryCount()} 条记忆` : `${props.savedMemoryCount()} saved to MemoryHub`}
                    tone="success"
                  />
                  <ToneButton
                    testID="meetings-open-memory-btn"
                    variant="ghost"
                    size="sm"
                    label={isZh() ? "查看记忆库" : "Open Memory"}
                    onPress={() => props.onOpenMemory?.()}
                  />
                </View>
              </If>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
