/**
 * MeetingHeaderBar — Restrained single-row 46px toolbar above the meeting document canvas.
 * Houses only high-value actions: sidebar toggle, minutes generation, 3-way dispatch menu,
 * collapsible transcript drawer toggle, and overflow menu (export / side pane / delete).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  MOTION,
  ToneButton,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneTooltip,
} from "../../ui";
import type { StructuredMeetingMinutesPayload } from "./meetingsBridge";

export interface MeetingHeaderBarProps {
  sidebarOpen: () => boolean;
  onToggleSidebar: () => void;
  transcriptOpen: () => boolean;
  onToggleTranscript: () => void;
  segmentCount: () => number;
  recording: () => boolean;
  paused: () => boolean;
  activeMeetingId: () => string | null;
  minutes: () => StructuredMeetingMinutesPayload | null;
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
  onExportTranscript: () => void;
  onOpenSidePane: () => void;
  onDeleteMeeting?: () => void;
}

export function MeetingHeaderBar(props: MeetingHeaderBarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const hasMinutes = () => props.minutes() !== null;
  const dispatchDoneCount = () =>
    (props.savedPageId() ? 1 : 0) +
    (props.savedTableCount() > 0 ? 1 : 0) +
    (props.savedMemoryCount() > 0 ? 1 : 0);

  return (
    <View
      testID="meetings-header-bar"
      class="h-[46px] px-4 border-b border-outline/40 flex-row items-center justify-between gap-2 shrink-0"
    >
      {/* Left: Sidebar Toggle + Subtle Live Status */}
      <View class="flex-row items-center gap-2 min-w-0">
        <Button
          testID="meetings-sidebar-toggle"
          accessibilityLabel={props.sidebarOpen() ? (isZh() ? "收起会议列表" : "Hide list") : (isZh() ? "展开会议列表" : "Show list")}
          tooltip={<ToneTooltip label={props.sidebarOpen() ? (isZh() ? "收起列表" : "Hide list") : (isZh() ? "展开列表" : "Show list")} />}
          style={MOTION.press}
          class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
          onPress={() => props.onToggleSidebar()}
        >
          <ToneIcon name="panel-left" size={15} class="tint-ink-secondary" />
        </Button>

        <If when={props.recording()}>
          <View class="flex-row items-center gap-1.5 rounded-full bg-destructive/12 px-2.5 py-0.5">
            <View class={`h-1.5 w-1.5 rounded-full ${props.paused() ? "bg-warning" : "bg-destructive"}`} />
            <Text class="text-xs font-medium text-foreground">
              {props.paused() ? (isZh() ? "已暂停" : "Paused") : (isZh() ? "录音中" : "Recording")}
            </Text>
          </View>
        </If>
      </View>

      {/* Right: Generate · Dispatch · Transcript Drawer · More */}
      <View class="flex-row items-center gap-1.5 shrink-0">
        <ToneButton
          testID="meetings-generate-minutes-btn"
          variant={hasMinutes() ? "ghost" : "secondary"}
          size="sm"
          disabled={props.generating() || props.segmentCount() === 0}
          label={
            props.generating()
              ? (isZh() ? "生成中…" : "Generating…")
              : hasMinutes()
                ? (isZh() ? "重新生成" : "Regenerate")
                : (isZh() ? "生成纪要" : "Generate Minutes")
          }
          onPress={() => props.onGenerateMinutes()}
        >
          <ToneIcon name="sparkles" size={13} class="tint-ink-secondary" />
        </ToneButton>

        {/* Dispatch Popover (only when minutes exist) */}
        <If when={hasMinutes()}>
          <TonePopover
            placement="bottom"
            align="end"
            popupClass="w-[240px] p-1.5"
            trigger={
              <Button
                testID="meetings-dispatch-menu-btn"
                style={MOTION.hover}
                class="min-h-8 py-1 rounded-md border border-border bg-background hover:bg-tint-field px-2.5 flex-row items-center gap-1.5"
              >
                <ToneIcon name="external-link" size={13} class="tint-ink-secondary" />
                <Text class="text-base font-medium text-foreground">
                  {dispatchDoneCount() > 0
                    ? (isZh() ? `已分发 (${dispatchDoneCount()}/3)` : `Dispatched (${dispatchDoneCount()}/3)`)
                    : (isZh() ? "分发" : "Dispatch")}
                </Text>
                <ToneIcon name="chevron-down" size={12} class="tint-ink-tertiary" />
              </Button>
            }
          >
            <TonePopoverContent>
              <Button
                testID="meetings-menu-save-page"
                disabled={props.savingPage()}
                class="rounded-sm px-2.5 py-2 hover:bg-tint-field flex-row items-center justify-between gap-2"
                onPress={() => {
                  const pid = props.savedPageId();
                  if (pid) props.onOpenPage?.(pid);
                  else props.onSaveAsPage();
                }}
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <ToneIcon name="file-text" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">
                    {props.savedPageId() ? (isZh() ? "打开已存文档" : "Open Space Page") : (isZh() ? "存为 Space Page" : "Save as Space Page")}
                  </Text>
                </View>
                <If when={Boolean(props.savedPageId())}>
                  <ToneIcon name="check" size={13} class="tint-added shrink-0" />
                </If>
              </Button>

              <Button
                testID="meetings-menu-write-table"
                disabled={props.savingTable() || (props.savedTableCount() === 0 && (props.minutes()?.actionItems.length ?? 0) === 0)}
                class="rounded-sm px-2.5 py-2 hover:bg-tint-field flex-row items-center justify-between gap-2"
                onPress={() => (props.savedTableCount() > 0 ? props.onOpenTables?.() : props.onWriteToTable())}
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <ToneIcon name="table-2" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">
                    {props.savedTableCount() > 0
                      ? (isZh() ? `查看多维表 (${props.savedTableCount()})` : `Open Table (${props.savedTableCount()})`)
                      : (isZh() ? "待办写入多维表" : "Write to Space Table")}
                  </Text>
                </View>
                <If when={props.savedTableCount() > 0}>
                  <ToneIcon name="check" size={13} class="tint-added shrink-0" />
                </If>
              </Button>

              <Button
                testID="meetings-menu-distill-memory"
                disabled={props.savingMemory() || (props.savedMemoryCount() === 0 && (props.minutes()?.decisions.length ?? 0) === 0)}
                class="rounded-sm px-2.5 py-2 hover:bg-tint-field flex-row items-center justify-between gap-2"
                onPress={() => (props.savedMemoryCount() > 0 ? props.onOpenMemory?.() : props.onDistillToMemory())}
              >
                <View class="flex-row items-center gap-2 min-w-0">
                  <ToneIcon name="brain" size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base text-foreground truncate">
                    {props.savedMemoryCount() > 0
                      ? (isZh() ? `查看记忆库 (${props.savedMemoryCount()})` : `Open Memory (${props.savedMemoryCount()})`)
                      : (isZh() ? "决策沉淀入记忆库" : "Distill to MemoryHub")}
                  </Text>
                </View>
                <If when={props.savedMemoryCount() > 0}>
                  <ToneIcon name="check" size={13} class="tint-added shrink-0" />
                </If>
              </Button>
            </TonePopoverContent>
          </TonePopover>
        </If>

        {/* Transcript Drawer Toggle */}
        <Button
          testID="meetings-transcript-toggle"
          accessibilityLabel={isZh() ? "切换逐字稿栏" : "Toggle transcript drawer"}
          tooltip={<ToneTooltip label={props.transcriptOpen() ? (isZh() ? "收起逐字稿" : "Hide transcript") : (isZh() ? "查看逐字稿" : "Show transcript")} />}
          style={MOTION.press}
          class={`min-h-8 py-1 rounded-md px-2.5 flex-row items-center gap-1.5 active:scale-[0.97] ${props.transcriptOpen() ? "bg-tint-strong text-foreground" : "hover:bg-tint-field text-ink-secondary"}`}
          onPress={() => props.onToggleTranscript()}
        >
          <ToneIcon name="panel-right" size={14} class="tint-ink-secondary" />
          <Text class="text-base font-medium text-foreground tabular-nums">
            {props.segmentCount() > 0
              ? (isZh() ? `逐字稿 (${props.segmentCount()})` : `Transcript (${props.segmentCount()})`)
              : (isZh() ? "逐字稿" : "Transcript")}
          </Text>
        </Button>

        {/* Overflow Menu */}
        <TonePopover
          placement="bottom"
          align="end"
          popupClass="w-[196px] p-1.5"
          trigger={
            <Button
              testID="meetings-more-menu-btn"
              accessibilityLabel={isZh() ? "更多操作" : "More actions"}
              style={MOTION.press}
              class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            >
              <ToneIcon name="more-horizontal" size={15} class="tint-ink-secondary" />
            </Button>
          }
        >
          <TonePopoverContent>
            <Button
              testID="meetings-more-export"
              class="rounded-sm px-2.5 py-2 hover:bg-tint-field flex-row items-center gap-2"
              onPress={() => props.onExportTranscript()}
            >
              <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
              <Text class="text-base text-foreground">{isZh() ? "导出听写稿 (Markdown)" : "Export Transcript"}</Text>
            </Button>

            <If when={Boolean(props.activeMeetingId())}>
              <Button
                testID="meetings-open-sidepane-btn"
                class="rounded-sm px-2.5 py-2 hover:bg-tint-field flex-row items-center gap-2"
                onPress={() => props.onOpenSidePane()}
              >
                <ToneIcon name="panel-right-open" size={13} class="tint-ink-secondary" />
                <Text class="text-base text-foreground">{t("sidepane.openInSidePane")}</Text>
              </Button>
            </If>

            <If when={Boolean(props.activeMeetingId()) && !props.recording() && Boolean(props.onDeleteMeeting)}>
              <View class="h-[1px] bg-border my-1" />
              <Button
                testID="meetings-delete-btn"
                class="rounded-sm px-2.5 py-2 hover:bg-destructive/10 flex-row items-center gap-2"
                onPress={() => props.onDeleteMeeting?.()}
              >
                <ToneIcon name="trash-2" size={13} class="tint-destructive" />
                <Text class="text-base text-destructive">{isZh() ? "删除此会议" : "Delete Meeting"}</Text>
              </Button>
            </If>
          </TonePopoverContent>
        </TonePopover>
      </View>
    </View>
  );
}
