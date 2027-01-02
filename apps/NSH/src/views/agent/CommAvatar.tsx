/**
 * CommAvatar & CommChannelGlyph — Implicit zero-text-tag visual language (ADR-0012 §3):
 * human rounded-rect, AI pure circle (+ monochrome breath while streaming), group 3x3 collage,
 * topic `--field` `#`, external 11px `--tertiary` wireframe channel icon (blank for native).
 */
import { createMotion, effect, type JSX, reduceMotion, Text, View } from "nsh";
import type { CommConversationItem, CommIdentityKind, CommProtocol, MessageVisibility } from "../../lib/api/commApi";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneIcon, ToneTooltip } from "../../ui";
import { createTtftBreathSpec } from "./motionPresets";

export type CommAvatarVariant = "human" | "agent" | "group" | "topic";

export function resolveConversationAvatarVariant(conv: CommConversationItem): CommAvatarVariant {
  if (conv.space_kind === "topic") return "topic";
  if (conv.space_kind === "group") return "group";
  if (conv.conversation_kind === "supervisor" || conv.conversation_kind === "worker" || Boolean(conv.bot_id)) return "agent";
  return "human";
}

export const resolveIdentityAvatarVariant = (kind: CommIdentityKind): CommAvatarVariant =>
  kind === "agent" ? "agent" : "human";

export const isInternalOnlyVisibility = (visibility?: MessageVisibility | string | null): boolean =>
  visibility === "internal_only";

export const initialMonogram = (label: string): string =>
  Array.from(label.trim())[0]?.toUpperCase() ?? "?";

const NINE_CELLS = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;

export function CommAvatar(props: { variant: CommAvatarVariant; label: string; size?: "sm" | "md" | "lg" | "xl"; breathing?: boolean; testID?: string }): JSX.Element {
  const breath = createMotion();
  effect(() => {
    if (props.variant === "agent" && Boolean(props.breathing) && windowActive() && !reduceMotion()) {
      void breath.play(createTtftBreathSpec(1500));
    } else {
      breath.stop();
    }
  });
  const box = () => (props.size === "xl" ? "w-16 h-16" : props.size === "lg" ? "w-10 h-10" : props.size === "md" ? "w-8 h-8" : "w-6 h-6");
  const iconSz = () => (props.size === "xl" ? 24 : props.size === "lg" ? 18 : props.size === "md" ? 14 : 12);
  const txt = () => (props.size === "xl" ? "text-2xl" : props.size === "lg" ? "text-base" : props.size === "md" ? "text-sm" : "text-xs");
  const cell = () => (props.size === "xl" ? "w-[17px] h-[17px] rounded-[2px]" : props.size === "lg" ? "w-[10px] h-[10px] rounded-[2px]" : "w-[5px] h-[5px] rounded-[1px]");

  return (
    <If
      when={props.variant === "topic"}
      else={
        <If
          when={props.variant === "group"}
          else={
            <View
              testID={props.testID}
              style={props.variant === "agent" && props.breathing ? breath.style : undefined}
              class={`${box()} shrink-0 items-center justify-center bg-tint-field ${props.variant === "agent" ? "rounded-full" : "rounded-sm"}`}
            >
              <Text class={`${txt()} text-ink-secondary`}>{initialMonogram(props.label)}</Text>
            </View>
          }
        >
          <View testID={props.testID} class={`${box()} shrink-0 rounded-sm bg-tint-field p-[3px] flex-row flex-wrap items-center justify-center gap-[2px] overflow-hidden`}>
            <Each of={NINE_CELLS} key={(n) => String(n)}>
              {() => <View class={`${cell()} bg-tint-strong`} />}
            </Each>
          </View>
        </If>
      }
    >
      <View testID={props.testID} class={`${box()} shrink-0 rounded-sm bg-tint-field items-center justify-center`}>
        <ToneIcon name="hash" size={iconSz()} class="tint-ink-secondary" />
      </View>
    </If>
  );
}

/** Blank for native messages; 11px `--tertiary` monochrome wireframe icon for external channels. */
export function CommChannelGlyph(props: { protocol?: CommProtocol | string | null; adapterId?: string | null; testID?: string }): JSX.Element {
  const isExternal = () => props.protocol === "email" || props.protocol === "plugin_channel";
  const tip = () => {
    if (props.protocol === "email") return t("comm.channel.email");
    const adapter = (props.adapterId ?? "").trim();
    return adapter && adapter !== "native" ? `${t("comm.channel.plugin")} (${adapter})` : t("comm.channel.plugin");
  };
  return (
    <If when={isExternal()}>
      <View testID={props.testID} class="items-center justify-center shrink-0">
        <ToneTooltip label={tip()} placement="top" />
        <ToneIcon name={props.protocol === "email" ? "inbox" : "cable"} size={11} class="tint-ink-tertiary" />
      </View>
    </If>
  );
}
