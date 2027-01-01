/**
 * chatWorkspaceRefs — Unified workspace references, `@` mentions, `/` slash commands,
 * conversation titles, thread time bucketing, and Markdown transcript export:
 * - Multi-source `@` CJK no-space trigger detection (email-safe), Space Page/Table/File +
 *   `@bot` + local Git-prioritized file reference registry, and leading `/` + Chinese `、`
 *   alias Slash command & Skills resolver (ZC-07 / ZC-16).
 * - Pure `fdb://` resource reference parsing, `@mention` candidate filtering,
 *   `/` chat slash command registry & parsing, auto-title derivation, thread time bucketing,
 *   and Markdown transcript export.
 */
import { type LocaleId, resolvedLocale, resolveLocaleFromTag, t } from "../../lib/i18n";
import type { ChatMessage, ConversationItem } from "../../lib/types";
import type { ToneIconName } from "../../ui";
import { composerLocaleText } from "./composerDraftStore";
import { type CompactionRecord, extractCompactionRecords, isCompactionMessage } from "./edgeEventReducer";

/* ── 1. Multi-Source Workspace References (`@`) ───────────────────────── */

export type WorkspaceRefGroup = "local_file" | "page" | "table" | "file" | "bot";

export interface WorkspaceRefItem {
  id: string;
  group: WorkspaceRefGroup;
  label: string;
  subtitle?: string;
  /** Canonical URI: `file://<relPath>`, `fdb://page/<id>`, `fdb://table/<id>`, `fdb://file/<id>`, `bot:<slug>` */
  uri: string;
  /** Present for `bot` entries that insert inline `@slug `. */
  slug?: string;
  /** Local files with uncommitted Git changes sort first within `local_file`. */
  gitDirty?: boolean;
  testID?: string;
}

export interface MentionTriggerMatch {
  query: string;
  /** UTF-16 index of the `@` character in `text`. */
  start: number;
  /** UTF-16 index at end of `@query` (typically the caret position). */
  end: number;
}

/**
 * Matches `@query` preceded by start-of-string, whitespace, Han characters, or CJK punctuation.
 * Automatically rejects email prefixes like `alice@example.com` or `联系foo@bar.com` because
 * ASCII word characters cannot immediately precede `@`.
 */
const AT_MENTION_CJK_TRIGGER_RE =
  /(^|[\s\p{Script=Han}\u3000-\u303f\uff00-\uffef])(@)([^\s@]*)$/u;

/** Common bare email domain TLDs blocked even if preceded by CJK text (e.g. `邮箱@gmail.com`). */
const EMAIL_DOMAIN_LIKE_RE =
  /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|edu|gov|cn|co|me|mail|biz|info)$/i;

/**
 * Extracts an active `@query` trigger at `caretPos` (defaults to end of `text`).
 * Supports Chinese no-space triggers (`"请总结@周报"`) while ignoring email addresses (`"a@b.com"`).
 */
export function extractMentionTriggerAtCaret(
  text: string,
  caretPos = text.length,
): MentionTriggerMatch | null {
  const safeCaret = Math.max(0, Math.min(text.length, caretPos));
  const prefix = text.slice(0, safeCaret);
  const match = AT_MENTION_CJK_TRIGGER_RE.exec(prefix);
  if (!match) return null;

  const query = match[3] ?? "";
  // Block obvious email domains (e.g. `发到@gmail.com`) without blocking code files like `app.ts`
  if (query.length > 0 && !query.includes("/") && EMAIL_DOMAIN_LIKE_RE.test(query)) {
    return null;
  }

  const atIndex = safeCaret - query.length - 1;
  return {
    query,
    start: atIndex,
    end: safeCaret,
  };
}

/**
 * Replaces the active `@query` span with `replacement` (for inline `@bot `) or strips it
 * cleanly (`replacement = ""` when promoting a heavy Space/local ref to `ContextRefChips`).
 */
export function replaceMentionTriggerSpan(
  text: string,
  trigger: MentionTriggerMatch,
  replacement: string,
): { nextText: string; nextCaret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const nextText = `${before}${replacement}${after}`;
  return {
    nextText,
    nextCaret: before.length + replacement.length,
  };
}

export const WORKSPACE_REF_GROUP_ORDER: readonly WorkspaceRefGroup[] = [
  "local_file",
  "bot",
  "page",
  "table",
  "file",
];

