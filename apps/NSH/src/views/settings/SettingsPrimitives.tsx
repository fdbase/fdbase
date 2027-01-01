/**
 * SettingsPrimitives — ZCode-style unified right-canvas primitives aligned with Tone UI v1.3:
 * - `SettingsPageHeader`: 24px semibold title + optional 1-line subtitle + right action slot
 * - `SettingsSectionHeading`: compact 12px group label + optional right accessory
 * - `SettingsGroupCard`: G² continuous-corner `rounded-[12px]` solid `bg-surface` container
 * - `SettingsRow`: min-h-54px horizontal row (left title/description, right control) or stacked body
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`).
 */
import { type JSX, Text, View } from "nsh";
import { G2 } from "../../ui";

export interface SettingsPageHeaderProps {
  title: string;
  subtitle?: string;
  actions?: JSX.Element;
  testID?: string;
}

export function SettingsPageHeader(props: SettingsPageHeaderProps): JSX.Element {
  return (
    <View testID={props.testID} class="flex-row items-start justify-between gap-4 flex-wrap">
      <View class="flex-1 min-w-0 gap-1">
        <Text class="text-2xl font-semibold text-foreground">{props.title}</Text>
        <If when={Boolean(props.subtitle)}>
          <Text class="text-[13px] text-ink-secondary">{props.subtitle ?? ""}</Text>
        </If>
      </View>
      <If when={Boolean(props.actions)}>
        <View class="flex-row items-center gap-2 shrink-0 flex-wrap">{props.actions}</View>
      </If>
    </View>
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
      <Text class="text-xs font-medium text-ink-tertiary">{props.title}</Text>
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

export interface SettingsRowProps {
  title: string;
  description?: string;
  control?: JSX.Element;
  borderBottom?: boolean;
  testID?: string;
  children?: JSX.Element;
}

export function SettingsRow(props: SettingsRowProps): JSX.Element {
  return (
    <View
      testID={props.testID}
      class={`min-h-[54px] px-4 py-3 ${props.borderBottom ? "border-b border-border " : ""}gap-2.5`}
    >
      <View class="flex-row items-center justify-between gap-4">
        <View class="flex-1 min-w-0 gap-0.5">
          <Text class="text-sm font-medium text-foreground">{props.title}</Text>
          <If when={Boolean(props.description)}>
            <Text class="text-xs text-ink-secondary">{props.description ?? ""}</Text>
          </If>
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
