/**
 * ToneCard — Solid surface container (Fill OR hairline border, never nested card-in-card).
 */
import { type JSX, Text, View } from "nsh";
import { G2 } from "./motion";

export interface ToneCardProps {
  title?: string;
  subtitle?: string;
  actions?: JSX.Element;
  elevated?: boolean;
  class?: string;
  children?: JSX.Element;
}

export function ToneCard(props: ToneCardProps): JSX.Element {
  return (
    <View
      style={G2}
      class={`rounded-[16px] p-4 gap-3 ${props.elevated ? "bg-panel border border-outline shadow-tone-s" : "bg-surface"} ${props.class ?? ""}`}
    >
      <If when={Boolean(props.title || props.actions)}>
        <View class="flex-row items-center justify-between gap-3">
          <View class="flex-1 gap-0.5">
            <If when={Boolean(props.title)}>
              <Text class="text-base font-semibold text-foreground">{props.title}</Text>
            </If>
            <If when={Boolean(props.subtitle)}>
              <Text class="text-xs text-ink-secondary">{props.subtitle}</Text>
            </If>
          </View>
          <If when={Boolean(props.actions)}>
            <View class="flex-row items-center gap-2">{props.actions}</View>
          </If>
        </View>
      </If>
      {props.children}
    </View>
  );
}