export function workspaceRefGroupLabel(group: WorkspaceRefGroup): string {
  switch (group) {
    case "local_file":
      return composerLocaleText("本地文件", "Local Files");
    case "bot":
      return composerLocaleText("AI 同事", "AI Colleagues");
    case "page":
      return composerLocaleText("文档页", "Pages");
    case "table":
      return composerLocaleText("数据表", "Tables");
    case "file":
      return composerLocaleText("空间文件", "Space Files");
  }
}

function scoreRefMatch(item: WorkspaceRefItem, queryLower: string): number {
  if (!queryLower) {
    return item.gitDirty ? 100 : item.slug === "all" ? 90 : 50;
  }
  const label = item.label.toLowerCase();
  const slug = (item.slug ?? "").toLowerCase();
  const sub = (item.subtitle ?? "").toLowerCase();
  const uri = item.uri.toLowerCase();

  if (slug === queryLower || label === queryLower) return 200;
  if (label.startsWith(queryLower) || slug.startsWith(queryLower)) return 160;
  if (label.includes(queryLower) || slug.includes(queryLower)) return 120;
  if (sub.includes(queryLower) || uri.includes(queryLower)) return 80;
  if (item.slug === "all" && queryLower.length <= 2) return 40;
  return -1;
}

export function filterAndSortWorkspaceRefs(
  items: readonly WorkspaceRefItem[],
  query: string,
): WorkspaceRefItem[] {
  const q = query.trim().toLowerCase();
  const scored: Array<{ item: WorkspaceRefItem; score: number; idx: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const score = scoreRefMatch(item, q);
    if (score >= 0) {
      scored.push({ item, score: score + (item.gitDirty ? 15 : 0), idx: i });
    }
  }
  scored.sort((a, b) => {
    const groupDiff =
      WORKSPACE_REF_GROUP_ORDER.indexOf(a.item.group) -
      WORKSPACE_REF_GROUP_ORDER.indexOf(b.item.group);
    if (!q && groupDiff !== 0) return groupDiff;
    if (b.score !== a.score) return b.score - a.score;
    return a.idx - b.idx;
  });
  return scored.map((entry) => entry.item);
}

export interface WorkspaceRefGroupedSection {
  group: WorkspaceRefGroup;
  label: string;
  items: WorkspaceRefItem[];
}

export function groupWorkspaceRefs(
  items: readonly WorkspaceRefItem[],
): WorkspaceRefGroupedSection[] {
  const byGroup = new Map<WorkspaceRefGroup, WorkspaceRefItem[]>();
  for (const item of items) {
    const arr = byGroup.get(item.group);
    if (arr) {
      arr.push(item);
    } else {
      byGroup.set(item.group, [item]);
    }
  }
  const sections: WorkspaceRefGroupedSection[] = [];
  for (const group of WORKSPACE_REF_GROUP_ORDER) {
    const list = byGroup.get(group);
    if (list && list.length > 0) {
      sections.push({
        group,
        label: workspaceRefGroupLabel(group),
        items: list,
      });
    }
  }
  return sections;
}

/** Downward-compatible fallback context block when callers only consume string prompts. */
export function formatContextRefsSummary(refs: readonly WorkspaceRefItem[]): string {
  if (refs.length === 0) return "";
  const lines = refs.map((r) => `- [${r.group}] ${r.label} (${r.uri})`);
  return `${composerLocaleText("关联上下文：", "Context references:")}\n${lines.join("\n")}`;
}

/* ── 2. Leading `/` & Chinese `、` Alias Slash Commands + Skills (ZC-16) ── */

export type SlashCommandGroup = "command" | "skill";

export interface SlashCommandItem {
  id: string;
  command: string;
  label: string;
  description: string;
  group: SlashCommandGroup;
  shortcut?: string;
  skillSlug?: string;
  testID?: string;
}

export interface SlashTriggerMatch {
  query: string;
  rawPrefix: "/" | "、";
}

/**
 * Normalizes a leading Chinese enumeration comma `、` at index 0 to `/` when not actively
 * in IME composition, enabling seamless Chinese keyboard slash invocation.
 */
export function normalizeLeadingSlashAlias(text: string, composing: boolean): string {
  if (composing) return text;
  if (text.startsWith("、")) {
    return `/${text.slice(1)}`;
  }
  return text;
}

/**
 * Detects a leading `/` or `、` slash command trigger at the beginning of input.
 * Deliberately ignores paths containing a second `/` (e.g. `/Users/foo/bar`) or multi-word
 * sentences with spaces so ordinary paths and prose never misfire.
 */
