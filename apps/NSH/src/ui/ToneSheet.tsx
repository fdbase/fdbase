/**
 * ToneSheet — Edge drawer for inspectors, Row-as-Page editing, and secondary details (P0-03).
 * Passes `open={props.open}` directly to NSH `<Sheet>` so native slide + backdrop fade
 * animations run smoothly on both open AND close.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Sheet } from "nsh/base";
import { t } from "../lib/i18n";
import { G2 } from "./motion";
import { ToneButton } from "./ToneButton";
import { ToneIcon } from "./ToneIcon";

export interface ToneSheetProps {
  open: boolean;
  title: string;
  subtitle?: string;
  side?: "right" | "left" | "bottom";
  widthClass?: string;
  headerActions?: JSX.Element;
  footer?: JSX.Element;
  onClose: () => void;
  children?: JSX.Element;
}

export function ToneSheet(props: ToneSheetProps): JSX.Element {
  return (
    <Sheet
      open={props.open}
      side={props.side ?? "right"}
      closeOnEscape={true}
      closeOnBackdropPress={true}
      accessibilityLabel={props.title}
      backdropClass="bg-scrim"
      popupStyle={G2}
      popupClass={`bg-sheet border-l border-outline shadow-tone-l flex-col ${props.widthClass ?? "w-[480px]"}`}
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      onCancel={props.onClose}
    >
      <View class="flex-row items-center justify-between px-4 py-3 border-b border-border gap-2">
        <View class="flex-1 gap-0.5">
          <Text class="text-base font-semibold text-foreground truncate">{props.title}</Text>
          <If when={Boolean(props.subtitle)}>
            <Text class="text-xs text-ink-secondary truncate">{props.subtitle}</Text>
          </If>
        </View>
        <View class="flex-row items-center gap-1.5">
          <If when={Boolean(props.headerActions)}>{props.headerActions}</If>
          <ToneButton
            variant="ghost"
            size="icon"
            accessibilityLabel={t("common.close")}
            onPress={props.onClose}
          >
            <ToneIcon name="x" size={15} class="tint-ink-secondary" />
          </ToneButton>
        </View>
      </View>
      <Scroll class="flex-1" contentClass="p-4 gap-3">
        {props.children}
      </Scroll>
      <If when={Boolean(props.footer)}>
        <View class="flex-row items-center justify-end gap-2 px-4 py-3 border-t border-border">
          {props.footer}
        </View>
      </If>
    </Sheet>
  );
}
