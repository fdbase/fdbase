/**
 * ChatStreamHeader — 52px single-row chat header, stale runtime config-epoch banner,
 * and `⌘F` ConversationFindBar container extracted from `ChatStreamPane.tsx` (`<= 200L`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { CommSpaceKind } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { CommAvatar } from "./CommAvatar";
import { ConversationFindBar } from "./ConversationFindBar";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";
import type { StreamingExitState } from "./zcodeChatModel";

export interface ChatStreamHeaderProps {
  title: string;
  spaceKind?: CommSpaceKind;
  streamExit: StreamingExitState;
  /** @deprecated Global side pane toggle lives exclusively in `WorkbenchShell` (`docs/design/side-pane.md` §1). */
  inspectorOpen?: boolean;
  staleConfigEpoch: number | null;
  findOpen: boolean;
  findQuery: string;
  findCurrentIndex: number;
  findTotalMatches: number;
  onOpenParticipants?: () => void;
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
  return (
    <>
      <View class="h-[52px] px-5 flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <If when={props.spaceKind === "topic" || props.spaceKind === "group"}>
            <CommAvatar
              variant={props.spaceKind === "topic" ? "topic" : "group"}
              label={props.title}
              size="sm"
            />
          </If>
          <Text testID="agent-chat-title" class="text-lg font-medium text-foreground truncate">
            {props.title}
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
          <If when={Boolean(props.onOpenParticipants)}>
            <Button
              testID="comm-header-participants-btn"
              accessibilityLabel={t("comm.participants.title")}
              tooltip={<ToneTooltip label={t("comm.participants.title")} placement="bottom" />}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => props.onOpenParticipants?.()}
              class="w-7 h-7 rounded-sm hover:bg-tint-field active:scale-[0.97] items-center justify-center"
            >
              <ToneIcon name="users" size={13} class="tint-ink-secondary" />
            </Button>
          </If>
          <Button
            testID="agent-open-runtime-btn"
            accessibilityLabel={t("settings.runtime.inspect")}
            tooltip={<ToneTooltip label={t("settings.runtime.title")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onOpenRuntime}
            class="h-8 px-2.5 rounded-sm hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
          >
            <ToneIcon name="cpu" size={13} class="tint-ink-secondary" />
            <Text class="text-base text-ink-secondary">{t("settings.runtime.inspect")}</Text>
          </Button>
          <Button
            testID="agent-open-diag-btn"
            accessibilityLabel={t("settings.diag.title")}
            tooltip={<ToneTooltip label={t("settings.diag.title")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onOpenDiagnostics}
            class="w-7 h-7 rounded-sm hover:bg-tint-field active:scale-[0.97] items-center justify-center"
          >
            <ToneIcon name="layers" size={13} class="tint-ink-secondary" />
          </Button>
          <Button
            testID="agent-export-markdown-btn"
            accessibilityLabel={t("agent.header.exportMarkdown")}
            tooltip={<ToneTooltip label={t("agent.header.exportMarkdown")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onExportMarkdown}
            class="w-7 h-7 rounded-full items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.95] shrink-0"
          >
            <ToneIcon name="file-text" size={14} class="tint-ink-secondary" />
          </Button>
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