export function extractSlashTrigger(
  text: string,
  caretPos = text.length,
): SlashTriggerMatch | null {
  if (!text) return null;
  const firstChar = text[0];
  if (firstChar !== "/" && firstChar !== "、") return null;

  const safeCaret = Math.max(0, Math.min(text.length, caretPos));
  const prefix = text.slice(0, safeCaret);
  if (/\s/.test(prefix)) return null;

  const body = prefix.slice(1);
  // Ignore filesystem paths like `/usr/local/bin`
  if (body.includes("/")) return null;

  return {
    query: body,
    rawPrefix: firstChar,
  };
}

/** Returns the built-in Slash command catalog (localized dynamically). */
export function getBuiltinSlashCommands(): SlashCommandItem[] {
  return [
    {
      id: "slash-compact",
      command: "/compact",
      label: t("agent.slash.compact"),
      description: t("agent.slash.compactDesc"),
      group: "command",
      testID: "slash-opt-compact",
    },
    {
      id: "slash-clear",
      command: "/clear",
      label: t("agent.slash.clear"),
      description: t("agent.slash.clearDesc"),
      group: "command",
      testID: "slash-opt-clear",
    },
    {
      id: "slash-plan",
      command: "/plan",
      label: t("agent.slash.plan"),
      description: t("agent.slash.planDesc"),
      group: "command",
      testID: "slash-opt-plan",
    },
    {
      id: "slash-runtime",
      command: "/runtime",
      label: t("agent.slash.runtime"),
      description: t("agent.slash.runtimeDesc"),
      group: "command",
      testID: "slash-opt-runtime",
    },
    {
      id: "slash-ask",
      command: "/ask",
      label: "/ask",
      description: t("settings.permissions.mode.askDesc"),
      group: "command",
      testID: "slash-opt-ask",
    },
    {
      id: "slash-guarded",
      command: "/guarded",
      label: "/guarded",
      description: t("settings.permissions.mode.guardedDesc"),
      group: "command",
      testID: "slash-opt-guarded",
    },
    {
      id: "slash-auto",
      command: "/auto",
      label: "/auto",
      description: t("settings.permissions.mode.autoDesc"),
      group: "command",
      testID: "slash-opt-auto",
    },
    {
      id: "slash-models",
      command: "/models",
      label: "/models",
      description: t("agent.model.selectModel"),
      group: "command",
      shortcut: "⌘M",
      testID: "slash-opt-models",
    },
  ];
}

