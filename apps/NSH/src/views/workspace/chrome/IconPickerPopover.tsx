/**
 * IconPickerPopover — Pure monochrome linear ToneIcon picker for Workspace pages & tables.
 * Organized by 5 semantic categories with CJK IME-guarded search, Random (monochrome ToneIconName), and Remove.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { resolvedLocale } from "../../../lib/i18n";
import { G2, MOTION, ToneIcon, type ToneIconName, ToneInput } from "../../../ui";
import { isToneIconName } from "../../../ui/ToneIcon";
import { chromeCopy } from "./chromeI18n";
import {
  CATALOG_ICON_NAMES,
  ICON_CATALOG,
  type IconCatalogItem,
  type IconCategoryId,
} from "./iconCatalog";

export const MONO_ICON_NAMES: readonly ToneIconName[] = CATALOG_ICON_NAMES;

const ALL_CATALOG_ITEMS: readonly IconCatalogItem[] = ICON_CATALOG.flatMap((c) => c.items);

export function parseToneIconName(icon: string | null | undefined): ToneIconName | null {
  if (!icon) return null;
  const trimmed = icon.trim();
  if (!trimmed) return null;
  const name = trimmed.startsWith("tone:")
    ? trimmed.slice(5)
    : trimmed.startsWith("icon:")
      ? trimmed.slice(5)
      : trimmed;
  return isToneIconName(name) ? name : null;
}

export function pickRandomIcon(current?: string | null): ToneIconName {
  const currentName = parseToneIconName(current);
  const candidates = MONO_ICON_NAMES.filter((name) => name !== currentName);
  const pool = candidates.length > 0 ? candidates : MONO_ICON_NAMES;
  return pool[Math.floor(Math.random() * pool.length)] ?? "file-text";
}

/**
 * Renders a monochrome `ToneIcon` for any valid `ToneIconName` (or legacy `tone:<name>` / `icon:<name>`).
 * Gracefully falls back to `<ToneIcon name="file-text" />` for legacy non-icon values without rendering Emoji.
 */
export function ChromeIconView(props: {
  icon: string | null | undefined;
  size?: number;
  class?: string;
}): JSX.Element {
  const sz = () => props.size ?? 16;
  const toneName = (): ToneIconName => parseToneIconName(props.icon) ?? "file-text";

  return (
    <ToneIcon
      name={toneName()}
      size={sz()}
      class={`tint-foreground ${props.class ?? ""}`}
    />
  );
}

export interface IconPickerPopoverProps {
  open: boolean;
  currentIcon?: string | null;
  trigger: JSX.Element;
  placement?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  onOpenChange: (open: boolean) => void;
  onSelect: (icon: string | null) => void;
}

export function IconPickerPopover(props: IconPickerPopoverProps): JSX.Element {
  const activeCategory = signal<IconCategoryId>("documents");
  const filterInput = signal<string>("");
  const filterQuery = signal<string>("");

  const isEn = () => resolvedLocale() === "en";

  const visibleItems = computed<readonly IconCatalogItem[]>(() => {
    const q = filterQuery().trim().toLowerCase();
    if (q) {
      return ALL_CATALOG_ITEMS.filter(
        (item) =>
          item.id.toLowerCase().includes(q) || item.keywords.toLowerCase().includes(q),
      );
    }
    const category =
      ICON_CATALOG.find((cat) => cat.id === activeCategory()) ?? ICON_CATALOG[0];
    return category ? category.items : [];
  });

  const selectedName = computed(() => parseToneIconName(props.currentIcon));

  const handlePick = (next: string | null) => {
    props.onSelect(next);
    props.onOpenChange(false);
  };

  return (
    <Popover
      open={props.open}
      placement={props.placement ?? "bottom"}
      align={props.align ?? "start"}
      offset={6}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupClass="w-[324px] rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden flex-col"
      onOpenChange={({ open }) => {
        if (!open) {
          filterInput.set("");
          filterQuery.set("");
        }
        props.onOpenChange(open);
      }}
      trigger={props.trigger}
    >
      <View testID="icon-picker-popover" class="flex-col">
        {/* Top Row: 5 Category Tabs + Random / Remove */}
        <View class="px-2.5 pt-2 pb-1.5 border-b border-border flex-row items-center justify-between gap-1.5">
          <View class="flex-row items-center gap-0.5 flex-wrap">
            <Each of={ICON_CATALOG} key={(cat) => cat.id}>
              {(cat) => {
                const isActive = () =>
                  filterQuery().trim().length === 0 && activeCategory() === cat().id;
                return (
                  <Button
                    testID={`icon-picker-cat-${cat().id}`}
                    selected={isActive()}
                    style={MOTION.hover}
                    class={`min-h-7 px-2 py-1 rounded-[6px] items-center justify-center ${
                      isActive() ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                    onPress={() => {
                      activeCategory.set(cat().id);
                      if (filterInput().length > 0 || filterQuery().length > 0) {
                        filterInput.set("");
                        filterQuery.set("");
                      }
                    }}
                  >
                    <Text
                      class={`text-sm ${
                        isActive() ? "font-medium text-foreground" : "text-ink-secondary"
                      }`}
                    >
                      {isEn() ? cat().labelEn : cat().labelZh}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="icon-picker-random-btn"
              style={MOTION.press}
              class="min-h-7 px-2 py-1 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.97]"
              onPress={() => handlePick(pickRandomIcon(props.currentIcon))}
            >
              <Text class="text-sm text-ink-secondary">{chromeCopy().iconRandomBtn}</Text>
            </Button>
            <If when={Boolean(props.currentIcon)}>
              <Button
                testID="icon-picker-remove-btn"
                style={MOTION.press}
                class="min-h-7 px-2 py-1 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.97]"
                onPress={() => handlePick(null)}
              >
                <Text class="text-sm text-ink-secondary">{chromeCopy().iconRemoveBtn}</Text>
              </Button>
            </If>
          </View>
        </View>

        {/* Search Input with CJK IME Composition Guard */}
        <View class="px-2.5 pt-2 pb-1">
          <ToneInput
            value={filterInput()}
            placeholder={chromeCopy().iconFilterPlaceholder}
            testID="icon-picker-filter-input"
            prefix={<ToneIcon name="search" size={14} class="tint-ink-tertiary" />}
            onChange={(v) => filterInput.set(v)}
            onCommittedChange={(v) => filterQuery.set(v)}
          />
        </View>

        {/* Monochrome Linear Icon Grid */}
        <Scroll class="max-h-[228px]" contentClass="px-2.5 py-2">
          <If
            when={visibleItems().length > 0}
            else={
              <View class="py-6 items-center justify-center">
                <Text class="text-sm text-ink-tertiary">
                  {isEn() ? "No matching icons" : "未找到匹配图标"}
                </Text>
              </View>
            }
          >
            <View class="flex-row flex-wrap gap-1.5" testID="icon-picker-mono-grid">
              <Each of={visibleItems()} key={(item) => item.id}>
                {(item) => {
                  const isSelected = () => selectedName() === item().id;
                  return (
                    <Button
                      testID={`icon-picker-mono-${item().id}`}
                      accessibilityLabel={item().id}
                      selected={isSelected()}
                      style={{ ...G2, ...MOTION.press }}
                      class={`h-9 w-9 rounded-[8px] items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                        isSelected() ? "bg-tint-strong border border-outline" : "hover:bg-tint-field"
                      }`}
                      onPress={() => handlePick(item().id)}
                    >
                      <ToneIcon name={item().id} size={18} class="tint-foreground" />
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </Popover>
  );
}
