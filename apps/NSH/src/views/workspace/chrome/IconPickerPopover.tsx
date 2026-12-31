/**
 * IconPickerPopover — Notion-grade page/table icon picker supporting categorized Emoji grids
 * and monochrome Tone linear icons (`icon:<ToneIconName>`), plus Random & Remove actions.
 */
import { computed, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Popover } from "nsh/base";
import { G2, MOTION, ToneIcon, type ToneIconName, ToneInput } from "../../../ui";
import { chromeCopy, type ChromeCopy } from "./chromeI18n";

export interface EmojiGroup {
  id: string;
  labelKey: keyof ChromeCopy;
  items: readonly { emoji: string; keywords: string }[];
}

export const EMOJI_GROUPS: readonly EmojiGroup[] = [
  {
    id: "common",
    labelKey: "iconCatCommon",
    items: [
      { emoji: "📄", keywords: "doc page document 文档" },
      { emoji: "📝", keywords: "note write memo 笔记" },
      { emoji: "📚", keywords: "books wiki knowledge 知识库" },
      { emoji: "📖", keywords: "book read handbook 手册" },
      { emoji: "🗂️", keywords: "folder index archive 目录" },
      { emoji: "📌", keywords: "pin favorite 置顶" },
      { emoji: "🔖", keywords: "bookmark tag 书签" },
      { emoji: "💡", keywords: "idea light bulb 灵感" },
      { emoji: "🧭", keywords: "compass guide roadmap 指南" },
      { emoji: "✨", keywords: "sparkle new star 精选" },
    ],
  },
  {
    id: "work",
    labelKey: "iconCatWork",
    items: [
      { emoji: "📋", keywords: "clipboard task checklist 清单" },
      { emoji: "📊", keywords: "chart table data 多维表" },
      { emoji: "📅", keywords: "calendar schedule 日历" },
      { emoji: "🎯", keywords: "target goal okr 目标" },
      { emoji: "🚀", keywords: "launch release ship 发布" },
      { emoji: "🛠️", keywords: "tools build eng 工程" },
      { emoji: "⚙️", keywords: "settings config 配置" },
      { emoji: "🧪", keywords: "test experiment lab 实验" },
      { emoji: "🧩", keywords: "plugin module 组件" },
      { emoji: "💬", keywords: "chat meeting discuss 讨论" },
    ],
  },
  {
    id: "nature",
    labelKey: "iconCatNature",
    items: [
      { emoji: "🌿", keywords: "leaf sage nature 植物" },
      { emoji: "🏔️", keywords: "mountain peak 山峰" },
      { emoji: "🌊", keywords: "wave ocean water 海洋" },
      { emoji: "🌤️", keywords: "sun cloud sky 天气" },
      { emoji: "🌙", keywords: "moon night 月亮" },
      { emoji: "🪵", keywords: "wood craft 木" },
      { emoji: "🪨", keywords: "stone rock 岩石" },
      { emoji: "☕", keywords: "coffee tea break 咖啡" },
      { emoji: "🪴", keywords: "plant desk 盆栽" },
      { emoji: "🕊️", keywords: "peace calm 宁静" },
    ],
  },
  {
    id: "symbols",
    labelKey: "iconCatSymbols",
    items: [
      { emoji: "✅", keywords: "done check ok 完成" },
      { emoji: "⚡", keywords: "fast flash energy 闪电" },
      { emoji: "🔥", keywords: "fire hot priority 热门" },
      { emoji: "🔒", keywords: "lock private security 安全" },
      { emoji: "🔗", keywords: "link chain 链接" },
      { emoji: "🏷️", keywords: "label tag 标签" },
      { emoji: "📎", keywords: "attachment clip 附件" },
      { emoji: "💎", keywords: "gem value design 精选" },
      { emoji: "🎨", keywords: "art design palette 设计" },
      { emoji: "🎙️", keywords: "mic audio meeting 录音" },
    ],
  },
] as const;

export const MONO_ICON_NAMES: readonly ToneIconName[] = [
  "book-open",
  "file-text",
  "table-2",
  "folder",
  "brain",
  "blocks",
  "home",
  "git-branch",
  "terminal",
  "users",
  "message-square",
  "mic",
  "bell",
  "sun",
  "moon",
  "store",
] as const;

const MONO_ICON_SET = new Set<string>(MONO_ICON_NAMES);

export function parseToneIconName(icon: string | null | undefined): ToneIconName | null {
  if (!icon) return null;
  const trimmed = icon.trim();
  const name = trimmed.startsWith("icon:") ? trimmed.slice(5) : trimmed;
  return MONO_ICON_SET.has(name) ? (name as ToneIconName) : null;
}

export function pickRandomIcon(current?: string | null): string {
  const allEmojis = EMOJI_GROUPS.flatMap((g) => g.items.map((item) => item.emoji));
  const filtered = allEmojis.filter((e) => e !== current);
  const pool = filtered.length > 0 ? filtered : allEmojis;
  return pool[Math.floor(Math.random() * pool.length)] ?? "📄";
}