function scoreSlashMatch(item: SlashCommandItem, queryLower: string): number {
  if (!queryLower) return item.group === "command" ? 100 : 80;
  const cmd = item.command.replace(/^\//, "").toLowerCase();
  const label = item.label.toLowerCase();
  const desc = item.description.toLowerCase();
  const slug = (item.skillSlug ?? "").toLowerCase();

  if (cmd === queryLower || slug === queryLower) return 200;
  if (cmd.startsWith(queryLower) || slug.startsWith(queryLower)) return 160;
  if (label.includes(queryLower) || cmd.includes(queryLower) || slug.includes(queryLower)) {
    return 120;
  }
  if (desc.includes(queryLower)) return 70;
  return -1;
}

export interface FilteredSlashResult {
  commands: SlashCommandItem[];
  skills: SlashCommandItem[];
  flat: SlashCommandItem[];
  bestMatchIndex: number;
}

/** Filters built-in commands + Space Skills and returns grouped lists + cross-group best match index. */
export function filterSlashCommandsAndSkills(
  commands: readonly SlashCommandItem[],
  skills: readonly SlashCommandItem[],
  query: string,
): FilteredSlashResult {
  const q = query.trim().toLowerCase();
  const scoredCommands = commands
    .map((item, idx) => ({ item, score: scoreSlashMatch(item, q), idx }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

  const scoredSkills = skills
    .map((item, idx) => ({ item, score: scoreSlashMatch(item, q), idx }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

  const outCommands = scoredCommands.map((e) => e.item);
  const outSkills = scoredSkills.map((e) => e.item);
  const flat = [...outCommands, ...outSkills];

  let bestMatchIndex = 0;
  if (flat.length > 0 && q.length > 0) {
    const topCmdScore = scoredCommands[0]?.score ?? -1;
    const topSkillScore = scoredSkills[0]?.score ?? -1;
    if (topSkillScore > topCmdScore) {
      bestMatchIndex = outCommands.length;
    }
  }

  return {
    commands: outCommands,
    skills: outSkills,
    flat,
    bestMatchIndex,
  };
}

/* ── 3. Slash Action Dispatch & Composer Keymap Helper ────────────────── */

export interface SlashActionHandlers {
  onCompactContext?: () => void;
  onClearConversation?: () => void;
  onPermissionModeChange?: (mode: "plan" | "ask" | "guarded" | "auto") => void;
  onOpenRuntimeInspector?: () => void;
  onOpenModelPicker?: () => void;
}

/** Dispatches a built-in slash command and returns `true` if focus should be restored to input. */
export function dispatchBuiltinSlashCommand(
  command: string,
  handlers: SlashActionHandlers,
): boolean {
  switch (command) {
    case "/compact":
      handlers.onCompactContext?.();
      return true;
    case "/clear":
      handlers.onClearConversation?.();
      return true;
    case "/plan":
      handlers.onPermissionModeChange?.("plan");
      return true;
    case "/ask":
      handlers.onPermissionModeChange?.("ask");
      return true;
    case "/guarded":
      handlers.onPermissionModeChange?.("guarded");
      return true;
    case "/auto":
      handlers.onPermissionModeChange?.("auto");
      return true;
    case "/runtime":
      handlers.onOpenRuntimeInspector?.();
      return true;
    case "/models":
      handlers.onOpenModelPicker?.();
      return false;
    default:
      return true;
  }
}

export interface PickerKeymapOptions {
  bind: (combo: string, fn: () => void) => void;
  getLength: () => number;
  stepActive: (delta: number) => void;
  onConfirm: () => void;
  isComposing: () => boolean;
}

/** Binds standard `down`/`up`/`tab`/`enter` navigation for Slash or `@mention` popovers. */
export function bindPickerNavigationKeys(opts: PickerKeymapOptions): void {
  opts.bind("down", () => {
    if (opts.getLength() > 0) opts.stepActive(1);
  });
  opts.bind("up", () => {
    if (opts.getLength() > 0) opts.stepActive(-1);
  });
  opts.bind("tab", () => opts.onConfirm());
  opts.bind("enter", () => {
    if (!opts.isComposing()) opts.onConfirm();
  });
}

export interface ComposerNormalKeymapOptions {
  bind: (combo: string, fn: () => void) => void;
  stepHistory: (dir: "up" | "down") => void;
  onModEnter: () => void;
  onToggleModelPicker: () => void;
  onCycleEffort: () => void;
  onCycleMode: () => void;
}

/** Binds non-reserved desktop composer hotkeys (`up`/`down`/`mod+enter`/`alt+m`/`ctrl+t`/`shift+tab`/`ctrl+shift+m`). */
export function bindComposerNormalKeys(opts: ComposerNormalKeymapOptions): void {
  opts.bind("up", () => opts.stepHistory("up"));
  opts.bind("down", () => opts.stepHistory("down"));
  opts.bind("mod+enter", opts.onModEnter);
  opts.bind("alt+m", opts.onToggleModelPicker);
  opts.bind("ctrl+t", opts.onCycleEffort);
  opts.bind("shift+tab", opts.onCycleMode);
  opts.bind("ctrl+shift+m", opts.onCycleMode);
}

/** Resolves text, caret, and context-ref chip update after picking a `@` workspace reference. */
export function applyWorkspaceRefSelection(params: {
  text: string;
  trigger: MentionTriggerMatch | null;
  item: WorkspaceRefItem;
  existingRefs: readonly WorkspaceRefItem[];
  appendBotToken: (current: string, slug: string) => string;
}): { nextText: string; nextCaret: number; nextRefs: WorkspaceRefItem[] } {
  const { text, trigger, item, existingRefs, appendBotToken } = params;
  if (item.group === "bot" && item.slug) {
    if (trigger) {
      const res = replaceMentionTriggerSpan(text, trigger, `@${item.slug} `);
      return { nextText: res.nextText, nextCaret: res.nextCaret, nextRefs: [...existingRefs] };
    }
    const nextText = appendBotToken(text, item.slug);
    return { nextText, nextCaret: nextText.length, nextRefs: [...existingRefs] };
  }

  let nextText = text;
  let nextCaret = text.length;
  if (trigger) {
    const res = replaceMentionTriggerSpan(text, trigger, "");
    nextText = res.nextText;
    nextCaret = res.nextCaret;
  }
  const nextRefs = existingRefs.some((r) => r.uri === item.uri)
    ? [...existingRefs]
    : [...existingRefs, item];
  return { nextText, nextCaret, nextRefs };
}

/* ── 4. `fdb://` Resource Refs, Mention Candidates, Chat Slash, Titles, Time & Markdown ── */

export type FdbResourceKind = "page" | "table" | "file";
export interface FdbResourceRef { uri: string; kind: FdbResourceKind; id: string; spaceId?: string; }

export type MentionCandidateGroup = "bot" | "workspace";
export interface MentionCandidate {
  id: string;
  group: MentionCandidateGroup;
  slug: string;
  label: string;
  subtitle?: string;
  resourceKind?: FdbResourceKind;
  insertText: string;
}

export type SlashCommandId = "new" | "compact" | "summarize" | "search" | "diff" | "terminal" | "preview" | "clear";
export interface SlashCommandSpec {
  id: SlashCommandId;
  command: `/${SlashCommandId}`;
  title: string;
  description: string;
  aliases?: readonly string[];
  icon: ToneIconName;
  shortcut?: string;
  acceptsArgs?: boolean;
}
export interface SlashCommandInvocation {
  command: SlashCommandSpec;
  id: SlashCommandId;
  rawCommand: string;
  args: string;
}

export type ThreadTimeBucket = "pinned" | "today" | "yesterday" | "last7Days" | "earlier";
export interface ConversationTimeGroup {
  bucket: ThreadTimeBucket;
  label: string;
  conversations: ConversationItem[];
}

const FDB_RESOURCE_URI_RE = /(^|[^A-Za-z0-9_-])fdb:\/\/(?:([A-Za-z0-9._-]+)\/)?(page|pages|table|tables|file|files)\/([A-Za-z0-9._~/%-]+)/gi;

/** Extracts unique 3-segment `fdb://<space>/(page|table|file)/<id>` or 2-segment `fdb://(page|table|file)/<id>` refs. */
export function extractFdbResourceRefs(content: string): FdbResourceRef[] {
  if (!content) return [];
  const refs: FdbResourceRef[] = [];
  const seen = new Set<string>();
  FDB_RESOURCE_URI_RE.lastIndex = 0;
  for (let m = FDB_RESOURCE_URI_RE.exec(content); m !== null; m = FDB_RESOURCE_URI_RE.exec(content)) {
    const spaceId = m[2]?.trim() || undefined;
    const rawKind = m[3].toLowerCase();
    const kind = (rawKind === "pages" ? "page" : rawKind === "tables" ? "table" : rawKind === "files" ? "file" : rawKind) as FdbResourceKind;
    const rawId = m[4].replace(/[.,;:!?/]+$/, "");
    if (!rawId) continue;
    const uri = spaceId ? `fdb://${spaceId}/${kind}/${rawId}` : `fdb://${kind}/${rawId}`;
    if (!seen.has(uri)) { seen.add(uri); refs.push(spaceId ? { uri, kind, id: rawId, spaceId } : { uri, kind, id: rawId }); }
  }
  return refs;
}

function rankFiltered<T>(items: readonly T[], scoreOf: (item: T) => number, limit?: number): T[] {
  const scored: { item: T; score: number; index: number }[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const score = scoreOf(items[i]);
    if (score >= 0) scored.push({ item: items[i], score, index: i });
  }
  scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index));
  const ordered = scored.map((entry) => entry.item);
  return limit !== undefined ? ordered.slice(0, limit) : ordered;
}

/** Filters and ranks `@mention` candidates (bots + workspace resources) by query relevance. */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  limit?: number,
): MentionCandidate[] {
  const maxItems = limit !== undefined ? Math.max(0, Math.floor(limit)) : undefined;
  if (maxItems === 0) return [];
  const q = query.trim().replace(/^@+/, "").toLowerCase();
  if (!q) return maxItems !== undefined ? candidates.slice(0, maxItems) : [...candidates];

  return rankFiltered(
    candidates,
    (c) => {
      const slug = c.slug.toLowerCase();
      const label = c.label.toLowerCase();
      if (slug === q || label === q) return 0;
      if (slug.startsWith(q) || label.startsWith(q)) return 1;
      if (slug.includes(q) || label.includes(q)) return 2;
      const sub = (c.subtitle ?? "").toLowerCase();
      const ins = c.insertText.toLowerCase();
      const kind = (c.resourceKind ?? "").toLowerCase();
      return sub.includes(q) || ins.includes(q) || (kind && kind.includes(q)) ? 3 : -1;
    },
    maxItems,
  );
}

function resolveEffectiveLocale(locale?: LocaleId | string): LocaleId {
  return locale ? resolveLocaleFromTag(locale) : resolvedLocale();
}

type SlashSeedTuple = readonly [
  id: SlashCommandId,
  zhTitle: string,
  enTitle: string,
  zhDesc: string,
  enDesc: string,
  aliases: readonly string[],
  icon: ToneIconName,
  acceptsArgs: boolean,
  shortcut?: string,
];

const SLASH_COMMAND_SEEDS: readonly SlashSeedTuple[] = [
  ["new", "新建对话", "New conversation", "创建一个新的空白对话线程", "Start a fresh conversation thread", ["thread"], "plus", true, "⌘N"],
  ["compact", "压缩上下文", "Compact context", "折叠早期消息并生成摘要分割线", "Summarize earlier messages into a compaction divider", ["compress"], "minimize-2", true],
  ["summarize", "总结对话", "Summarize thread", "提炼当前对话的结论与待办事项", "Summarize key conclusions and action items", ["sum", "tldr"], "file-text", true],
  ["search", "搜索会话与资源", "Search threads & workspace", "按关键词检索历史对话与工作区内容", "Search conversations and workspace knowledge", ["find"], "search", true, "⌘F"],
  ["diff", "查看代码差异", "Open diff inspector", "打开右侧检查器并定位工作区变更", "Open the right inspector to review workspace diff", ["changes"], "git-branch", true],
  ["terminal", "打开工作区终端", "Open workspace terminal", "切换到右侧检查器的内嵌 PTY 终端", "Switch the inspector to the embedded PTY terminal", ["term", "shell"], "terminal", true],
  ["preview", "预览工作区资产", "Preview workspace asset", "在右侧分屏打开文档、数据表或文件", "Open a page, table, or file in the preview pane", ["open"], "eye", true],
  ["clear", "清空当前消息", "Clear messages", "清空当前会话的本地消息视图", "Clear the current local message view", ["clean"], "trash-2", false],
];

/** Returns the localized slash command catalog for the chat composer. */
export function getChatSlashCommands(locale?: LocaleId | string): SlashCommandSpec[] {
  const isZh = resolveEffectiveLocale(locale) === "zh-CN";
  return SLASH_COMMAND_SEEDS.map(([id, zhT, enT, zhD, enD, aliases, icon, acceptsArgs, shortcut]) => ({
    id,
    command: `/${id}`,
    title: isZh ? zhT : enT,
    description: isZh ? zhD : enD,
    aliases,
    icon,
    shortcut,
    acceptsArgs,
  }));
}

/** Extracts active `/<token>` autocomplete query; returns null for plain text, paths, or args. */
export function extractSlashQuery(input: string): string | null {
  const trimmedStart = input.trimStart();
  if (!trimmedStart.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_-]*)$/.exec(trimmedStart);
  return match ? match[1] : null;
}

/** Filters slash commands by id, alias, title, or description with relevance ranking. */
export function filterSlashCommands(commands: readonly SlashCommandSpec[], query: string): SlashCommandSpec[] {
  const q = query.trim().replace(/^\/+/, "").toLowerCase();
  if (!q) return [...commands];
  return rankFiltered(commands, (spec) => {
    const id = spec.id.toLowerCase();
    const aliases = (spec.aliases ?? []).map((a) => a.toLowerCase());
    if (id === q || aliases.includes(q)) return 0;
    if (id.startsWith(q) || aliases.some((a) => a.startsWith(q))) return 1;
    if (id.includes(q) || aliases.some((a) => a.includes(q)) || spec.title.toLowerCase().includes(q)) return 2;
    return spec.description.toLowerCase().includes(q) ? 3 : -1;
  });
}

/** Parses a submitted `/command [args]` line against known slash commands and aliases. */
export function parseSlashInvocation(
  input: string,
  commands?: readonly SlashCommandSpec[],
): SlashCommandInvocation | null {
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(input.trim());
  if (!match) return null;
  const token = match[1].toLowerCase();
  const catalog = commands ?? getChatSlashCommands();
  const found = catalog.find(
    (s) => s.id.toLowerCase() === token || (s.aliases ?? []).some((a) => a.toLowerCase() === token),
  );
  return found ? { command: found, id: found.id, rawCommand: `/${match[1]}`, args: (match[2] ?? "").trim() } : null;
}

const DEFAULT_TITLE_SET = new Set([
  "新对话", "新建对话", "未命名对话", "未命名", "默认对话",
  "new conversation", "new chat", "new thread", "untitled", "untitled conversation", "untitled chat",
]);

/** Returns true when a conversation title is empty or still a default placeholder. */
export function isDefaultConversationTitle(title: string | null | undefined): boolean {
  const norm = (title ?? "").trim().toLowerCase();
  return !norm || DEFAULT_TITLE_SET.has(norm);
}

/** Derives a clean, concise single-line title from the first user prompt. */
export function deriveAutoConversationTitle(prompt: string, maxLength = 36): string {
  const limit = Math.max(4, Math.floor(maxLength));
  const raw = prompt.replace(/\r\n?/g, "\n").trim();
  if (!raw) return "";
  const lines = raw.split("\n").map((l) => l.trim()).filter((l) => l.length > 0 && !l.startsWith("```"));
  let base = lines[0] ?? raw.replace(/```[^\n]*/g, "").trim();
  const slashMatch = /^\/[a-zA-Z][a-zA-Z0-9_-]*\s+(.+)$/.exec(base);
  if (slashMatch) base = slashMatch[1].trim();
  const withoutMentions = base.replace(/^(?:@[a-zA-Z0-9_-]+\s+)+/, "").trim();
  if (withoutMentions) base = withoutMentions;

  const cleaned = base
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/^(?:[-*+]|\d+\.)\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  return chars.length <= limit ? cleaned : `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

const BUCKET_ORDER: readonly ThreadTimeBucket[] = ["pinned", "today", "yesterday", "last7Days", "earlier"];
const BUCKET_LABELS: Record<ThreadTimeBucket, readonly [string, string]> = {
  pinned: ["置顶", "Pinned"],
  today: ["今天", "Today"],
  yesterday: ["昨天", "Yesterday"],
  last7Days: ["近 7 天", "Previous 7 Days"],
  earlier: ["更早", "Earlier"],
};

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Groups conversations into Pinned / Today / Yesterday / Last 7 Days / Earlier buckets. */
export function groupConversationsByTime(
  conversations: readonly ConversationItem[],
  options?: { pinnedIds?: readonly string[]; now?: Date | number; locale?: LocaleId | string },
): ConversationTimeGroup[] {
  const isZh = resolveEffectiveLocale(options?.locale) === "zh-CN";
  const nowDate = options?.now instanceof Date ? options.now : new Date(options?.now ?? Date.now());
  const todayStart = startOfLocalDay(nowDate);
  const dayMs = 86_400_000;
  const pinnedOrder = new Map<string, number>();
  for (const id of options?.pinnedIds ?? []) {
    const clean = id.trim();
    if (clean && !pinnedOrder.has(clean)) pinnedOrder.set(clean, pinnedOrder.size);
  }

  const buckets: Record<ThreadTimeBucket, ConversationItem[]> = {
    pinned: [], today: [], yesterday: [], last7Days: [], earlier: [],
  };
  for (const conv of conversations) {
    if (pinnedOrder.has(conv.id)) { buckets.pinned.push(conv); continue; }
    const ts = Date.parse(conv.updated_at);
    if (Number.isNaN(ts) || ts < todayStart - 6 * dayMs) buckets.earlier.push(conv);
    else if (ts >= todayStart) buckets.today.push(conv);
    else if (ts >= todayStart - dayMs) buckets.yesterday.push(conv);
    else buckets.last7Days.push(conv);
  }

  const byUpdatedDesc = (a: ConversationItem, b: ConversationItem): number => {
    const ta = Date.parse(a.updated_at);
    const tb = Date.parse(b.updated_at);
    if (Number.isNaN(ta) && Number.isNaN(tb)) return 0;
    return Number.isNaN(ta) ? 1 : Number.isNaN(tb) ? -1 : tb - ta;
  };
  buckets.pinned.sort((a, b) => (pinnedOrder.get(a.id) ?? 0) - (pinnedOrder.get(b.id) ?? 0));
  for (const key of ["today", "yesterday", "last7Days", "earlier"] as const) buckets[key].sort(byUpdatedDesc);

  return BUCKET_ORDER.filter((b) => buckets[b].length > 0).map((bucket) => ({
    bucket,
    label: BUCKET_LABELS[bucket][isZh ? 0 : 1],
    conversations: buckets[bucket],
  }));
}

/** Formats a compact, tabular-friendly relative timestamp for a thread row. */
export function formatRelativeThreadTime(
  iso: string | null | undefined,
  options?: { now?: Date | number; locale?: LocaleId | string },
): string {
  if (!iso) return "";
  const target = new Date(iso);
  const targetMs = target.getTime();
  if (Number.isNaN(targetMs)) return "";

  const isZh = resolveEffectiveLocale(options?.locale) === "zh-CN";
  const nowDate = options?.now instanceof Date ? options.now : new Date(options?.now ?? Date.now());
  const diffMs = nowDate.getTime() - targetMs;
  if (diffMs >= -60_000 && diffMs < 60_000) return isZh ? "刚刚" : "Just now";
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return isZh ? `${mins} 分钟前` : `${mins}m`;
  }

  const todayStart = startOfLocalDay(nowDate);
  const dayMs = 86_400_000;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (targetMs >= todayStart && targetMs < todayStart + dayMs) {
    return `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  }
  if (targetMs >= todayStart - dayMs && targetMs < todayStart) return isZh ? "昨天" : "Yesterday";
  if (targetMs >= todayStart - 6 * dayMs && targetMs < todayStart) {
    const days = Math.max(2, Math.floor((todayStart - startOfLocalDay(target)) / dayMs));
    return isZh ? `${days} 天前` : `${days}d`;
  }
  const mmdd = `${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}`;
  return target.getFullYear() === nowDate.getFullYear() ? mmdd : `${target.getFullYear()}-${mmdd}`;
}

/** Formats a conversation transcript into portable GitHub-Flavored Markdown. */
export function formatConversationAsMarkdown(
  conversation: { title: string; updated_at?: string },
  messages: readonly ChatMessage[],
  options?: {
    compactions?: readonly CompactionRecord[];
    includeThinking?: boolean;
    includeToolCalls?: boolean;
    locale?: LocaleId | string;
  },
): string {
  const isZh = resolveEffectiveLocale(options?.locale) === "zh-CN";
  const includeThinking = Boolean(options?.includeThinking);
  const includeToolCalls = options?.includeToolCalls ?? true;
  const title = conversation.title.trim() || (isZh ? "未命名对话" : "Untitled Conversation");
  const lines: string[] = [`# ${title}`];
  if (conversation.updated_at?.trim()) {
    lines.push(isZh ? `> 更新时间：${conversation.updated_at}` : `> Updated: ${conversation.updated_at}`);
  }

  const inlineById = new Map(extractCompactionRecords(messages).map((rec) => [rec.id, rec]));
  const extraByAfterId = new Map<string, CompactionRecord[]>();
  for (const rec of options?.compactions ?? []) {
    if (inlineById.has(rec.id)) continue;
    const bucket = extraByAfterId.get(rec.afterMessageId) ?? [];
    bucket.push(rec);
    extraByAfterId.set(rec.afterMessageId, bucket);
  }
  const pushCompaction = (rec: CompactionRecord) => {
    const head = isZh ? `已压缩 ${rec.compactedCount} 条历史消息` : `Compacted ${rec.compactedCount} earlier messages`;
    lines.push("---", rec.summary ? `> **${head}**：${rec.summary}` : `> **${head}**`);
  };

  for (const msg of messages) {
    if (isCompactionMessage(msg)) {
      const rec = inlineById.get(msg.id);
      if (rec) pushCompaction(rec);
      continue;
    }
    const roleLabel =
      msg.role === "user"
        ? isZh ? "用户" : "User"
        : msg.role === "system"
          ? isZh ? "系统" : "System"
          : msg.bot_name?.trim() || (isZh ? "助手" : "Assistant");
    lines.push(`## ${roleLabel}${msg.created_at?.trim() ? ` (${msg.created_at})` : ""}`);
    if (includeThinking && msg.thinking?.trim()) {
      lines.push(`<details>\n<summary>${isZh ? "思考过程" : "Thinking"}</summary>\n\n${msg.thinking.trim()}\n</details>`);
    }
    if (includeToolCalls && msg.tool_calls && msg.tool_calls.length > 0) {
      lines.push(msg.tool_calls.map((tc) => `- \`${tc.name}\` [${tc.status}]${tc.summary?.trim() ? ` — ${tc.summary.trim()}` : ""}`).join("\n"));
    }
    if (msg.content.trim()) lines.push(msg.content.trim());
    for (const rec of extraByAfterId.get(msg.id) ?? []) pushCompaction(rec);
  }
  return `${lines.join("\n\n")}\n`;
}
