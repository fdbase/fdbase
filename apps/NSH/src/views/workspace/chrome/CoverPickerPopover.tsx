/**
 * CoverPickerPopover — Notion-grade 3-tab cover selector:
 * 1. Curated Gallery (6 Nano Banana minimalist widescreen art covers)
 * 2. Restrained Gradients (8 Tone-UI-aligned CSS `linear-gradient(...)` covers)
 * 3. Upload / Link (local image picker via `FileDialog.openFile` + URL input)
 */
import { Image, type JSX, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { apiClient } from "../../../lib/api";
import { activeSpaceId } from "../../../lib/store";
import { G2, MOTION, ToneButton, ToneInput } from "../../../ui";
import { chromeCopy } from "./chromeI18n";
import {
  COVER_GRADIENT_PRESETS,
  COVER_IMAGE_PRESETS,
  normalizeCustomCoverUrl,
  pickRandomCover,
} from "./coverPresets";

export interface CoverPickerPopoverProps {
  open: boolean;
  currentCoverUrl?: string | null;
  trigger: JSX.Element;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  onOpenChange: (open: boolean) => void;
  onSelectCover: (coverUrl: string | null, coverPosition?: number) => void;
}

export function CoverPickerPopover(props: CoverPickerPopoverProps): JSX.Element {
  const activeTab = signal<"gallery" | "gradient" | "custom">("gallery");
  const customUrlRaw = signal<string>("");
  const customUrlError = signal<string | null>(null);

  const selectAndClose = (url: string | null, pos?: number) => {
    props.onSelectCover(url, pos);
    props.onOpenChange(false);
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
    `px-2 py-1 rounded-[6px] focus-visible:outline-2 focus-visible:outline-ring ${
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
      popupClass="w-[412px] rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden flex-col"
      onOpenChange={({ open }) => {
        if (!open) customUrlError.set(null);
        props.onOpenChange(open);
      }}
      trigger={props.trigger}
    >
      <View testID="cover-picker-popover" class="flex-col">
        {/* Top Tab Bar + Random / Remove */}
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
                class={`text-xs ${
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
                class={`text-xs ${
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
                class={`text-xs ${
                  activeTab() === "custom" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().coverTabCustom}
              </Text>
            </Button>
          </View>

          <View class="flex-row items-center gap-1">
            <Button
              testID="cover-picker-random-btn"
              style={MOTION.press}
              class="px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97]"
              onPress={() => selectAndClose(pickRandomCover(props.currentCoverUrl, "gallery"), 0.5)}
            >
              <Text class="text-xs text-ink-secondary">{chromeCopy().coverRandomBtn}</Text>
            </Button>

            <If when={Boolean(props.currentCoverUrl)}>
              <Button
                testID="cover-picker-remove-btn"
                style={MOTION.press}
                class="px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97]"
                onPress={() => selectAndClose(null, 0.5)}
              >
                <Text class="text-xs text-ink-secondary">{chromeCopy().coverRemoveBtn}</Text>
              </Button>
            </If>
          </View>
        </View>

        {/* Tab 1: 6 Nano Banana Art Gallery Covers */}
        <If when={activeTab() === "gallery"}>
          <View class="p-3 flex-row flex-wrap gap-2.5" testID="cover-picker-gallery-grid">
            <Each of={COVER_IMAGE_PRESETS} key={(preset) => preset.id}>
              {(preset) => {
                const isSelected = () => props.currentCoverUrl === preset().id;
                return (
                  <Button
                    testID={`cover-preset-${preset().slug}`}
                    accessibilityLabel={chromeCopy()[preset().labelKey]}
                    selected={isSelected()}
                    style={{ ...G2, ...MOTION.press }}
                    class={`w-[122px] rounded-[8px] overflow-hidden flex-col items-start active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring border ${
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
                    <View class="w-full px-2 py-1 bg-surface">
                      <Text class="text-xs text-foreground truncate">
                        {chromeCopy()[preset().labelKey]}
                      </Text>
                    </View>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Tab 2: 8 Restrained CSS Gradients */}
        <If when={activeTab() === "gradient"}>
          <View class="p-3 flex-row flex-wrap gap-2" testID="cover-picker-gradient-grid">
            <Each of={COVER_GRADIENT_PRESETS} key={(grad) => grad.id}>
              {(grad) => {
                const isSelected = () => props.currentCoverUrl === grad().id;
                return (
                  <Button
                    testID={`cover-gradient-${grad().slug}`}
                    accessibilityLabel={chromeCopy()[grad().labelKey]}
                    selected={isSelected()}
                    style={{ ...G2, ...MOTION.press }}
                    class={`w-[91px] rounded-[8px] overflow-hidden flex-col items-start active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-ring border ${
                      isSelected() ? "border-foreground" : "border-border hover:border-outline"
                    }`}
                    onPress={() => selectAndClose(grad().id, 0.5)}
                  >
                    <View
                      style={{ backgroundImage: grad().css }}
                      class="w-full h-[52px]"
                    />
                    <View class="w-full px-2 py-1 bg-surface">
                      <Text class="text-xs text-foreground truncate">
                        {chromeCopy()[grad().labelKey]}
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
            <Text class="text-xs text-ink-tertiary">{chromeCopy().coverUploadHint}</Text>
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
      </View>
    </Popover>
  );
}
