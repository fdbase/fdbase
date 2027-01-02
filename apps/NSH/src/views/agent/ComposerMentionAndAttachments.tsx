/**
 * Grouped `@mention` floating popover & rich attachment chips strip extracted from
 * `ZCodeComposer.tsx` to keep composer modules lean (`<= 260L`).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { FileTypeIcon, MOTION, resolveMotionStyle, ToneIcon } from "../../ui";
import type { ComposerAttachment } from "./composerAttachments";
import {
  type ComposerMentionOption,
  formatAttachmentSize,
  resolveAttachmentIconName,
  resolveMentionIconName,
} from "./composerHelpers";
import { AGENT_MOTION, G2 } from "./motionPresets";

export interface ComposerGroupedMentionPopoverProps {
  testIDPrefix: string;
  isZh: boolean;
  showGroupHeaders: boolean;
  botOptions: readonly ComposerMentionOption[];
  workspaceOptions: readonly ComposerMentionOption[];
  activeIdx: number;
  onSelect: (opt: ComposerMentionOption) => void;
}

export function ComposerGroupedMentionPopover(
  props: ComposerGroupedMentionPopoverProps,
): JSX.Element {
  return (
    <View class="items-center px-5 pb-1.5">
      <View
        testID={`${props.testIDPrefix}-mention-picker`}
        style={AGENT_MOTION.popover}
        class="w-full max-w-[780px] max-h-[240px] rounded-[14px] bg-panel border border-outline shadow-tone-m p-1.5 gap-0.5"
      >
        <Scroll class="max-h-[260px]" contentClass="gap-0.5">
          <If when={props.botOptions.length > 0}>
            <View class="gap-0.5">
              <If when={props.showGroupHeaders}>
                <View class="px-2.5 pt-1 pb-0.5">
                  <Text
                    testID={`${props.testIDPrefix}-mention-group-bot`}
                    class="text-xs font-medium text-ink-tertiary"
                  >
                    {props.isZh ? "AI 同事" : "Bots"}
                  </Text>
                </View>
              </If>
              <Each of={[...props.botOptions]} key={(m) => `bot:${m.slug}:${m.testID}`}>
                {(opt, idx) => (
                  <Button
                    testID={opt().testID}
                    style={AGENT_MOTION.hover}
                    selected={props.activeIdx === idx()}
                    onPress={() => props.onSelect(opt())}
                    class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                      props.activeIdx === idx()
                        ? "bg-tint-strong"
                        : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <View class="flex-row items-center gap-2 flex-1 min-w-0">
                      <If when={props.showGroupHeaders}>
                        <ToneIcon
                          name={resolveMentionIconName(opt())}
                          size={13}
                          class="tint-ink-secondary shrink-0"
                        />
                      </If>
                      <Text class="text-base font-medium text-foreground truncate">
                        {opt().label}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary shrink-0">
                      {opt().subtitle ?? `@${opt().slug}`}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>

          <If when={props.workspaceOptions.length > 0}>
            <View
              class={
                props.botOptions.length > 0
                  ? "pt-1 mt-0.5 border-t border-border gap-0.5"
                  : "gap-0.5"
              }
            >
              <View class="px-2.5 pt-1 pb-0.5">
                <Text
                  testID={`${props.testIDPrefix}-mention-group-workspace`}
                  class="text-xs font-medium text-ink-tertiary"
                >
                  {props.isZh ? "工作区资源" : "Workspace"}
                </Text>
              </View>
              <Each of={[...props.workspaceOptions]} key={(m) => `ws:${m.slug}:${m.testID}`}>
                {(opt, idx) => {
                  const globalIdx = () => props.botOptions.length + idx();
                  return (
                    <Button
                      testID={opt().testID}
                      style={AGENT_MOTION.hover}
                      selected={props.activeIdx === globalIdx()}
                      onPress={() => props.onSelect(opt())}
                      class={`px-3 py-1.5 rounded-[8px] flex-row items-center justify-between gap-2 ${
                        props.activeIdx === globalIdx()
                          ? "bg-tint-strong"
                          : "bg-transparent hover:bg-tint-field"
                      }`}
                    >
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <ToneIcon
                          name={resolveMentionIconName(opt())}
                          size={13}
                          class="tint-ink-secondary shrink-0"
                        />
                        <Text class="text-base font-medium text-foreground truncate">
                          {opt().label}
                        </Text>
                      </View>
                      <Text class="text-xs text-ink-tertiary shrink-0 truncate max-w-[200px]">
                        {opt().subtitle ?? opt().insertText ?? `@${opt().slug}`}
                      </Text>
                    </Button>
                  );
                }}
              </Each>
            </View>
          </If>
        </Scroll>
      </View>
    </View>
  );
}

export interface ComposerAttachmentChipsStripProps {
  testIDPrefix: string;
  isZh: boolean;
  attachments: ReadonlyArray<ComposerAttachment & { rawKind?: string }>;
  onRetry?: (id: string) => void;
  onRemove: (id: string) => void;
}

export function ComposerAttachmentChipsStrip(
  props: ComposerAttachmentChipsStripProps,
): JSX.Element {
  return (
    <If when={props.attachments.length > 0}>
      <View
        testID={`${props.testIDPrefix}-attachments-strip`}
        class="flex-row flex-wrap items-center gap-1.5"
      >
        <Each of={[...props.attachments]} key={(a) => a.id}>
          {(att) => {
            const sizeText = () => formatAttachmentSize(att().sizeBytes);
            const isErr = () => att().status === "error";
            const isUploading = () => att().status === "uploading";
            return (
              <View
                testID={`${props.testIDPrefix}-attachment-${att().id}`}
                style={G2}
                class={`px-2.5 py-1 rounded-[10px] flex-row items-center gap-1.5 ${
                  isErr() ? "bg-tint-strong" : "bg-tint-field"
                }`}
              >
                <If
                  when={!isErr()}
                  else={<ToneIcon name="alert-circle" size={13} class="tint-destructive shrink-0" />}
                >
                  <FileTypeIcon
                    name={resolveAttachmentIconName({
                      id: att().id,
                      name: att().name,
                      kind: att().rawKind ?? att().kind,
                    })}
                    size={14}
                  />
                </If>
                <Text class="text-xs text-foreground truncate max-w-[160px]">{att().name}</Text>
                <If when={Boolean(sizeText())}>
                  <Text class="text-xs text-ink-tertiary tabular-nums shrink-0">{sizeText()}</Text>
                </If>
                <If when={isUploading()}>
                  <Text class="text-xs text-ink-secondary shrink-0">
                    {props.isZh ? "上传中…" : "Uploading…"}
                  </Text>
                </If>
                <If when={isErr() && Boolean(props.onRetry)}>
                  <Button
                    testID={`${props.testIDPrefix}-att-retry-${att().id}`}
                    accessibilityLabel={t("common.retry")}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() => props.onRetry?.(att().id)}
                    class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                  >
                    <ToneIcon name="refresh-cw" size={10} class="tint-cobalt" />
                  </Button>
                </If>
                <Button
                  testID={`${props.testIDPrefix}-attachment-remove-${att().id}`}
                  accessibilityLabel={t("common.remove")}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => props.onRemove(att().id)}
                  class="w-4 h-4 rounded-full items-center justify-center hover:bg-tint-strong shrink-0"
                >
                  <ToneIcon name="x" size={10} class="tint-ink-secondary" />
                </Button>
              </View>
            );
          }}
        </Each>
      </View>
    </If>
  );
}
