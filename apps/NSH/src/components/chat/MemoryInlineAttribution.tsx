/**
 * MemoryInlineAttribution — M6 compact attribution capsule for assistant messages.
 * Displays referenced memory count; expands to reveal `entry_id`, summary, and `fdb://` jump.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { navigate, pushToast } from "../../lib/store";
import type { MemoryAttributionItem } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneIcon } from "../../ui";

export interface MemoryInlineAttributionProps {
  items: readonly MemoryAttributionItem[];
  testIDPrefix?: string;
}

function jumpToAttributionUri(uri: string): void {
  const clean = uri.trim();
  if (!clean.startsWith("fdb://")) {
    pushToast({ title: t("deeplink.blocked"), description: clean, severity: "warning" });
    return;
  }
  const rest = clean.slice("fdb://".length);
  const [pathPart, anchor] = rest.split("#", 2);
  const segs = pathPart.split("/").filter(Boolean);
  if (segs.length < 2) {
    navigate("memory", {});
    return;
  }
  const first = segs[0].toLowerCase();
  const isTwoSegResource =
    first === "page" ||
    first === "pages" ||
    first === "table" ||
    first === "tables" ||
    first === "file" ||
    first === "files" ||
    first === "conversations" ||
    first === "agent" ||
    first === "memory";
  const provider = isTwoSegResource ? first : (segs[1] ?? "").toLowerCase();
  const id = isTwoSegResource
    ? segs.slice(1).join("/")
    : segs.slice(segs.length >= 4 ? 3 : 2).join("/");
  if (provider === "tables" || provider === "table") {
    navigate("tables", { tableId: id, ...(anchor ? { anchor } : {}) });
  } else if (provider === "files" || provider === "file") {
    navigate("files", { fileId: id });
  } else if (provider === "conversations" || provider === "agent") {
    navigate("agent", { conversationId: id });
  } else if (provider === "memory") {
    navigate("memory", {});
  } else {
    navigate("pages", { pageId: id, ...(anchor ? { anchor } : {}) });
  }
}

export function MemoryInlineAttribution(props: MemoryInlineAttributionProps): JSX.Element {
  const expanded = signal<boolean>(false);

  return (
    <If when={props.items.length > 0}>
      <View
        testID={props.testIDPrefix ? `${props.testIDPrefix}-mem-attr` : "memory-inline-attr"}
        class="w-full gap-1.5"
      >
        <Button
          testID={
            props.testIDPrefix
              ? `${props.testIDPrefix}-mem-attr-toggle`
              : "memory-inline-attr-toggle"
          }
          style={MOTION.hover}
          class="self-start px-2.5 py-1 rounded-full bg-tint-field hover:bg-tint-strong flex-row items-center gap-1.5"
          onPress={() => expanded.update((v) => !v)}
        >
          <View class="w-1.5 h-1.5 rounded-full bg-cobalt shrink-0" />
          <Text class="text-sm font-medium text-ink-secondary tabular-nums">
            {t("memory.inline.attributionPill", { count: String(props.items.length) })}
          </Text>
          <ToneIcon
            name={expanded() ? "chevron-down" : "chevron-right"}
            size={11}
            class="tint-ink-tertiary shrink-0"
          />
        </Button>

        <If when={expanded()}>
          <View
            testID={
              props.testIDPrefix
                ? `${props.testIDPrefix}-mem-attr-list`
                : "memory-inline-attr-list"
            }
            style={G2}
            class="w-full rounded-[10px] bg-surface border border-border px-3 py-2 gap-1.5"
          >
            <Each of={props.items} key={(item) => item.entry_id}>
              {(item) => (
                <View
                  testID={`mem-attr-item-${item().entry_id}`}
                  class="flex-row items-start justify-between gap-2 py-0.5"
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-1.5 flex-wrap">
                      <If when={Boolean(item().tier)}>
                        <ToneBadge
                          label={
                            item().tier === "hot_index"
                              ? t("memory.tier.hot_index")
                              : t("memory.tier.cold_note")
                          }
                          tone={item().tier === "hot_index" ? "accent" : "neutral"}
                        />
                      </If>
                      <If when={Boolean(item().topic_path)}>
                        <Text class="text-xs font-mono text-ink-secondary">
                          {item().topic_path ?? ""}
                        </Text>
                      </If>
                    </View>
                    <Text class="text-base text-foreground">{item().summary}</Text>
                  </View>

                  <If when={Boolean(item().source_uri?.startsWith("fdb://"))}>
                    <Button
                      testID={`mem-attr-jump-${item().entry_id}`}
                      style={MOTION.press}
                      class="px-2 py-0.5 rounded-[6px] hover:bg-tint-field shrink-0"
                      onPress={() => jumpToAttributionUri(item().source_uri!)}
                    >
                      <Text class="text-sm font-mono text-cobalt">
                        {item().source_label || item().source_uri}
                      </Text>
                    </Button>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}
