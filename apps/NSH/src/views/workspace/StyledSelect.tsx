/**
 * StyledSelect — Tone UI-styled wrapper around unstyled `nsh/base` Select.
 * Uses true Apple G² continuous curvature (`G2` / `MOTION.*`) and concentric popup radii (12px outer, 4px pad -> 8px item).
 */
import { type JSX, Text, View } from "nsh";
import { Select, type SelectItem } from "nsh/base";
import { t } from "../../lib/i18n";
import { G2, MOTION, ToneIcon } from "../../ui";

export interface StyledSelectProps {
  items: SelectItem[];
  value?: string | null;
  placeholder?: string;
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
  onChange?: (value: string | null) => void;
}

export function StyledSelect(props: StyledSelectProps): JSX.Element {
  const currentTitle = () => {
    const val = props.value;
    if (val !== null && val !== undefined) {
      const found = props.items.find((item) => item.value === val);
      if (found) return found.title;
    }
    return props.placeholder ?? t("common.selectPlaceholder");
  };

  return (
    <Select
      items={props.items}
      value={props.value}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      class={props.class}
      popupStyle={MOTION.popover}
      popupStartingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupEndingClass="opacity-0 scale-[0.97] -translate-y-1"
      popupClass="rounded-[12px] bg-panel border border-outline shadow-tone-m p-1 min-w-[160px]"
      listClass="gap-0.5"
      itemStyle={G2}
      itemClass="rounded-[8px] px-2.5 py-1.5 text-base text-foreground hover:bg-tint-field selected:bg-tint-strong"
      trigger={
        <View
          style={MOTION.press}
          class="h-9 px-2.5 rounded-[8px] bg-tint-field border border-border flex-row items-center justify-between gap-2 hover:bg-tint-strong"
        >
          <Text class="text-base text-foreground truncate flex-1">{currentTitle()}</Text>
          <ToneIcon name="chevron-down" size={12} class="tint-ink-tertiary" />
        </View>
      }
      onChange={({ value }) => props.onChange?.(value)}
    />
  );
}
