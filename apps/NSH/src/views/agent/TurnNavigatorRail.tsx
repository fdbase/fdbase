/**
 * TurnNavigatorRail — Compact right-side question/turn outline rail rendered on wide
 * screens when a conversation has `>= 3` user turns (ZC-26).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { ToneTooltip } from "../../ui";
import { AGENT_MOTION, resolveMotionStyle } from "./motionPresets";

export interface TurnNavigatorEntry {
  messageId: string;
  index: number;
  excerpt: string;
}

export interface TurnNavigatorRailProps {
  turns: TurnNavigatorEntry[];
  activeMessageId?: string | null;
  onSelectTurn: (messageId: string) => void;
  testID?: string;
}

export function TurnNavigatorRail(props: TurnNavigatorRailProps): JSX.Element {
  return (
    <If when={props.turns.length >= 3}>
      <View
        testID={props.testID ?? "agent-turn-navigator-rail"}
        class="w-8 py-4 items-center shrink-0 border-l border-border/50"
      >
        <Scroll class="flex-1 w-full" contentClass="items-center gap-1.5 py-1">
          <Each of={props.turns} key={(item) => item.messageId}>
            {(turn) => {
              const active = () => props.activeMessageId === turn().messageId;
              return (
                <Button
                  testID={`turn-nav-item-${turn().index}`}
                  accessibilityLabel={turn().excerpt}
                  tooltip={
                    <ToneTooltip
                      label={`${turn().index + 1}. ${turn().excerpt}`}
                      placement="left"
                    />
                  }
                  style={resolveMotionStyle(AGENT_MOTION.press)}
                  onPress={() => props.onSelectTurn(turn().messageId)}
                  class={`w-5 h-5 rounded-full items-center justify-center active:scale-[0.94] ${
                    active() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                  }`}
                >
                  <Text
                    class={`text-xs tabular-nums ${
                      active() ? "font-semibold text-foreground" : "text-ink-tertiary"
                    }`}
                  >
                    {String(turn().index + 1)}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </Scroll>
      </View>
    </If>
  );
}
