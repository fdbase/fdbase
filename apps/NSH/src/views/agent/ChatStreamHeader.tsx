/**
 * ChatStreamHeader — 52px WeChat-style minimal chat header (group member count + `···` details),
 * stale runtime config-epoch banner, and `⌘F` ConversationFindBar container.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CommSpaceKind } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneButton, ToneIcon, type ToneIconName, TonePopover, TonePopoverContent, ToneTooltip } from "../../ui";
import { ConversationFindBar } from "./ConversationFindBar";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";
import type { StreamingExitState } from "./zcodeChatModel";

export interface ChatStreamHeaderProps {
  title: string;
  spaceKind?: CommSpaceKind;
  participantCount?: number | null;
  streamExit: StreamingExitState;
  /** @deprecated Global side pane toggle lives exclusively in `WorkbenchShell` (`docs/design/side-pane.md` §1). */
  inspectorOpen?: boolean;
  staleConfigEpoch: number | null;
  findOpen: boolean;
  findQuery: string;
  findCurrentIndex: number;
  findTotalMatches: number;
  onOpenParticipants?: () => void;
  onOpenFind?: () => void;
  onOpenRuntime: () => void;
  onOpenDiagnostics: () => void;
  onExportMarkdown: () => void;
  /** @deprecated Global side pane toggle lives exclusively in `WorkbenchShell`. */
  onToggleInspector?: () => void;
  onReconnectConfigEpoch: () => void;
  onFindQueryChange: (q: string) => void;
  onFindPrev: () => void;
  onFindNext: () => void;
  onFindClose: () => void;
}

export function ChatStreamHeader(props: ChatStreamHeaderProps): JSX.Element {
  const moreOpen = signal(false);
  const displayTitle = () =>
    props.spaceKind === "group" && typeof props.participantCount === "number" && props.participantCount > 0
      ? `${props.title} (${props.participantCount})`
      : props.title;

  const moreItems: { testID: string; icon: ToneIconName; label: () => string; show?: () => boolean; run: () => void }[] = [
    { testID: "comm-more-participants", icon: "users", label: () => t("comm.participants.title"), show: () => Boolean(props.onOpenParticipants), run: () => props.onOpenParticipants?.() },
    { testID: "comm-more-find", icon: "search", label: () => t("comm.header.find"), show: () => Boolean(props.onOpenFind), run: () => props.onOpenFind?.() },
    { testID: "agent-open-runtime-btn", icon: "cpu", label: () => t("settings.runtime.inspect"), run: () => props.onOpenRuntime() },
    { testID: "agent-open-diag-btn", icon: "layers", label: () => t("settings.diag.title"), run: () => props.onOpenDiagnostics() },
    { testID: "agent-export-markdown-btn", icon: "file-text", label: () => t("agent.header.exportMarkdown"), run: () => props.onExportMarkdown() },
  ];

  return (
    <>
      <View testID="comm-chat-header" class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
          <If when={props.spaceKind === "topic"}>
            <ToneIcon name="hash" size={15} class="tint-ink-secondary shrink-0" />
          </If>
          <Text testID="agent-chat-title" class="text-lg font-medium text-foreground truncate">
            {displayTitle()}
          </Text>
          <If when={props.streamExit.visible}>
            <View
              testID="agent-chat-running-indicator"
              class={`flex-row items-center gap-1.5 ${props.streamExit.exiting ? "opacity-40" : ""}`}
            >
              <View class="w-1.5 h-1.5 rounded-full bg-warning shrink-0" />
              <Text class="text-xs text-ink-tertiary">{t("agent.status.running")}</Text>
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.onOpenParticipants) && (props.spaceKind === "group" || props.spaceKind === "topic")}>
            <Button testID="comm-header-participants-btn" accessibilityLabel={t("comm.participants.title")} tooltip={<ToneTooltip label={t("comm.participants.title")} placement="bottom" />} style={resolveMotionStyle(AGENT_MOTION.press)} onPress={() => props.onOpenParticipants?.()} class="w-7 h-7 rounded-sm hover:bg-tint-field active:scale-[0.97] items-center justify-center">
              <ToneIcon name="users" size={14} class="tint-ink-secondary" />
            </Button>
          </If>
          <TonePopover
            open={moreOpen()} placement="bottom" align="end" offset={6} accessibilityLabel={t("comm.header.more")}
            onOpenChange={({ open }) => moreOpen.set(open)}
            trigger={
              <Button testID="comm-chat-more-btn" accessibilityLabel={t("comm.header.more")} tooltip={<ToneTooltip label={t("comm.header.more")} placement="bottom" />} style={resolveMotionStyle(AGENT_MOTION.press)} class="w-7 h-7 rounded-sm hover:bg-tint-field active:scale-[0.97] items-center justify-center">
                <ToneIcon name="more-horizontal" size={15} class="tint-ink-secondary" />
              </Button>
            }
          >
            <TonePopoverContent testID="comm-chat-more-menu" class="w-[188px] gap-0.5">
              {moreItems.map((it) => (
                <If when={!it.show || it.show()}>
                  <Button testID={it.testID} style={resolveMotionStyle(AGENT_MOTION.hover)} onPress={() => { moreOpen.set(false); it.run(); }} class="px-2.5 py-2 rounded-sm bg-transparent hover:bg-tint-field flex-row items-center gap-2">
                    <ToneIcon name={it.icon} size={13} class="tint-ink-secondary shrink-0" />
                    <Text class="text-sm text-foreground">{it.label()}</Text>
                  </Button>
                </If>
              ))}
            </TonePopoverContent>
          </TonePopover>
        </View>
      </View>

      <If when={props.staleConfigEpoch !== null}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View
            testID="agent-config-epoch-banner"
            style={G2}
            class="w-full max-w-[780px] rounded-md bg-warning/12 px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap"
          >
            <Text class="text-base text-foreground">
              {t("settings.runtime.configChangedBanner", {
                epoch: props.staleConfigEpoch ?? 1,
              })}
            </Text>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.runtime.reconnectAction")}
              testID="agent-config-reconnect-btn"
              onPress={props.onReconnectConfigEpoch}
            />
          </View>
        </View>
      </If>

      <View class="px-5 shrink-0">
        <ConversationFindBar
          open={props.findOpen}
          query={props.findQuery}
          currentIndex={props.findCurrentIndex}
          totalMatches={props.findTotalMatches}
          onQueryChange={props.onFindQueryChange}
          onPrev={props.onFindPrev}
          onNext={props.onFindNext}
          onClose={props.onFindClose}
        />
      </View>
    </>
  );
}
