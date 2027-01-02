/**
 * SidePaneStateShell — Shared loading / error+retry / empty / single-row header chrome
 * for cross-module Side Pane renderers (`CalendarEventSidePane`, `MeetingSidePane`,
 * `WorkflowRunSidePane`), keeping Tone UI 90/9/1 alignment identical across tabs.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import {
  MOTION,
  ToneBadge,
  type ToneBadgeTone,
  ToneButton,
  ToneEmpty,
  ToneIcon,
  type ToneIconName,
} from "../../ui";

export interface SidePaneStateShellProps {
  baseId: string;
  loading: boolean;
  loadingText: string;
  error: string | null;
  errorTitle: string;
  hasData: boolean;
  emptyTitle: string;
  emptyDescription: string;
  icon: ToneIconName;
  title: string;
  badgeLabel?: string | null;
  badgeTone?: ToneBadgeTone;
  canRefresh?: boolean;
  openLabel: string;
  onRefresh?: () => void;
  onRetry?: () => void;
  onOpenInMain?: () => void;
  children?: JSX.Element;
}

export function SidePaneStateShell(props: SidePaneStateShellProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";

  return (
    <View testID={props.baseId} class="flex-1 bg-background flex-col min-h-0">
      <If
        when={!props.loading}
        else={
          <View testID={`${props.baseId}-loading`} class="flex-1 items-center justify-center p-8">
            <Text class="text-sm text-ink-secondary">{props.loadingText}</Text>
          </View>
        }
      >
        <If
          when={!props.error}
          else={
            <View testID={`${props.baseId}-error`} class="flex-1 items-center justify-center p-8 gap-2">
              <ToneIcon name="alert-circle" size={18} class="tint-destructive" />
              <Text class="text-base font-medium text-foreground">{props.errorTitle}</Text>
              <Text class="text-sm text-ink-secondary text-center max-w-[300px]">
                {props.error ?? ""}
              </Text>
              <If when={Boolean(props.onRetry)}>
                <View class="pt-2">
                  <ToneButton
                    testID={`${props.baseId}-retry`}
                    variant="primary"
                    size="sm"
                    label={isEn() ? "Retry" : "重试"}
                    onPress={() => props.onRetry?.()}
                  />
                </View>
              </If>
            </View>
          }
        >
          <If
            when={props.hasData}
            else={
              <View testID={`${props.baseId}-empty`} class="flex-1">
                <ToneEmpty title={props.emptyTitle} description={props.emptyDescription} />
              </View>
            }
          >
            <View testID={`${props.baseId}-content`} class="flex-1 flex-col min-h-0">
              <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <ToneIcon name={props.icon} size={14} class="tint-ink-secondary shrink-0" />
                  <Text class="text-base font-medium text-foreground truncate">{props.title}</Text>
                  <If when={Boolean(props.badgeLabel)}>
                    <ToneBadge label={props.badgeLabel} tone={props.badgeTone ?? "neutral"} />
                  </If>
                </View>
                <View class="flex-row items-center gap-1 shrink-0">
                  <If when={Boolean(props.canRefresh && props.onRefresh)}>
                    <Button
                      testID={`${props.baseId}-refresh`}
                      accessibilityLabel={isEn() ? "Refresh" : "刷新"}
                      style={MOTION.press}
                      onPress={() => props.onRefresh?.()}
                      class="h-8 w-8 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.96]"
                    >
                      <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary" />
                    </Button>
                  </If>
                  <If when={Boolean(props.onOpenInMain)}>
                    <Button
                      testID={`${props.baseId}-open-btn`}
                      accessibilityLabel={props.openLabel}
                      style={MOTION.press}
                      onPress={() => props.onOpenInMain?.()}
                      class="h-8 px-2.5 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
                    >
                      <ToneIcon name="external-link" size={12} class="tint-ink-secondary shrink-0" />
                      <Text class="text-base text-foreground">{props.openLabel}</Text>
                    </Button>
                  </If>
                </View>
              </View>
              {props.children}
            </View>
          </If>
        </If>
      </If>
    </View>
  );
}
