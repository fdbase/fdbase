/**
 * BotsSystemMessageCard — Renders `sender_type === "system"` thread messages cleanly:
 * plain single-line notices appear as centered hairline dividers, while structured
 * approval/worker callback results containing fenced `diff_patch` or `harness_status`
 * blocks render through `MessageRichBody`.
 */
import { type JSX, Text, View } from "nsh";
import { ToneIcon } from "../../ui";
import { G2 } from "../agent/motionPresets";
import {
  type FdbUriRef,
  type FileLineLinkRef,
  MessageRichBody,
  type SaveCodeAsPagePayload,
} from "./MessageRichBlocks";

export interface BotsSystemMessageCardProps {
  messageId: string;
  content: string;
  timestamp: string;
  onSaveCodeAsPage?: (payload: SaveCodeAsPagePayload) => void;
  onOpenFileLink?: (link: FileLineLinkRef) => void;
  onOpenFdbUri?: (ref: FdbUriRef) => void;
}

export function BotsSystemMessageCard(props: BotsSystemMessageCardProps): JSX.Element {
  const hasRichBlocks = () => /```/.test(props.content) || props.content.includes("\n");
  return (
    <If
      when={hasRichBlocks()}
      else={
        <View testID={`bots-msg-${props.messageId}`} class="w-full items-center py-2">
          <View class="flex-row items-center gap-2 w-full">
            <View class="flex-1 h-[1px] bg-border" />
            <View class="rounded-full bg-tint-field px-3 py-1 shrink-0">
              <Text class="text-sm text-ink-secondary">{props.content}</Text>
            </View>
            <View class="flex-1 h-[1px] bg-border" />
          </View>
        </View>
      }
    >
      <View
        testID={`bots-msg-${props.messageId}`}
        style={G2}
        class="w-full my-1.5 rounded-xl border border-border bg-tint-group px-3.5 py-2.5 gap-1.5"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="info" size={12} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm font-medium text-ink-secondary">系统执行回报</Text>
          </View>
          <Text class="text-xs text-ink-tertiary tabular-nums">{props.timestamp}</Text>
        </View>
        <MessageRichBody
          content={props.content}
          isUser={false}
          onSaveAsPage={props.onSaveCodeAsPage}
          onOpenFileLink={props.onOpenFileLink}
          onOpenFdbUri={props.onOpenFdbUri}
          testIDPrefix={`bots-msg-${props.messageId}`}
        />
      </View>
    </If>
  );
}
