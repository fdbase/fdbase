/**
 * ToneDialog — Tone UI modal surface replacing native `alert`/`confirm` (P1-10, ZC-31, ZC-25).
 * - Initializes `createMotion({ initial })` at frame 0 to eliminate 120Hz initial-frame flash.
 * - Uses Spotlight-grade critically damped spring (`spring(420, 34)`) on open, 120ms settle on close,
 *   and snaps cleanly when `reduceMotion()` is enabled.
 * - Semantic `rounded-xl` (16px) with `G2` continuous curvature (zero arbitrary pixel radii).
 */
import { createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { G2 } from "./motion";

export interface ToneDialogProps {
  open: boolean;
  title: string;
  description?: string;
  role?: "dialog" | "alertdialog";
  widthClass?: string;
  testID?: string;
  onClose: () => void;
  footer?: JSX.Element;
  children?: JSX.Element;
}

export function ToneDialog(props: ToneDialogProps): JSX.Element {
  const panelMotion = createMotion({
    initial: reduceMotion()
      ? { opacity: 1, scale: 1, translateY: 0 }
      : { opacity: 0, scale: 0.97, translateY: 6 },
  });
  let wasOpen = false;

  effect(() => {
    const isOpen = Boolean(props.open);
    if (isOpen) {
      wasOpen = true;
      if (reduceMotion()) {
        panelMotion.reset();
      } else {
        void panelMotion.play({
          keyframes: { opacity: [0, 1], scale: [0.97, 1], translateY: [6, 0] },
          spring: { stiffness: 420, damping: 34 },
        });
      }
      return;
    }

    if (wasOpen) {
      wasOpen = false;
      if (reduceMotion()) {
        panelMotion.stop();
      } else {
        void panelMotion.play({
          keyframes: { opacity: [1, 0], scale: [1, 0.98], translateY: [0, 4] },
          duration: 120,
          easing: [0.22, 1, 0.36, 1],
        });
      }
    }
  });

  return (
    <Dialog
      open={props.open}
      role={props.role ?? "dialog"}
      animation={reduceMotion() ? "none" : "fade"}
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
        class={`rounded-xl bg-sheet border border-outline shadow-tone-l p-5 gap-4 max-w-full ${props.widthClass ?? "w-[460px]"}`}
      >
        <View class="gap-1">
          <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
          <If when={Boolean(props.description)}>
            <Text class="text-sm text-ink-secondary">{props.description}</Text>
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
