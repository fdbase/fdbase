/**
 * CoverPickerPopover — Notion-grade 3-tab cover selector:
 * 1. Curated Gallery (6 Nano Banana minimalist widescreen art covers with light/dark theme hints)
 * 2. Restrained Gradients (8 Tone-UI-aligned CSS `linear-gradient(...)` covers with theme hints)
 * 3. Upload / Link (local image picker via `FileDialog.openFile` + URL input)
 * Plus header Random cover trigger and vertical crop slider + live drag preview.
 */
import { computed, Image, type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../../lib/api";
import { activeSpaceId } from "../../../lib/store";
import { G2, MOTION, ToneButton, ToneIcon, ToneInput, ToneSlider } from "../../../ui";
import { chromeCopy } from "./chromeI18n";
import {
  clampCoverPosition,
  COVER_GRADIENT_PRESETS,
  COVER_IMAGE_PRESETS,
  type CoverThemeFilter,
  type CoverThemeHint,
  filterCoversByTheme,
  normalizeCustomCoverUrl,
  pickRandomCover,
  resolveCoverSource,
} from "./coverPresets";

export interface CoverPickerPopoverProps {
  open: boolean;
  currentCoverUrl?: string | null;
  currentCoverPosition?: number;
  trigger: JSX.Element;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  onOpenChange: (open: boolean) => void;
  onSelectCover: (coverUrl: string | null, coverPosition?: number) => void;
  onChangePosition?: (coverPosition: number) => void;
}

function themeHintLabel(hint: CoverThemeHint): string {
  const copy = chromeCopy();
  if (hint === "light") return copy.coverThemeBadgeLight;
  if (hint === "dark") return copy.coverThemeBadgeDark;
  return copy.coverThemeBadgeBoth;
}

export function CoverPickerPopover(props: CoverPickerPopoverProps): JSX.Element {
  const activeTab = signal<"gallery" | "gradient" | "custom">("gallery");
  const themeFilter = signal<CoverThemeFilter>("all");
  const customUrlRaw = signal<string>("");
  const customUrlError = signal<string | null>(null);
  const localCropPos = signal<number | null>(null);

  let draggingPreview = false;
  let dragStartY = 0;
  let dragStartPos = 0.5;

  const filteredGallery = computed(() =>
    filterCoversByTheme(COVER_IMAGE_PRESETS, themeFilter()),
  );
  const filteredGradients = computed(() =>
    filterCoversByTheme(COVER_GRADIENT_PRESETS, themeFilter()),
  );
  const resolvedCurrent = computed(() => resolveCoverSource(props.currentCoverUrl));
  const supportsCrop = computed(
    () => resolvedCurrent().kind === "preset" || resolvedCurrent().kind === "image",
  );
  const effectiveCropPos = computed(() =>
    localCropPos() ?? clampCoverPosition(props.currentCoverPosition),
  );

  const selectAndClose = (url: string | null, pos?: number) => {
    localCropPos.set(null);
    props.onSelectCover(url, pos);
    props.onOpenChange(false);
  };

  const applyCropPosition = (next: number) => {
    const clamped = clampCoverPosition(next);
    localCropPos.set(clamped);
    if (props.onChangePosition) {
      props.onChangePosition(clamped);
    } else if (props.currentCoverUrl) {
      props.onSelectCover(props.currentCoverUrl, clamped);
    }
  };

  const handleApplyCustomUrl = () => {
    const normalized = normalizeCustomCoverUrl(customUrlRaw());
    if (!normalized) {
      customUrlError.set(chromeCopy().coverInvalidUrl);
      return;
    }
    customUrlError.set(null);
    customUrlRaw.set("");
    selectAndClose(normalized, 0.5);
  };

  const handlePickLocalImage = async () => {
    try {
      const picked = await FileDialog.openFile({
        title: chromeCopy().coverUploadLocal,
        filters: [
          {
            name: "Images",
            extensions: ["jpg", "jpeg", "png", "webp", "heic"],
          },
        ],
      });
      if (!picked) return;
      try {
        const spaceId = activeSpaceId();
        const uploaded = await apiClient.uploadKbLocalFile(spaceId, picked, null);
        selectAndClose(`fdb://${spaceId}/file/${uploaded.id}`, 0.5);
        return;
      } catch {
        // Fallback to local file URI preview when offline
      }
      const normalized = normalizeCustomCoverUrl(picked);
      if (normalized) {
        selectAndClose(normalized, 0.5);
      }
    } catch {
      // Headless / cancelled dialog — user can paste path/URL in the input below
    }
  };

  const tabBtnClass = (selected: boolean) =>
    `min-h-7 px-2.5 py-1 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
      selected ? "bg-tint-strong" : "hover:bg-tint-field"
    }`;

  const themeChipClass = (selected: boolean) =>
    `min-h-7 flex-row items-center gap-1 px-2.5 py-1 rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring ${
      selected ? "bg-tint-strong" : "hover:bg-tint-field"
    }`;

  return (
    <Popover
      open={props.open}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "end"}
      offset={6}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupClass="w-[420px] rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden flex-col"
      onOpenChange={({ open }) => {
        if (!open) {
          customUrlError.set(null);
          localCropPos.set(null);
          draggingPreview = false;
        }
        props.onOpenChange(open);
      }}
      trigger={props.trigger}
    >
      <View testID="cover-picker-popover" class="flex-col">
        {/* Top Tab Bar + Random cover / Remove */}
        <View class="px-3 pt-2.5 pb-2 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1">
            <Button
              testID="cover-picker-tab-gallery"
              selected={activeTab() === "gallery"}
              style={MOTION.hover}
              class={tabBtnClass(activeTab() === "gallery")}
              onPress={() => activeTab.set("gallery")}
            >
              <Text
                class={`text-base ${
                  activeTab() === "gallery" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().coverTabGallery}
              </Text>
            </Button>

            <Button
              testID="cover-picker-tab-gradient"
              selected={activeTab() === "gradient"}
              style={MOTION.hover}
              class={tabBtnClass(activeTab() === "gradient")}
              onPress={() => activeTab.set("gradient")}
            >
              <Text
                class={`text-base ${
                  activeTab() === "gradient" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().coverTabGradient}
              </Text>
            </Button>

            <Button
              testID="cover-picker-tab-custom"
              selected={activeTab() === "custom"}
              style={MOTION.hover}
              class={tabBtnClass(activeTab() === "custom")}
              onPress={() => activeTab.set("custom")}
            >
              <Text
                class={`text-base ${
                  activeTab() === "custom" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().coverTabCustom}
              </Text>
            </Button>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="cover-picker-random-btn"
              accessibilityLabel={chromeCopy().coverRandomBtn}
              style={MOTION.press}
              class="min-h-7 flex-row items-center gap-1 px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring"
              onPress={() =>
                selectAndClose(pickRandomCover(props.currentCoverUrl, "gallery", themeFilter()), 0.5)
              }
            >
              <ToneIcon name="sparkles" size={12} class="tint-ink-secondary" />
              <Text class="text-sm text-ink-secondary">{chromeCopy().coverRandomBtn}</Text>
            </Button>

            <If when={Boolean(props.currentCoverUrl)}>
              <Button
                testID="cover-picker-remove-btn"
                accessibilityLabel={chromeCopy().coverRemoveBtn}
                style={MOTION.press}
                class="min-h-7 px-2 py-1 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ring"
                onPress={() => selectAndClose(null, 0.5)}
              >
                <Text class="text-sm text-ink-secondary">{chromeCopy().coverRemoveBtn}</Text>
              </Button>
            </If>
          </View>
        </View>

        {/* Light / Dark Recommendation Filter Strip (for Gallery & Gradient tabs) */}
        <If when={activeTab() === "gallery" || activeTab() === "gradient"}>
          <View
            testID="cover-picker-theme-filter"
            class="px-3 pt-2 pb-0.5 flex-row items-center gap-1"
          >
            <Button
              testID="cover-theme-filter-all"
              selected={themeFilter() === "all"}
              style={MOTION.hover}
              class={themeChipClass(themeFilter() === "all")}
              onPress={() => themeFilter.set("all")}
            >
              <Text
                class={`text-sm ${
                  themeFilter() === "all" ? "font-medium text-foreground" : "text-ink-tertiary"
                }`}
              >
                {chromeCopy().coverThemeAll}
              </Text>
            </Button>

            <Button
              testID="cover-theme-filter-light"
              selected={themeFilter() === "light"}
              style={MOTION.hover}
              class={themeChipClass(themeFilter() === "light")}
              onPress={() => themeFilter.set("light")}
            >
              <ToneIcon
                name="sun"
                size={12}
                class={themeFilter() === "light" ? "tint-foreground" : "tint-ink-tertiary"}
              />
              <Text
                class={`text-sm ${
                  themeFilter() === "light" ? "font-medium text-foreground" : "text-ink-tertiary"
                }`}
              >
                {chromeCopy().coverThemeLight}
              </Text>
            </Button>

            <Button
              testID="cover-theme-filter-dark"
              selected={themeFilter() === "dark"}
              style={MOTION.hover}
              class={themeChipClass(themeFilter() === "dark")}
              onPress={() => themeFilter.set("dark")}
            >
              <ToneIcon
                name="moon"
                size={12}
                class={themeFilter() === "dark" ? "tint-foreground" : "tint-ink-tertiary"}
              />
              <Text
                class={`text-sm ${
                  themeFilter() === "dark" ? "font-medium text-foreground" : "text-ink-tertiary"
                }`}
              >
                {chromeCopy().coverThemeDark}
              </Text>
            </Button>
          </View>
        </If>

        {/* Tab 1: Nano Banana Art Gallery Covers */}
        <If when={activeTab() === "gallery"}>
          <View class="p-3 flex-row flex-wrap gap-2.5" testID="cover-picker-gallery-grid">
            <Each of={filteredGallery()} key={(preset) => preset.id}>
              {(preset) => {
                const isSelected = () => props.currentCoverUrl === preset().id;
                return (
                  <Button
                    testID={`cover-preset-${preset().slug}`}
                    accessibilityLabel={`${chromeCopy()[preset().labelKey]} (${themeHintLabel(preset().themeHint)})`}
                    selected={isSelected()}
                    style={{ ...G2, ...MOTION.press }}
                    class={`w-[124px] rounded-[8px] overflow-hidden flex-col items-start active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring border ${
                      isSelected() ? "border-foreground" : "border-border hover:border-outline"
                    }`}
                    onPress={() => selectAndClose(preset().id, 0.5)}
                  >
                    <View
                      style={{ backgroundColor: preset().fallbackColor }}
                      class="w-full h-[64px] overflow-hidden"
                    >
                      <Image
                        src={preset().asset}
                        style={{ width: "100%", height: "100%", objectFit: "cover" }}
                      />
                    </View>
                    <View class="w-full px-2 py-1 bg-surface flex-row items-center justify-between gap-1">
                      <Text class="text-sm text-foreground truncate flex-1">
                        {chromeCopy()[preset().labelKey]}
                      </Text>
                      <Text
                        testID={`cover-preset-hint-${preset().slug}`}
                        class="text-xs text-ink-tertiary shrink-0"
                      >
                        {themeHintLabel(preset().themeHint)}
                      </Text>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Tab 2: Restrained CSS Gradients */}
        <If when={activeTab() === "gradient"}>
          <View class="p-3 flex-row flex-wrap gap-2" testID="cover-picker-gradient-grid">
            <Each of={filteredGradients()} key={(grad) => grad.id}>
              {(grad) => {
                const isSelected = () => props.currentCoverUrl === grad().id;
                return (
                  <Button
                    testID={`cover-gradient-${grad().slug}`}
                    accessibilityLabel={`${chromeCopy()[grad().labelKey]} (${themeHintLabel(grad().themeHint)})`}
                    selected={isSelected()}
                    style={{ ...G2, ...MOTION.press }}
                    class={`w-[93px] rounded-[8px] overflow-hidden flex-col items-start active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring border ${
                      isSelected() ? "border-foreground" : "border-border hover:border-outline"
                    }`}
                    onPress={() => selectAndClose(grad().id, 0.5)}
                  >
                    <View
                      style={{ backgroundImage: grad().css }}
                      class="w-full h-[52px]"
                    />
                    <View class="w-full px-1.5 py-1 bg-surface flex-row items-center justify-between gap-1">
                      <Text class="text-sm text-foreground truncate flex-1">
                        {chromeCopy()[grad().labelKey]}
                      </Text>
                      <Text class="text-xs text-ink-tertiary shrink-0">
                        {themeHintLabel(grad().themeHint)}
                      </Text>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Tab 3: Local File Upload + URL Link */}
        <If when={activeTab() === "custom"}>
          <View class="p-3 gap-2.5" testID="cover-picker-custom-panel">
            <ToneButton
              label={chromeCopy().coverUploadLocal}
              variant="secondary"
              size="md"
              class="w-full"
              testID="cover-picker-upload-btn"
              onPress={() => void handlePickLocalImage()}
            />
            <View class="flex-row items-start gap-2">
              <View class="flex-1">
                <ToneInput
                  value={customUrlRaw()}
                  placeholder={chromeCopy().coverUrlPlaceholder}
                  error={customUrlError()}
                  testID="cover-picker-url-input"
                  onChange={(v) => {
                    customUrlRaw.set(v);
                    if (customUrlError()) customUrlError.set(null);
                  }}
                  onSubmit={handleApplyCustomUrl}
                />
              </View>
              <ToneButton
                label={chromeCopy().coverApplyUrl}
                variant="primary"
                size="md"
                testID="cover-picker-url-apply"
                onPress={handleApplyCustomUrl}
              />
            </View>
          </View>
        </If>

        {/* Vertical Crop Position Slider & Drag Preview (shown when an image/preset cover is active) */}
        <If when={supportsCrop()}>
          <View
            testID="cover-picker-crop-section"
            class="px-3 py-2.5 border-t border-border bg-surface/60 gap-2"
          >
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-medium text-foreground">
                {chromeCopy().coverCropLabel}
              </Text>
              <Text class="text-sm text-ink-tertiary">
                {chromeCopy().coverCropDragHint}
              </Text>
            </View>

            {/* Draggable Mini Widescreen Preview */}
            <View
              testID="cover-picker-crop-preview"
              style={G2}
              class="w-full h-[54px] rounded-[8px] overflow-hidden border border-border bg-surface relative"
              onMouseMove={(e) => {
                if (e.button === "left") {
                  if (!draggingPreview) {
                    draggingPreview = true;
                    dragStartY = e.position.y;
                    dragStartPos = effectiveCropPos();
                  } else {
                    const dy = e.position.y - dragStartY;
                    applyCropPosition(dragStartPos - dy / 90);
                  }
                } else {
                  draggingPreview = false;
                }
              }}
              onMouseUp={() => {
                draggingPreview = false;
              }}
              onMouseLeave={() => {
                draggingPreview = false;
              }}
            >
              <If when={resolvedCurrent().kind === "preset"}>
                <Image
                  src={
                    (
                      resolvedCurrent() as Extract<
                        ReturnType<typeof resolveCoverSource>,
                        { kind: "preset" }
                      >
                    ).asset
                  }
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    objectPosition: `50% ${Math.round(effectiveCropPos() * 100)}%`,
                  }}
                />
              </If>
              <If when={resolvedCurrent().kind === "image"}>
                <Image
                  src={
                    (
                      resolvedCurrent() as Extract<
                        ReturnType<typeof resolveCoverSource>,
                        { kind: "image" }
                      >
                    ).src
                  }
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    objectPosition: `50% ${Math.round(effectiveCropPos() * 100)}%`,
                  }}
                />
              </If>
            </View>

            <ToneSlider
              testID="cover-picker-position-slider"
              accessibilityLabel={chromeCopy().coverCropLabel}
              min={0}
              max={100}
              step={5}
              value={Math.round(effectiveCropPos() * 100)}
              valueLabel={`${Math.round(effectiveCropPos() * 100)}%`}
              onChange={(pct) => applyCropPosition(pct / 100)}
            />
          </View>
        </If>
      </View>
    </Popover>
  );
}
