/**
 * ChatStreamHeader — 52px single-row chat header, stale runtime config-epoch banner,
 * and `⌘F` ConversationFindBar container extracted from `ChatStreamPane.tsx` (`<= 200L`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { ConversationFindBar } from "./ConversationFindBar";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";
import type { StreamingExitState } from "./zcodeChatModel";

export interface ChatStreamHeaderProps {
  title: string;
  streamExit: StreamingExitState;
  inspectorOpen: boolean;
  staleConfigEpoch: number | null;
  findOpen: boolean;
  findQuery: string;
  findCurrentIndex: number;
  findTotalMatches: number;
  onOpenRuntime: () => void;
  onOpenDiagnostics: () => void;
  onExportMarkdown: () => void;
  onToggleInspector: () => void;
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
          <Text testID="agent-chat-title" class="text-base font-semibold text-foreground truncate">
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
          <Button
            testID="agent-open-runtime-btn"
            accessibilityLabel={t("settings.runtime.inspect")}
            tooltip={<ToneTooltip label={t("settings.runtime.title")} placement="bottom" />}
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onOpenRuntime}
            class="h-7 px-2 rounded-sm hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
          >
            <ToneIcon name="cpu" size={13} class="tint-ink-secondary" />
            <Text class="text-xs text-ink-secondary">{t("settings.runtime.inspect")}</Text>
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
          <Button
            testID="agent-inspector-toggle-btn"
            accessibilityLabel={
              props.inspectorOpen
                ? t("nav.closeInspectorA11y")
                : t("agent.header.openInspector")
            }
            selected={props.inspectorOpen}
            tooltip={
              <ToneTooltip
                label={
                  props.inspectorOpen
                    ? t("nav.closeInspector")
                    : t("agent.header.openInspector")
                }
                shortcut="⌘J"
                placement="bottom"
              />
            }
            style={resolveMotionStyle(AGENT_MOTION.press)}
            onPress={props.onToggleInspector}
            class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] shrink-0 ${
              props.inspectorOpen ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
            }`}
          >
            <ToneIcon
              name={props.inspectorOpen ? "panel-right" : "panel-right-open"}
              size={14}
              class={props.inspectorOpen ? "tint-foreground" : "tint-ink-secondary"}
            />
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
            <Text class="text-xs text-foreground">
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