/** Renders either a monochrome `ToneIcon` (`icon:<name>`) or an Emoji glyph cleanly. */
export function ChromeIconView(props: {
  icon: string | null | undefined;
  size?: number;
  class?: string;
}): JSX.Element {
  const sz = () => props.size ?? 16;
  const toneName = () => parseToneIconName(props.icon);

  return (
    <If
      when={Boolean(toneName())}
      else={
        <Text
          style={{ fontSize: sz(), lineHeight: Math.round(sz() * 1.15) }}
          class={`text-foreground ${props.class ?? ""}`}
        >
          {props.icon ?? ""}
        </Text>
      }
    >
      <ToneIcon name={toneName() ?? "file-text"} size={sz()} class={`tint-foreground ${props.class ?? ""}`} />
    </If>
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
  const tab = signal<"emoji" | "mono">("emoji");
  const filterRaw = signal<string>("");

  const filteredGroups = computed(() => {
    const q = filterRaw().trim().toLowerCase();
    if (!q) return EMOJI_GROUPS;
    return EMOJI_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) => item.emoji.includes(q) || item.keywords.toLowerCase().includes(q),
      ),
    })).filter((g) => g.items.length > 0);
  });

  const filteredMonoIcons = computed(() => {
    const q = filterRaw().trim().toLowerCase();
    if (!q) return MONO_ICON_NAMES;
    return MONO_ICON_NAMES.filter((name) => name.toLowerCase().includes(q));
  });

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
      popupClass="w-[316px] rounded-[12px] bg-popover border border-border shadow-tone-m overflow-hidden flex-col"
      onOpenChange={({ open }) => {
        if (!open) filterRaw.set("");
        props.onOpenChange(open);
      }}
      trigger={props.trigger}
    >
      <View testID="icon-picker-popover" class="flex-col">
        {/* Header Tabs + Random / Remove */}
        <View class="px-2.5 pt-2 pb-1.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1">
            <Button
              testID="icon-picker-tab-emoji"
              selected={tab() === "emoji"}
              style={MOTION.hover}
              class={`px-2 py-1 rounded-[6px] ${
                tab() === "emoji" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
              onPress={() => tab.set("emoji")}
            >
              <Text
                class={`text-xs ${
                  tab() === "emoji" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().iconTabEmoji}
              </Text>
            </Button>
            <Button
              testID="icon-picker-tab-mono"
              selected={tab() === "mono"}
              style={MOTION.hover}
              class={`px-2 py-1 rounded-[6px] ${
                tab() === "mono" ? "bg-tint-strong" : "hover:bg-tint-field"
              }`}
              onPress={() => tab.set("mono")}
            >
              <Text
                class={`text-xs ${
                  tab() === "mono" ? "font-medium text-foreground" : "text-ink-secondary"
                }`}
              >
                {chromeCopy().iconTabMono}
              </Text>
            </Button>
          </View>

          <View class="flex-row items-center gap-1">
            <Button
              testID="icon-picker-random-btn"
              style={MOTION.press}
              class="px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97]"
              onPress={() => handlePick(pickRandomIcon(props.currentIcon))}
            >
              <Text class="text-xs text-ink-secondary">{chromeCopy().iconRandomBtn}</Text>
            </Button>
            <If when={Boolean(props.currentIcon)}>
              <Button
                testID="icon-picker-remove-btn"
                style={MOTION.press}
                class="px-2 py-1 rounded-[6px] hover:bg-tint-field active:scale-[0.97]"
                onPress={() => handlePick(null)}
              >
                <Text class="text-xs text-ink-secondary">{chromeCopy().iconRemoveBtn}</Text>
              </Button>
            </If>
          </View>
        </View>

        {/* Filter Input */}
        <View class="px-2.5 pt-2 pb-1">
          <ToneInput
            value={filterRaw()}
            placeholder={chromeCopy().iconFilterPlaceholder}
            testID="icon-picker-filter-input"
            onChange={(v) => filterRaw.set(v)}
          />
        </View>

        {/* Tab 1: Emoji Grid */}
        <If when={tab() === "emoji"}>
          <Scroll class="max-h-[240px]" contentClass="px-2.5 py-2 gap-2.5">
            <Each of={filteredGroups()} key={(g) => g.id}>
              {(group) => (
                <View class="gap-1">
                  <Text class="text-xs font-medium text-ink-tertiary px-0.5">
                    {chromeCopy()[group().labelKey]}
                  </Text>
                  <View class="flex-row flex-wrap gap-1">
                    <Each of={group().items} key={(item) => item.emoji}>
                      {(item) => {
                        const isSelected = () => props.currentIcon === item().emoji;
                        return (
                          <Button
                            testID={`icon-picker-emoji-${item().emoji}`}
                            accessibilityLabel={item().emoji}
                            selected={isSelected()}
                            style={MOTION.press}
                            class={`h-8 w-8 rounded-[6px] items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                              isSelected() ? "bg-tint-strong border border-outline" : "hover:bg-tint-field"
                            }`}
                            onPress={() => handlePick(item().emoji)}
                          >
                            <Text style={{ fontSize: 18, lineHeight: 22 }}>{item().emoji}</Text>
                          </Button>
                        );
                      }}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </Scroll>
        </If>

        {/* Tab 2: Monochrome Tone Linear Icons */}
        <If when={tab() === "mono"}>
          <View class="px-2.5 py-2.5 flex-row flex-wrap gap-1.5" testID="icon-picker-mono-grid">
            <Each of={filteredMonoIcons()} key={(name) => name}>
              {(name) => {
                const value = () => `icon:${name()}`;
                const isSelected = () => props.currentIcon === value();
                return (
                  <Button
                    testID={`icon-picker-mono-${name()}`}
                    accessibilityLabel={name()}
                    selected={isSelected()}
                    style={{ ...G2, ...MOTION.press }}
                    class={`h-9 w-9 rounded-[8px] items-center justify-center active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-ring ${
                      isSelected() ? "bg-tint-strong border border-outline" : "hover:bg-tint-field"
                    }`}
                    onPress={() => handlePick(value())}
                  >
                    <ToneIcon name={name()} size={18} class="tint-foreground" />
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>
      </View>
    </Popover>
  );
}
