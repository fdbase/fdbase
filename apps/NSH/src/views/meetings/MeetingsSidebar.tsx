/**
 * MeetingsSidebar — Left 264px meeting roster sidebar (aligned with PagesSidebar / Tone UI).
 * Groups meetings cleanly by recency (Today / This Week / Earlier), supports on-demand IME-safe
 * search, and keeps offline / Local Spool status completely hidden unless actually needed.
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import type { AudioSpoolItem, MeetingStatus, MeetingSummary } from "../../lib/types";
import {
  G2,
  MOTION,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  TonePopover,
  TonePopoverContent,
  ToneTooltip,
} from "../../ui";
import { formatDurationSec } from "./meetingsBridge";

export interface MeetingsSidebarProps {
  serverMeetings: () => MeetingSummary[];
  serverOnline: () => boolean;
  loadingMeetings: () => boolean;
  activeMeetingId: () => string | null;
  recording: () => boolean;
  spoolItems: () => AudioSpoolItem[];
  onSelectMeeting: (meetingId: string) => void;
  onNewMeeting: () => void;
  onRefresh: () => void;
  onRetrySpool: (id: string) => void;
  onDeleteSpool: (id: string) => void;
}

export function formatSpoolStatusLabel(status: string, isZh: boolean): string {
  switch (status.trim().toLowerCase()) {
    case "pending":
      return isZh ? "待上传" : "Pending";
    case "uploading":
      return isZh ? "上传中" : "Uploading";
    case "failed":
      return isZh ? "上传失败" : "Failed";
    case "uploaded":
    case "done":
      return isZh ? "已上传" : "Uploaded";
    default:
      return status;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatShortDate(iso: string | null | undefined, isZh: boolean): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const mon = d.getMonth() + 1;
  const day = d.getDate();
  return isZh ? `${mon}月${day}日` : `${mon}/${day}`;
}

function resolveStatusDotClass(status: MeetingStatus | string): string {
  switch (status) {
    case "in_progress":
      return "bg-destructive";
    case "completed":
      return "bg-added";
    case "cancelled":
      return "bg-warning";
    default:
      return "bg-ink-tertiary/60";
  }
}

type RecencyGroupKey = "today" | "week" | "earlier";

interface GroupedMeetings {
  key: RecencyGroupKey;
  label: string;
  items: MeetingSummary[];
}

function groupMeetingsByRecency(list: MeetingSummary[], isZh: boolean): GroupedMeetings[] {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sevenDaysAgo = startOfToday - 6 * 86_400_000;

  const buckets: Record<RecencyGroupKey, MeetingSummary[]> = {
    today: [],
    week: [],
    earlier: [],
  };

  for (const m of list) {
    const raw = m.started_at || m.updated_at || m.created_at;
    const ts = raw ? Date.parse(raw) : NaN;
    if (!Number.isFinite(ts) || ts >= startOfToday) {
      buckets.today.push(m);
    } else if (ts >= sevenDaysAgo) {
      buckets.week.push(m);
    } else {
      buckets.earlier.push(m);
    }
  }

  const labels: Record<RecencyGroupKey, string> = {
    today: isZh ? "今天" : "Today",
    week: isZh ? "近 7 天" : "Past 7 days",
    earlier: isZh ? "更早" : "Earlier",
  };

  const out: GroupedMeetings[] = [];
  for (const key of ["today", "week", "earlier"] as const) {
    if (buckets[key].length > 0) {
      out.push({ key, label: labels[key], items: buckets[key] });
    }
  }
  return out;
}

export function MeetingsSidebar(props: MeetingsSidebarProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const searchOpen = signal(false);
  const searchQuery = signal("");

  const filteredMeetings = (): MeetingSummary[] => {
    const q = searchQuery().trim().toLowerCase();
    const list = props.serverMeetings();
    if (!q) return list;
    return list.filter(
      (m) =>
        (m.title || "").toLowerCase().includes(q) ||
        (m.summary_md || "").toLowerCase().includes(q),
    );
  };

  const groups = () => groupMeetingsByRecency(filteredMeetings(), isZh());
  const showFooterTray = () => !props.serverOnline() || props.spoolItems().length > 0;

  return (
    <View
      testID="meetings-sidebar"
      class="w-[264px] shrink-0 bg-sidebar border-r border-border flex-col"
    >
      {/* Top 46px Header (matches PagesSidebar rhythm) */}
      <View class="h-[46px] px-4 border-b border-outline/40 flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <Text class="text-base font-semibold text-foreground">
            {isZh() ? "会议" : "Meetings"}
          </Text>
          <If when={props.serverMeetings().length > 0}>
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {String(props.serverMeetings().length)}
            </Text>
          </If>
        </View>

        <View class="flex-row items-center gap-1">
          <Button
            testID="meetings-search-toggle"
            accessibilityLabel={isZh() ? "搜索会议" : "Search meetings"}
            tooltip={<ToneTooltip label={isZh() ? "搜索会议" : "Search meetings"} />}
            style={MOTION.press}
            class={`h-7 w-7 rounded-full items-center justify-center active:scale-[0.96] ${
              searchOpen() ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => {
              const next = !searchOpen();
              searchOpen.set(next);
              if (!next) searchQuery.set("");
            }}
          >
            <ToneIcon name="search" size={14} />
          </Button>
          <Button
            testID="meetings-refresh-btn"
            accessibilityLabel={isZh() ? "刷新列表" : "Refresh"}
            tooltip={<ToneTooltip label={isZh() ? "刷新列表" : "Refresh"} />}
            disabled={props.loadingMeetings()}
            style={MOTION.press}
            class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => props.onRefresh()}
          >
            <ToneIcon name="refresh-cw" size={13} />
          </Button>
          <Button
            testID="meetings-new-btn"
            accessibilityLabel={isZh() ? "新建会议" : "New Meeting"}
            tooltip={<ToneTooltip label={isZh() ? "新建会议" : "New Meeting"} />}
            disabled={props.recording()}
            style={MOTION.press}
            class="h-7 w-7 rounded-full items-center justify-center hover:bg-tint-field active:scale-[0.96]"
            onPress={() => props.onNewMeeting()}
          >
            <ToneIcon name="plus" size={14} />
          </Button>
        </View>
      </View>

      {/* On-demand Search Box */}
      <If when={searchOpen()}>
        <View class="px-3 pt-2.5 pb-1">
          <ToneInput
            testID="meetings-search-input"
            value={searchQuery()}
            placeholder={isZh() ? "搜索会议标题或摘要…" : "Filter meetings…"}
            autoFocus={true}
            onChange={(v) => searchQuery.set(v)}
            prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
          />
        </View>
      </If>

      {/* Grouped Meeting List */}
      <Scroll testID="meetings-server-list" class="flex-1" contentClass="px-2 py-2.5 gap-3">
        {/* Draft / New Meeting Row when working on an unsaved session */}
        <If when={props.activeMeetingId() === null}>
          <View
            testID="meetings-draft-item"
            style={G2}
            class="rounded-[10px] bg-tint-strong px-3 py-2 flex-row items-center gap-2"
          >
            <View
              class={`h-1.5 w-1.5 rounded-full shrink-0 ${
                props.recording() ? "bg-destructive" : "bg-cobalt"
              }`}
            />
            <Text class="text-xs font-medium text-foreground flex-1 truncate">
              {props.recording()
                ? isZh()
                  ? "正在录制当前会议…"
                  : "Recording current meeting…"
                : isZh()
                  ? "新会议草稿"
                  : "New meeting draft"}
            </Text>
          </View>
        </If>

        <If
          when={groups().length > 0}
          else={
            <View class="px-3 py-8 items-center gap-1.5">
              <ToneIcon name="mic" size={18} class="tint-ink-tertiary" />
              <Text class="text-xs text-ink-tertiary text-center leading-relaxed">
                {searchQuery().trim()
                  ? isZh()
                    ? "未找到匹配的会议"
                    : "No matching meetings"
                  : props.serverOnline()
                    ? isZh()
                      ? "暂无历史会议，点击底部「开始录音」即可自动创建。"
                      : "No meetings yet. Start recording below to create one."
                    : isZh()
                      ? "当前离线，录音与听写将暂存本机。"
                      : "Offline mode — recordings stay safely on device."}
              </Text>
            </View>
          }
        >
          <Each of={groups()} key={(g) => g.key}>
            {(group) => (
              <View class="gap-0.5">
                <Text class="px-2.5 pb-1 text-[11px] font-medium text-ink-tertiary">
                  {group().label}
                </Text>
                <Each of={group().items} key={(m) => m.id}>
                  {(meeting) => {
                    const isSelected = () => props.activeMeetingId() === meeting().id;
                    const durSec = () => Math.floor((meeting().audio_duration_ms ?? 0) / 1000);
                    const dateLabel = () =>
                      formatShortDate(
                        meeting().started_at || meeting().updated_at || meeting().created_at,
                        isZh(),
                      );
                    const openActions = () => meeting().open_action_count ?? 0;

                    return (
                      <Button
                        testID={`meetings-history-item-${meeting().id}`}
                        style={G2}
                        onPress={() => props.onSelectMeeting(meeting().id)}
                        class={`rounded-[10px] px-2.5 py-2 gap-1 ${
                          isSelected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                        }`}
                      >
                        <View class="flex-row items-center gap-2 min-w-0">
                          <View
                            class={`h-1.5 w-1.5 rounded-full shrink-0 ${resolveStatusDotClass(meeting().status)}`}
                          />
                          <Text
                            class={`text-[13px] flex-1 truncate ${
                              isSelected()
                                ? "font-semibold text-foreground"
                                : "font-medium text-foreground/90"
                            }`}
                          >
                            {meeting().title || (isZh() ? "未命名会议" : "Untitled Meeting")}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-2 pl-3.5">
                          <If when={Boolean(dateLabel())}>
                            <Text class="text-[11px] text-ink-tertiary tabular-nums">
                              {dateLabel()}
                            </Text>
                          </If>
                          <If when={durSec() > 0}>
                            <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                              {formatDurationSec(durSec())}
                            </Text>
                          </If>
                          <If when={openActions() > 0}>
                            <Text class="text-[11px] text-ink-tertiary tabular-nums">
                              {isZh() ? `${openActions()} 待办` : `${openActions()} todo`}
                            </Text>
                          </If>
                        </View>
                      </Button>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </If>
      </Scroll>

      {/* Conditional Footer Tray — Completely invisible when online & spool empty */}
      <If when={showFooterTray()}>
        <View
          testID="meetings-sidebar-footer"
          class="px-3 py-2 border-t border-outline/40 flex-row items-center justify-between gap-2"
        >
          <If when={!props.serverOnline()}>
            <View testID="meetings-offline-indicator" class="flex-row items-center gap-1.5 min-w-0">
              <View class="h-1.5 w-1.5 rounded-full bg-warning shrink-0" />
              <Text class="text-xs text-ink-secondary truncate">
                {isZh() ? "离线本机模式" : "Offline Local Mode"}
              </Text>
            </View>
          </If>

          <If when={props.spoolItems().length > 0}>
            <TonePopover
              placement="top"
              align="start"
              popupClass="w-[300px] p-3 gap-2.5"
              trigger={
                <Button
                  testID="meetings-spool-trigger"
                  style={MOTION.hover}
                  class="rounded-md px-2 py-1 bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
                >
                  <ToneIcon name="upload" size={12} class="tint-ink-secondary shrink-0" />
                  <Text class="text-xs font-medium text-foreground tabular-nums">
                    {isZh()
                      ? `${props.spoolItems().length} 条待同步`
                      : `${props.spoolItems().length} pending`}
                  </Text>
                </Button>
              }
            >
              <TonePopoverContent class="gap-2">
                <View class="flex-row items-center justify-between px-1">
                  <Text class="text-xs font-semibold text-foreground">
                    {isZh() ? "离线录音队列" : "Offline Audio Spool"}
                  </Text>
                  <ToneBadge label={String(props.spoolItems().length)} tone="neutral" />
                </View>
                <Each of={props.spoolItems()} key={(item) => item.id}>
                  {(item) => (
                    <View
                      testID={`meetings-spool-${item().id}`}
                      class="rounded-[8px] bg-background border border-border px-2.5 py-2 flex-row items-center justify-between gap-2"
                    >
                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text class="text-xs font-medium text-foreground truncate">
                          {item().title || item().id}
                        </Text>
                        <Text class="text-[11px] text-ink-tertiary tabular-nums">
                          {`${formatBytes(item().sizeBytes)} · ${formatSpoolStatusLabel(item().status, isZh())}`}
                        </Text>
                      </View>
                      <View class="flex-row items-center gap-1 shrink-0">
                        <ToneButton
                          testID={`meetings-spool-retry-${item().id}`}
                          variant="secondary"
                          size="sm"
                          label={isZh() ? "上传" : "Sync"}
                          onPress={() => props.onRetrySpool(item().id)}
                        />
                        <Button
                          testID={`meetings-spool-delete-${item().id}`}
                          accessibilityLabel={isZh() ? "删除" : "Delete"}
                          class="h-7 w-7 rounded-md items-center justify-center hover:bg-tint-field"
                          onPress={() => props.onDeleteSpool(item().id)}
                        >
                          <ToneIcon name="trash-2" size={13} class="tint-ink-tertiary" />
                        </Button>
                      </View>
                    </View>
                  )}
                </Each>
              </TonePopoverContent>
            </TonePopover>
          </If>
        </View>
      </If>
    </View>
  );
}
