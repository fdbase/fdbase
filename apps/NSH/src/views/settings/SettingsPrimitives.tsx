/**
 * SettingsPrimitives — ZCode-style unified right-canvas primitives aligned with Tone UI v1.3:
 * - `SettingsPageHeader`: 24px semibold title + right action slot (zero redundant page subtitle)
 * - `SettingsSectionHeading`: compact 12px group label + optional right accessory
 * - `SettingsGroupCard`: G² continuous-corner `rounded-[12px]` solid `bg-surface` container
 * - `SettingsRowIconBadge`: crisp 28x28 `rounded-[8px] bg-tint-field` icon badge
 * - `SettingsRow`: min-h-48px horizontal row (optional left icon + title, right control) or stacked body
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { G2, MOTION, resolveMotionStyle, ToneIcon, type ToneIconName } from "../../ui";

export interface SettingsPageHeaderProps {
  title: string;
  actions?: JSX.Element;
  testID?: string;
}

export function SettingsPageHeader(props: SettingsPageHeaderProps): JSX.Element {
  return (
    <View testID={props.testID} class="flex-row items-center justify-between gap-4 flex-wrap">
      <Text class="text-2xl font-semibold text-foreground">{props.title}</Text>
      <If when={Boolean(props.actions)}>
        <View class="flex-row items-center gap-2 shrink-0 flex-wrap">{props.actions}</View>
      </If>
    </View>
  );
}

export interface SettingsSubpageHeaderProps {
  backLabel: string;
  title: string;
  actions?: JSX.Element;
  backTestID?: string;
  testID?: string;
  onBack: () => void;
}

export function SettingsSubpageHeader(props: SettingsSubpageHeaderProps): JSX.Element {
  return (
    <View testID={props.testID} class="gap-1.5">
      <Button
        testID={props.backTestID}
        accessibilityLabel={props.backLabel}
        style={resolveMotionStyle(MOTION.hover)}
        onPress={props.onBack}
        class="self-start min-h-8 px-2 -ml-2 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
      >
        <ToneIcon name="arrow-left" size={14} class="tint-ink-secondary" />
        <Text class="text-sm font-medium text-ink-secondary">{props.backLabel}</Text>
      </Button>
      <View class="flex-row items-center justify-between gap-4 flex-wrap">
        <Text class="text-xl font-semibold text-foreground">{props.title}</Text>
        <If when={Boolean(props.actions)}>
          <View class="flex-row items-center gap-2 shrink-0 flex-wrap">{props.actions}</View>
        </If>
      </View>
    </View>
  );
}

export interface SettingsNavRowProps {
  title: string;
  icon: ToneIconName;
  summary?: string;
  badge?: JSX.Element;
  borderBottom?: boolean;
  testID?: string;
  onPress: () => void;
}

export function SettingsNavRow(props: SettingsNavRowProps): JSX.Element {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.title}
      style={resolveMotionStyle(MOTION.hover)}
      onPress={props.onPress}
      class={`min-h-[50px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field ${
        props.borderBottom ? "border-b border-border" : ""
      }`}
    >
      <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
        <SettingsRowIconBadge name={props.icon} />
        <Text class="text-base font-medium text-foreground truncate">{props.title}</Text>
      </View>
      <View class="flex-row items-center gap-2 shrink-0">
        <If when={Boolean(props.badge)}>{props.badge}</If>
        <If when={Boolean(props.summary)}>
          <Text class="text-sm text-ink-tertiary tabular-nums">{props.summary}</Text>
        </If>
        <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary shrink-0" />
      </View>
    </Button>
  );
}

export interface SettingsSectionHeadingProps {
  title: string;
  accessory?: JSX.Element;
  testID?: string;
}

export function SettingsSectionHeading(props: SettingsSectionHeadingProps): JSX.Element {
  return (
    <View testID={props.testID} class="flex-row items-center justify-between gap-3 px-1">
      <Text class="text-sm font-medium text-ink-secondary">{props.title}</Text>
      <If when={Boolean(props.accessory)}>
        <View class="flex-row items-center gap-1.5 shrink-0">{props.accessory}</View>
      </If>
    </View>
  );
}

export interface SettingsGroupCardProps {
  highlighted?: boolean;
  testID?: string;
  class?: string;
  children?: JSX.Element;
}

export function SettingsGroupCard(props: SettingsGroupCardProps): JSX.Element {
  return (
    <View
      style={G2}
      testID={props.testID}
      class={`rounded-[12px] bg-surface overflow-hidden ${props.highlighted ? "outline-2 outline-ring " : ""}${props.class ?? ""}`}
    >
      {props.children}
    </View>
  );
}

export interface SettingsRowIconBadgeProps {
  name: ToneIconName;
  size?: number;
  class?: string;
}

export function SettingsRowIconBadge(props: SettingsRowIconBadgeProps): JSX.Element {
  return (
    <View
      style={G2}
      class={`w-7 h-7 rounded-[8px] bg-tint-field items-center justify-center shrink-0 ${props.class ?? ""}`}
    >
      <ToneIcon name={props.name} size={props.size ?? 14} class="tint-ink-secondary" />
    </View>
  );
}

export interface SettingsRowProps {
  title: string;
  icon?: ToneIconName;
  control?: JSX.Element;
  borderBottom?: boolean;
  testID?: string;
  children?: JSX.Element;
}

export function SettingsRow(props: SettingsRowProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      class={`min-h-[48px] px-4 py-3 ${props.borderBottom ? "border-b border-border " : ""}gap-2.5`}
    >
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <If when={Boolean(props.icon)}>
            <SettingsRowIconBadge name={props.icon!} />
          </If>
          <Text class="text-base font-medium text-foreground flex-1 min-w-0">{props.title}</Text>
        </View>
        <If when={Boolean(props.control)}>
          <View class="shrink-0 flex-row items-center gap-2">{props.control}</View>
        </If>
      </View>
      <If when={Boolean(props.children)}>
        <View class="gap-2.5">{props.children}</View>
      </If>
    </View>
  );
}
