/**
 * ProviderDetailHeader — Compact header bar for `ProviderDetailView`:
 * Brand logo + inline-editable name + default badge on the left;
 * inference test icon + enable switch + `···` overflow menu (export / clone / delete) on the right.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { ProviderKind, ProviderSummary } from "../../lib/types";
import {
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  TonePopover,
  TonePopoverContent,
  ToneSwitch,
} from "../../ui";
import { studioText } from "./providerTemplates";

export interface ProviderDetailHeaderProps {
  provider: ProviderSummary;
  name: () => string;
  baseUrl: () => string;
  kind: () => ProviderKind;
  defaultModel: () => string;
  modelCount: () => number;
  isDefault: () => boolean;
  renaming: () => boolean;
  testing: () => boolean;
  readOnly?: boolean;
  onNameChange: (v: string) => void;
  onSetRenaming: (v: boolean) => void;
  onTestDefault: () => void;
  onToggleEnabled: (checked: boolean) => void;
  onCopyConfig: () => void;
  onRequestClone: () => void;
  onRequestDelete: () => void;
}

export function ProviderDetailHeader(props: ProviderDetailHeaderProps): JSX.Element {
  const actionsOpen = signal(false);
  const isReadOnly = () => Boolean(props.readOnly);
  const kindLabel = (k: ProviderKind) => t(`settings.providers.kind.${k}` as MessageKey);

  return (
    <View class="px-4 py-3.5 border-b border-border flex-row items-center justify-between gap-3">
      <View class="flex-row items-center gap-3 flex-1 min-w-0">
        <ProviderBrandIcon
          name={props.name()}
          baseUrl={props.baseUrl()}
          kind={props.kind()}
          modelId={props.defaultModel()}
          size={36}
        />
        <View class="flex-1 min-w-0 gap-0.5">
          <If
            when={props.renaming() && !isReadOnly()}
            else={
              <View class="flex-row items-center gap-1.5 min-w-0">
                <Button
                  testID="provider-detail-rename-btn"
                  accessibilityLabel={t("settings.providers.nameLabel")}
                  onPress={() => {
                    if (!isReadOnly()) props.onSetRenaming(true);
                  }}
                  class="flex-row items-center gap-1.5 rounded-sm px-1 -ml-1 py-0.5 hover:bg-tint-field max-w-full"
                >
                  <Text class="text-base font-semibold text-foreground truncate">
                    {props.name() || props.provider.name}
                  </Text>
                  <If when={!isReadOnly()}>
                    <ToneIcon name="pencil" size={12} class="tint-ink-tertiary shrink-0" />
                  </If>
                </Button>
                <If when={props.isDefault()}>
                  <ToneBadge label={t("settings.providers.defaultBadge")} tone="accent" />
                </If>
              </View>
            }
          >
            <ToneInput
              value={props.name()}
              testID="provider-form-name"
              onChange={props.onNameChange}
              onSubmit={() => props.onSetRenaming(false)}
            />
          </If>
          <Text class="text-sm text-ink-tertiary truncate tabular-nums">
            {`${kindLabel(props.kind())} · ${studioText("modelCount", { count: props.modelCount() })}`}
          </Text>
        </View>
      </View>

      <View class="flex-row items-center gap-1.5 shrink-0">
        <ToneButton
          variant="ghost"
          size="icon"
          busy={props.testing()}
          accessibilityLabel={t("settings.providers.testInference")}
          tooltip={t("settings.providers.testInference")}
          testID={`provider-test-inf-${props.provider.id}`}
          onPress={props.onTestDefault}
        >
          <ToneIcon name="zap" size={14} class="tint-ink-secondary" />
        </ToneButton>
        <If when={!isReadOnly()}>
          <ToneSwitch
            size="sm"
            checked={props.provider.enabled}
            accessibilityLabel={props.provider.name}
            testID={`provider-detail-switch-${props.provider.id}`}
            onChange={props.onToggleEnabled}
          />
        </If>
        <TonePopover
          open={actionsOpen()}
          onOpenChange={({ open }) => actionsOpen.set(open)}
          placement="bottom"
          align="end"
          accessibilityLabel={studioText("moreTools")}
          trigger={
            <Button
              testID="provider-detail-more-btn"
              accessibilityLabel={studioText("moreTools")}
              style={resolveMotionStyle(MOTION.press)}
              class="w-8 h-8 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.97]"
            >
              <ToneIcon name="more-horizontal" size={15} class="tint-ink-secondary" />
            </Button>
          }
        >
          <TonePopoverContent class="w-[172px]">
            <Button
              testID="provider-detail-export-btn"
              onPress={() => {
                actionsOpen.set(false);
                props.onCopyConfig();
              }}
              class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
            >
              <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
              <Text class="text-base text-foreground">{t("settings.import.exportTemplate")}</Text>
            </Button>
            <If when={!isReadOnly()}>
              <Button
                testID={`provider-clone-${props.provider.id}`}
                onPress={() => {
                  actionsOpen.set(false);
                  props.onRequestClone();
                }}
                class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
              >
                <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
                <Text class="text-base text-foreground">{t("settings.providers.clone")}</Text>
              </Button>
              <Button
                testID={`provider-detail-delete-${props.provider.id}`}
                onPress={() => {
                  actionsOpen.set(false);
                  props.onRequestDelete();
                }}
                class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
              >
                <ToneIcon name="trash-2" size={13} class="tint-destructive" />
                <Text class="text-base text-destructive">{t("settings.providers.delete")}</Text>
              </Button>
            </If>
          </TonePopoverContent>
        </TonePopover>
      </View>
    </View>
  );
}
