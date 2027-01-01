import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { MeetingStatus, MeetingSummary } from "../../lib/types";
import { G2, ToneBadge } from "../../ui";
import { formatDurationSec } from "./meetingsBridge";

function formatMeetingStatusLabel(status: MeetingStatus | string, isZh: boolean): string {
  switch (status) {
    case "in_progress":
      return isZh ? "进行中" : "In Progress";
    case "completed":
      return isZh ? "已完成" : "Completed";
    case "cancelled":
      return isZh ? "已取消" : "Cancelled";
    case "scheduled":
    default:
      return isZh ? "已排期" : "Scheduled";
  }
}

function meetingStatusTone(
  status: MeetingStatus | string,
): "neutral" | "accent" | "warning" | "danger" | "success" {
  switch (status) {
    case "in_progress":
      return "danger";
    case "completed":
      return "success";
    case "cancelled":
      return "warning";
    default:
      return "neutral";
  }
}

export interface MeetingsHistoryStripProps {
  serverMeetings: () => MeetingSummary[];
  serverOnline: () => boolean;
  activeMeetingId: () => string | null;
  onSelectMeeting: (meetingId: string) => void;
}

export function MeetingsHistoryStrip(props: MeetingsHistoryStripProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  return (
    <View
      testID="meetings-server-list"
      style={G2}
      class="rounded-[16px] bg-surface border border-border p-3.5 gap-2.5"
    >
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-sm font-semibold text-foreground">
          {isZh() ? "空间会议列表" : "Space Meetings"}
        </Text>
        <ToneBadge label={String(props.serverMeetings().length)} tone="neutral" />
      </View>
      <If
        when={props.serverMeetings().length > 0}
        else={
          <Text class="text-xs text-ink-tertiary">
            {props.serverOnline()
              ? isZh()
                ? "当前空间暂无历史会议，点击「一键开录」即可自动创建并同步。"
                : "No meetings in this space yet. Start recording to create and sync automatically."
              : isZh()
                ? "当前处于离线模式，录音与听写将暂存本机，联网后可随时同步。"
                : "Currently offline; recordings and transcripts stay local until connected."}
          </Text>
        }
      >
        <View class="flex-row items-center gap-2 flex-wrap">
          <Each of={props.serverMeetings()} key={(m) => m.id}>
            {(meeting) => {
              const isSelected = () => props.activeMeetingId() === meeting().id;
              return (
                <Button
                  testID={`meetings-history-item-${meeting().id}`}
                  onPress={() => props.onSelectMeeting(meeting().id)}
                  class={`rounded-[10px] border px-3 py-2 flex-row items-center gap-2 ${
                    isSelected()
                      ? "bg-cobalt/10 border-cobalt/40"
                      : "bg-background border-border hover:bg-tint-field"
                  }`}
                >
                  <Text class="text-xs font-medium text-foreground max-w-[180px] truncate">
                    {meeting().title}
                  </Text>
                  <ToneBadge
                    label={formatMeetingStatusLabel(meeting().status, isZh())}
                    tone={meetingStatusTone(meeting().status)}
                  />
                  <If when={(meeting().audio_duration_ms ?? 0) > 0}>
                    <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                      {formatDurationSec(Math.floor((meeting().audio_duration_ms ?? 0) / 1000))}
                    </Text>
                  </If>
                </Button>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}
