/**
 * ToneBadge — Minimal semantic pill (zero glow, zero pulsing dots, tabular digits).
 */
import { type JSX, Text, View } from "nsh";
import { G2 } from "./motion";

export type ToneBadgeTone = "neutral" | "accent" | "warning" | "danger" | "success";

export interface ToneBadgeProps {
  label?: string | null;
  tone?: ToneBadgeTone;
  class?: string;
}

const BG_MAP: Record<ToneBadgeTone, string> = {
  neutral: "bg-tint-field",
  accent: "bg-cobalt/12",
  warning: "bg-warning/15",
  danger: "bg-destructive/12",
  success: "bg-added/12",
};

const TEXT_MAP: Record<ToneBadgeTone, string> = {
  neutral: "text-ink-secondary",
  accent: "text-cobalt",
  warning: "text-attention",
  danger: "text-destructive",
  success: "text-added",
};

export function ToneBadge(props: ToneBadgeProps): JSX.Element {
  const tone = () => props.tone ?? "neutral";
  const text = () => (props.label ?? "").trim();
  return (
    <If when={text().length > 0}>
      <View
        style={G2}
        class={`rounded-full px-2 py-0.5 self-start ${BG_MAP[tone()]} ${props.class ?? ""}`}
      >
        <Text class={`text-xs font-medium tabular-nums ${TEXT_MAP[tone()]}`}>{text()}</Text>
      </View>
    </If>
  );
}
