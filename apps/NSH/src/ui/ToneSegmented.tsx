/**
 * ToneSegmented — Unified macOS 120fps sliding-thumb segmented control built on `nsh/base` Tabs.
 * The active thumb travels natively via GPUI `spring_move` (zero JS layout thrash, honors Reduce Motion).
 * Strictly top-aligned (`items-start` / fixed track height) with zero layout shift on tab switch.
 */
import { type JSX, Text } from "nsh";
import { Tab, Tabs } from "nsh/base";
import { G2, MOTION, resolveMotionStyle } from "./motion";

export interface ToneSegmentedItem<T extends string = string> {
  value: T;
  label: string;
  testID?: string;
  disabled?: boolean;
}

export interface ToneSegmentedProps<T extends string = string> {
  items: readonly ToneSegmentedItem<T>[];
  value: () => T;
  onChange: (value: T) => void;
  size?: "md" | "sm";
  accessibilityLabel?: string;
  testID?: string;
  class?: string;
}

export function ToneSegmented<T extends string = string>(
  props: ToneSegmentedProps<T>,
): JSX.Element {
  const size = () => props.size ?? "md";
  const isCompact = () => size() === "sm";
  const containerWidth = () => (isCompact() ? "w-full" : "self-start");
  const tabPad = () => (isCompact() ? "min-h-7 px-2 py-0.5 flex-1 min-w-0" : "min-h-7 px-3 py-0.5");
  const textSize = () => (isCompact() ? "text-sm" : "text-base");

  return (
    <Tabs
      orientation="horizontal"
      accessibilityLabel={props.accessibilityLabel}
      testID={props.testID}
      style={G2}
      indicatorStyle={G2}
      indicatorClass="inset-y-0.5 rounded-sm bg-panel shadow-tone-s"
      class={`flex-row items-center bg-tint-group p-0.5 rounded-md ${containerWidth()} ${props.class ?? ""}`}
    >
      <Each of={props.items} key={(item) => item.value}>
        {(item) => {
          const isSelected = () => props.value() === item().value;
          return (
            <Tab
              selected={isSelected()}
              disabled={item().disabled}
              testID={item().testID}
              onPress={() => {
                if (!item().disabled) props.onChange(item().value);
              }}
              style={resolveMotionStyle(MOTION.hover)}
              class={`flex-row items-center justify-center rounded-sm select-none overflow-hidden ${tabPad()} focus-visible:outline-2 focus-visible:outline-ring`}
            >
              <Text
                style={{ numberOfLines: 1 }}
                class={`line-clamp-1 truncate text-center ${textSize()} ${
                  isSelected()
                    ? "font-medium text-foreground"
                    : "font-normal text-ink-secondary hover:text-foreground"
                }`}
              >
                {item().label}
              </Text>
            </Tab>
          );
        }}
      </Each>
    </Tabs>
  );
}
