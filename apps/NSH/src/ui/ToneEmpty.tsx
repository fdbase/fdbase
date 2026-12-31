/**
 * ToneEmpty — Restrained empty / error state with clear explanation and single recovery CTA (P1-10).
 */
import { type JSX, Text, View } from "nsh";
import { ToneButton } from "./ToneButton";

export interface ToneEmptyProps {
  title: string;
  description?: string;
  actionLabel?: string;
  onAction?: () => void;
  class?: string;
}

export function ToneEmpty(props: ToneEmptyProps): JSX.Element {
  return (
    <View class={`flex-1 items-center justify-center p-8 gap-2 ${props.class ?? ""}`}>
      <Text class="text-base font-medium text-foreground">{props.title}</Text>
      <If when={Boolean(props.description)}>
        <Text class="text-sm text-ink-secondary text-center max-w-[360px]">{props.description}</Text>
      </If>
      <If when={Boolean(props.actionLabel && props.onAction)}>
        <View class="pt-2">
          <ToneButton variant="primary" label={props.actionLabel} onPress={props.onAction} />
        </View>
      </If>
    </View>
  );
}
