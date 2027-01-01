/**
 * ToneDialog — Tone UI modal surface replacing native `alert`/`confirm` (P1-10).
 * Passes `open={props.open}` directly to NSH `<Dialog>` with Spotlight-grade critically
 * damped spring panel entrance (`spring(420, 34)`).
 */
import { createMotion, effect, type JSX, Text, View } from "nsh";
import { Button, Dialog } from "nsh/base";
import { t } from "../lib/i18n";
import { G2, MOTION } from "./motion";
import { ToneIcon } from "./ToneIcon";

export interface ToneDialogProps {
  open: boolean;
  title: string;
  description?: string;
  role?: "dialog" | "alertdialog";
  widthClass?: string;
  showCloseButton?: boolean;
  testID?: string;
  onClose: () => void;
  footer?: JSX.Element;
  children?: JSX.Element;
}

export function ToneDialog(props: ToneDialogProps): JSX.Element {
  const panelMotion = createMotion();
  effect(() => {
    if (props.open) {
      void panelMotion.play({
        keyframes: { opacity: [0, 1], scale: [0.97, 1], translateY: [6, 0] },
        spring: { stiffness: 420, damping: 34 },
      });
    }
  });

  return (
    <Dialog
      open={props.open}
      role={props.role ?? "dialog"}
      animation="fade"
      accessibilityLabel={props.title}
      testID={props.testID}
      backdropClass="bg-scrim"
      class="items-center justify-center p-6"
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      onCancel={props.onClose}
    >
      <View
        style={{ ...G2, ...panelMotion.style }}
        class={`rounded-[16px] bg-sheet border border-outline shadow-tone-l p-5 gap-4 max-w-full ${props.widthClass ?? "w-[460px]"}`}
      >
        <View class="flex-row items-start justify-between gap-3">
          <View class="gap-1 flex-1 min-w-0">
            <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
            <If when={Boolean(props.description)}>
              <Text class="text-sm text-ink-secondary">{props.description}</Text>
            </If>
          </View>
          <If when={Boolean(props.showCloseButton)}>
            <Button
              testID={props.testID ? `${props.testID}-close-x` : "tone-dialog-close-x"}
              accessibilityLabel={t("common.close")}
              style={MOTION.press}
              class="h-7 w-7 shrink-0 rounded-full border border-border items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={props.onClose}
            >
              <ToneIcon name="x" size={14} class="tint-ink-secondary" />
            </Button>
          </If>
        </View>
        <If when={Boolean(props.children)}>
          <View class="gap-3">{props.children}</View>
        </If>
        <If when={Boolean(props.footer)}>
          <View class="flex-row items-center justify-end gap-2 pt-1">{props.footer}</View>
        </If>
      </View>
    </Dialog>
  );
}
