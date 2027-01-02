/**
 * ToneToastHost — Bottom-right non-blocking toasts & Undo actions.
 * Uses NSH `<Overlay>` anchored to bottom-right so toasts float cleanly above the workspace
 * and never cover the left NavRail.
 */
import { type JSX, Overlay, Text, View } from "nsh";
import { Toast, ToastStack } from "nsh/base";
import { dismissToast, toastPaused, visibleToasts } from "../lib/store";
import type { ToastSeverity } from "../lib/types";
import { MOTION, resolveMotionStyle } from "./motion";
import { ToneButton } from "./ToneButton";

const SEVERITY_ACCENT: Record<ToastSeverity, string> = {
  neutral: "bg-foreground",
  success: "bg-added",
  warning: "bg-warning",
  danger: "bg-destructive",
};

export function ToneToastHost(): JSX.Element {
  return (
    <If when={visibleToasts().length > 0}>
      <Overlay
        style={{ pointerEvents: "box-none" }}
        class="inset-0 items-end justify-end p-4"
      >
        <ToastStack
          placement="bottomRight"
          motion={MOTION.toastStack}
          closeOnEscape={true}
          onExpandedChange={({ expanded }) => toastPaused.set(expanded)}
          class="w-[340px]"
        >
          <Each of={visibleToasts()} key={(item) => item.id}>
            {(entry) => (
              <Toast
                transitionStatus={entry().status}
                swipeDirection="right"
                style={resolveMotionStyle(MOTION.toast)}
                startingClass="opacity-0 translate-y-2 scale-[0.97]"
                endingClass="opacity-0 translate-x-4"
                swipingClass="transition-none"
                onDismissRequest={() => dismissToast(entry().id)}
                class="w-[320px] flex-row items-center gap-3 rounded-lg bg-panel border border-outline shadow-tone-m px-3.5 py-2.5"
              >
                <View
                  class={`h-2 w-2 shrink-0 rounded-full ${SEVERITY_ACCENT[entry().record.severity ?? "neutral"]}`}
                />
                <View class="flex-1 min-w-0 gap-0.5">
                  <Text class="text-base font-medium text-foreground truncate">
                    {entry().record.title}
                  </Text>
                  <If when={Boolean(entry().record.description)}>
                    <Text class="text-sm text-ink-secondary truncate">
                      {entry().record.description}
                    </Text>
                  </If>
                </View>
                <If when={Boolean(entry().record.actionLabel && entry().record.onAction)}>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={entry().record.actionLabel}
                    onPress={() => {
                      entry().record.onAction?.();
                      dismissToast(entry().id);
                    }}
                  />
                </If>
              </Toast>
            )}
          </Each>
        </ToastStack>
      </Overlay>
    </If>
  );
}
