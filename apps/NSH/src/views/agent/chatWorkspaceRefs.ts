/**
 * chatWorkspaceRefs — Multi-source `@` CJK no-space trigger detection (email-safe),
 * Space Page/Table/File + `@bot` + local Git-prioritized file reference registry,
 * and leading `/` + Chinese `、` alias Slash command & Skills resolver (ZC-07 / ZC-16).
 */
import { t } from "../../lib/i18n";
import { composerLocaleText } from "./composerDraftStore";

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
