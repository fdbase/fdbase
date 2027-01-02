/**
 * ImageLightboxModal (W17) — Native modal overlay for document image zoom lightbox,
 * alignment selector (`left | center | right`), width scale presets (`50% | 75% | 100%`),
 * and IME-safe caption editor.
 */
import { createMotion, effect, Image, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import { G2, MOTION, ToneButton, ToneIcon } from "../../../ui";
import type { MarkdownImageAlign } from "./editorHelpers";
import { editorCopy } from "./editorI18n";

export type ImageAlignment = MarkdownImageAlign;
export type ImageWidthPreset = 50 | 75 | 100;

export interface ImageLightboxValue {
  url: string;
  caption: string;
  align: ImageAlignment;
  widthPercent: ImageWidthPreset;
}

export interface ImageLightboxModalProps {
  open: boolean;
  src: string;
  caption?: string;
  align?: ImageAlignment;
  widthPercent?: ImageWidthPreset;
  editable?: boolean;
  onApply?: (next: ImageLightboxValue) => void;
  onClose: () => void;
}

const ALIGN_OPTIONS: readonly ImageAlignment[] = ["left", "center", "right"] as const;
const WIDTH_PRESETS: readonly ImageWidthPreset[] = [50, 75, 100] as const;
const ZOOM_STEPS: readonly number[] = [50, 75, 100, 125, 150, 200] as const;

export function ImageLightboxModal(props: ImageLightboxModalProps): JSX.Element {
  const align = signal<ImageAlignment>(props.align ?? "center");
  const widthPercent = signal<ImageWidthPreset>(props.widthPercent ?? 100);
  const caption = signal<string>(props.caption ?? "");
  const zoomPercent = signal<number>(100);
  let captionComposing = false;

  const panelMotion = createMotion();

  effect(() => {
    if (props.open) {
      align.set(props.align ?? "center");
      widthPercent.set(props.widthPercent ?? 100);
      caption.set(props.caption ?? "");
      zoomPercent.set(100);
      void panelMotion.play({
        keyframes: { opacity: [0, 1], scale: [0.97, 1] },
        spring: { stiffness: 420, damping: 34 },
      });
    }
  });

  const stepZoom = (delta: -1 | 1) => {
    const current = zoomPercent();
    const idx = ZOOM_STEPS.findIndex((z) => z >= current);
    const baseIdx = idx === -1 ? ZOOM_STEPS.length - 1 : idx;
    const nextIdx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, baseIdx + delta));
    zoomPercent.set(ZOOM_STEPS[nextIdx]);
  };

  const alignLabel = (value: ImageAlignment): string => {
    const copy = editorCopy();
    if (value === "left") return copy.imageAlignLeft;
    if (value === "right") return copy.imageAlignRight;
    return copy.imageAlignCenter;
  };

  const previewAlignClass = () => {
    if (align() === "left") return "items-start";
    if (align() === "right") return "items-end";
    return "items-center";
  };

  const previewBoxWidth = () => Math.round((460 * widthPercent() * zoomPercent()) / 10000);
  const previewBoxHeight = () => Math.round((180 * zoomPercent()) / 100);

  const commitLayout = () => {
    if (captionComposing) return;
    props.onApply?.({
      url: props.src,
      caption: caption().trim(),
      align: align(),
      widthPercent: widthPercent(),
    });
    props.onClose();
  };

  return (
    <Dialog
      open={props.open}
      role="dialog"
      animation="fade"
      accessibilityLabel={editorCopy().imageLightboxTitle}
      testID="image-lightbox-modal"
      backdropTestID="image-lightbox-backdrop"
      backdropClass="bg-scrim"
      class="items-center justify-center p-6 pointer-events-box-none"
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      onCancel={props.onClose}
    >
      <View
        style={{ ...G2, ...panelMotion.style }}
        class="w-[820px] max-w-full max-h-[86%] rounded-[16px] bg-sheet border border-outline shadow-tone-l overflow-hidden flex-col"
      >
        {/* Top bar */}
        <View class="h-[48px] px-4 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="image" size={15} class="tint-ink-secondary" />
            <Text class="text-lg font-semibold text-foreground truncate">
              {caption().trim() || editorCopy().imageLightboxTitle}
            </Text>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="image-lightbox-zoom-out"
              accessibilityLabel={editorCopy().imageZoomOut}
              disabled={zoomPercent() <= ZOOM_STEPS[0]}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field disabled:opacity-40 active:scale-[0.95]"
              onPress={() => stepZoom(-1)}
            >
              <ToneIcon name="minimize-2" size={14} class="tint-ink-secondary" />
            </Button>
            <Button
              testID="image-lightbox-zoom-reset"
              accessibilityLabel={editorCopy().imageZoomReset}
              style={MOTION.press}
              class="h-7 px-2 rounded-[6px] items-center justify-center hover:bg-tint-field"
              onPress={() => zoomPercent.set(100)}
            >
              <Text
                class="text-xs font-mono text-ink-secondary tabular-nums"
                testID="image-lightbox-zoom-value"
              >
                {`${zoomPercent()}%`}
              </Text>
            </Button>
            <Button
              testID="image-lightbox-zoom-in"
              accessibilityLabel={editorCopy().imageZoomIn}
              disabled={zoomPercent() >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field disabled:opacity-40 active:scale-[0.95]"
              onPress={() => stepZoom(1)}
            >
              <ToneIcon name="maximize-2" size={14} class="tint-ink-secondary" />
            </Button>

            <View class="w-[1px] h-4 bg-border mx-1" />

            <Button
              testID="image-lightbox-close"
              accessibilityLabel={editorCopy().imageCancel}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
              onPress={props.onClose}
            >
              <ToneIcon name="x" size={15} class="tint-ink-secondary" />
            </Button>
          </View>
        </View>

        {/* Image Stage */}
        <Scroll
          class="flex-1 min-h-[150px] max-h-[240px] bg-surface"
          contentClass={`p-4 flex-col justify-center ${previewAlignClass()}`}
        >
          <View
            testID="image-lightbox-stage"
            style={{ width: previewBoxWidth(), minHeight: Math.min(160, previewBoxHeight()) }}
            class="rounded-[10px] overflow-hidden border border-border bg-background items-center justify-center"
          >
            <If when={Boolean(props.src)}>
              <Image
                src={props.src}
                style={{ width: previewBoxWidth(), height: previewBoxHeight() }}
                class="object-contain"
              />
            </If>
          </View>
          <If when={Boolean(caption().trim())}>
            <Text class="text-sm text-ink-tertiary mt-2" testID="image-lightbox-caption-preview">
              {caption().trim()}
            </Text>
          </If>
        </Scroll>

        {/* Layout & Caption Controls */}
        <If when={props.editable !== false}>
          <View class="p-4 border-t border-border bg-sheet flex-col gap-3">
            <View class="flex-row flex-wrap items-center justify-between gap-3">
              {/* Alignment selector */}
              <View class="flex-row items-center gap-2">
                <Text class="text-sm font-medium text-ink-tertiary">
                  {editorCopy().imageAlignLabel}
                </Text>
                <View class="flex-row items-center bg-tint-group p-0.5 rounded-[8px] gap-0.5">
                  <Each of={ALIGN_OPTIONS} key={(opt) => opt}>
                    {(opt) => {
                      const active = () => align() === opt();
                      return (
                        <Button
                          testID={`image-lightbox-align-${opt()}`}
                          accessibilityLabel={alignLabel(opt())}
                          selected={active()}
                          style={MOTION.press}
                          class={`min-h-7 px-2.5 py-0.5 rounded-[6px] items-center justify-center ${
                            active()
                              ? "bg-background border border-border"
                              : "bg-transparent hover:bg-tint-field"
                          }`}
                          onPress={() => align.set(opt())}
                        >
                          <Text
                            class={`text-base ${
                              active() ? "font-medium text-foreground" : "text-ink-secondary"
                            }`}
                          >
                            {alignLabel(opt())}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>

              {/* Width presets */}
              <View class="flex-row items-center gap-2">
                <Text class="text-sm font-medium text-ink-tertiary">
                  {editorCopy().imageWidthLabel}
                </Text>
                <View class="flex-row items-center bg-tint-group p-0.5 rounded-[8px] gap-0.5">
                  <Each of={WIDTH_PRESETS} key={(preset) => String(preset)}>
                    {(preset) => {
                      const active = () => widthPercent() === preset();
                      return (
                        <Button
                          testID={`image-lightbox-width-${preset()}`}
                          accessibilityLabel={`${preset()}%`}
                          selected={active()}
                          style={MOTION.press}
                          class={`min-h-7 px-2.5 py-0.5 rounded-[6px] items-center justify-center ${
                            active()
                              ? "bg-background border border-border"
                              : "bg-transparent hover:bg-tint-field"
                          }`}
                          onPress={() => widthPercent.set(preset())}
                        >
                          <Text
                            class={`text-base tabular-nums ${
                              active() ? "font-medium text-foreground" : "text-ink-secondary"
                            }`}
                          >
                            {`${preset()}%`}
                          </Text>
                        </Button>
                      );
                    }}
                  </Each>
                </View>
              </View>
            </View>

            {/* Caption input + actions */}
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-ink-tertiary shrink-0">
                {editorCopy().imageCaptionLabel}
              </Text>
              <Input
                value={caption()}
                placeholder={editorCopy().imageCaptionPlaceholder}
                accessibilityLabel={editorCopy().imageCaptionLabel}
                testID="image-lightbox-caption-input"
                class="flex-1 min-h-8 px-2.5 py-1 rounded-[8px] bg-tint-field border border-input text-base text-foreground placeholder:text-ink-tertiary"
                onCompositionChange={({ composing }) => {
                  captionComposing = composing;
                }}
                onChange={({ value }) => caption.set(value)}
                onSubmit={commitLayout}
              />
              <ToneButton
                label={editorCopy().imageCancel}
                variant="ghost"
                size="sm"
                testID="image-lightbox-cancel-btn"
                onPress={props.onClose}
              />
              <ToneButton
                label={editorCopy().imageApply}
                variant="primary"
                size="sm"
                testID="image-lightbox-apply-btn"
                onPress={commitLayout}
              />
            </View>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
