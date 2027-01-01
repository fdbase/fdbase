/**
 * TurnNavigatorRail — Wide-screen compact conversation turn jump rail (`ZC-26`).
 *
 * - Shown only when the conversation has `>= 3` turns (configurable `minTurns`).
 * - Lists user turns with `tabular-nums` indices (`01`, `02`, ...), truncated prompt
 *   previews, and quiet error/approval markers.
 * - Uses `<ToneScrollFade>` for GPUI-safe top/bottom scroll edge fading.
 */
import { type JSX, Scroll, type ScrollEvent, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { ToneIcon, ToneScrollFade } from "../../ui";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";

export const DEFAULT_TURN_NAVIGATOR_MIN_TURNS = 3;

export interface TurnNavigatorItem {
  id: string;
  index: number;
  promptPreview: string;
  timestamp?: string | null;
  hasError?: boolean;
  hasApproval?: boolean;
  fileCount?: number;
}

export interface TurnNavigatorRailProps {
  turns: TurnNavigatorItem[];
  activeTurnId?: string | null;
  /** Minimum turns required before rendering the rail (default `3`). */
  minTurns?: number;
  onSelectTurn: (turnId: string, index: number) => void;
  testIDPrefix?: string;
  class?: string;
}

function formatTurnNumber(index: number): string {
  return String(index + 1).padStart(2, "0");
}

export function TurnNavigatorRail(props: TurnNavigatorRailProps): JSX.Element {
  const showTopFade = signal(false);
  const showBottomFade = signal(false);

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "turn-navigator-rail";
  const minTurns = () => props.minTurns ?? DEFAULT_TURN_NAVIGATOR_MIN_TURNS;
  const shouldShow = () => props.turns.length >= minTurns();

  const handleScroll = (e: ScrollEvent) => {
    showTopFade.set(e.offset.y > 4);
    const remaining = e.contentSize.height - e.size.height - e.offset.y;
    showBottomFade.set(remaining > 4);
  };

  return (
    <If when={shouldShow()}>
      <View
        testID={prefix()}
        class={`w-[188px] shrink-0 border-l border-border bg-background flex-col min-h-0 ${props.class ?? ""}`}
      >
        <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <ToneIcon name="list" size={12} class="tint-ink-tertiary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary truncate">
              {isEn() ? "Turns" : "问题目录"}
            </Text>
          </View>
          <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">
            {props.turns.length}
          </Text>
        </View>

        <View class="relative flex-1 min-h-0">
          <Scroll
            scrollEventThrottle={32}
            onScroll={handleScroll}
            class="flex-1 min-h-0 px-2 py-2"
          >
            <View class="gap-1">
              <Each of={props.turns} key={(item) => item.id}>
                {(item) => {
                  const isActive = () => props.activeTurnId === item().id;
                  const cleanPreview = () =>
                    item().promptPreview.replace(/\s+/g, " ").trim() ||
                    (isEn() ? `Turn ${item().index + 1}` : `第 ${item().index + 1} 轮`);

                  return (
                    <Button
                      testID={`${prefix()}-item-${item().id}`}
                      accessibilityLabel={cleanPreview()}
                      accessibilityState={{ selected: isActive() }}
                      style={{ ...G2, ...resolveMotionStyle(AGENT_MOTION.hover) }}
                      onPress={() => props.onSelectTurn(item().id, item().index)}
                      class={`w-full px-2 py-1.5 rounded-md flex-row items-start gap-2 focus-visible:outline-2 focus-visible:outline-ring ${
                        isActive()
                          ? "bg-tint-strong"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <Text
                        class={`text-xs font-mono tabular-nums shrink-0 ${
                          isActive() ? "text-foreground font-semibold" : "text-ink-tertiary"
                        }`}
                      >
                        {formatTurnNumber(item().index)}
                      </Text>

                      <View class="flex-1 min-w-0 gap-0.5">
                        <Text
                          class={`text-xs truncate ${
                            isActive()
                              ? "text-foreground font-medium"
                              : "text-ink-secondary"
                          }`}
                        >
                          {cleanPreview()}
                        </Text>
                        <If
                          when={Boolean(
                            item().hasError ||
                              item().hasApproval ||
                              (item().fileCount ?? 0) > 0,
                          )}
                        >
                          <View class="flex-row items-center gap-1.5">
                            <If when={Boolean(item().hasError)}>
                              <View class="w-1.5 h-1.5 rounded-full bg-destructive shrink-0" />
                            </If>
                            <If when={Boolean(item().hasApproval)}>
                              <View class="w-1.5 h-1.5 rounded-full bg-warning shrink-0" />
                            </If>
                            <If when={(item().fileCount ?? 0) > 0}>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {isEn()
                                  ? `${item().fileCount}f`
                                  : `${item().fileCount} 文件`}
                              </Text>
                            </If>
                          </View>
                        </If>
                      </View>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </Scroll>

          <ToneScrollFade
            showTop={showTopFade()}
            showBottom={showBottomFade()}
            surface="background"
          />
        </View>
      </View>
    </If>
  );
}
