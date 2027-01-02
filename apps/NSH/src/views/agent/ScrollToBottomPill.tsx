/**
 * ScrollToBottomPill — Shared floating jump-to-bottom pill for both
 * `ChatStreamPane` (`core.chat`) and `BotsStreamPane` (`core.bots`) (ZC-02).
 * - Displays an optional 30Hz restrained running indicator when streaming.
 * - Displays `tabular-nums` unread count when new messages arrived while scrolled up.
 * - Reactive `<If when={props.visible}>` ensures live visibility updates in NSH GPUI.
 */
import { createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon } from "../../ui";
import {
  AGENT_MOTION,
  createFloatingPillMotion,
  createTtftBreathSpec,
  resolveMotionStyle,
} from "./motionPresets";

export interface ScrollToBottomPillProps {
  visible: boolean;
  streaming?: boolean;
  unreadCount?: number;
  onPress: () => void;
  testID?: string;
}

export function ScrollToBottomPill(props: ScrollToBottomPillProps): JSX.Element | null {
  const pillMotion = createFloatingPillMotion(true);
  const pulseMotion = createMotion();

  effect(() => {
    const shouldPulse =
      Boolean(props.visible) &&
      Boolean(props.streaming) &&
      windowActive() &&
      !reduceMotion();
    if (shouldPulse) {
      void pulseMotion.play(createTtftBreathSpec(1400));
    } else {
      pulseMotion.stop();
    }
  });

  const unread = () => {
    const n = props.unreadCount ?? 0;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  return (
    <If when={props.visible}>
      <View
        style={pillMotion.style}
        class="absolute right-4 bottom-3 z-10"
      >
        <Button
          testID={props.testID ?? "agent-scroll-bottom"}
          accessibilityLabel={t("agent.scrollToBottom")}
          style={resolveMotionStyle(AGENT_MOTION.press)}
          onPress={props.onPress}
          class="min-h-8 px-3 py-1 rounded-full bg-panel border border-outline shadow-tone-s flex-row items-center gap-1.5 hover:bg-tint-field active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring"
        >
          <If when={Boolean(props.streaming)}>
            <View
              testID="scroll-bottom-streaming-dot"
              style={pulseMotion.style}
              class="w-1.5 h-1.5 rounded-full bg-warning shrink-0"
            />
          </If>
          <ToneIcon name="chevron-down" size={12} class="tint-foreground shrink-0" />
          <Text class="text-base font-medium text-foreground">
            {t("agent.scrollToBottom")}
          </Text>
          <If when={unread() > 0}>
            <View
              testID="scroll-bottom-unread-badge"
              class="px-1.5 py-0.5 rounded-full bg-tint-strong shrink-0"
            >
              <Text class="text-xs font-medium text-foreground tabular-nums">
                {unread() > 99 ? "99+" : String(unread())}
              </Text>
            </View>
          </If>
        </Button>
      </View>
    </If>
  );
}
