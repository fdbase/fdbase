/**
 * Pure workspace resource reference parsing (`fdb://`), `@mention` candidate filtering,
 * `/` slash command registry & parsing, auto-title derivation, thread time bucketing,
 * and Markdown transcript export for the FDBase NSH Agent Workbench.
 */
import { type LocaleId, resolvedLocale, resolveLocaleFromTag } from "../../lib/i18n";
import type { ChatMessage, ConversationItem, SkillSummary } from "../../lib/types";
import type { ToneIconName } from "../../ui";
import { type CompactionRecord, extractCompactionRecords, isCompactionMessage } from "./edgeEventReducer";

export type FdbResourceKind = "page" | "table" | "file";
export interface FdbResourceRef { uri: string; kind: FdbResourceKind; id: string; }

export type MentionCandidateGroup = "bot" | "workspace" | "local_file";
export interface MentionCandidate {
  id: string;
  group: MentionCandidateGroup;
  slug: string;
  label: string;
  subtitle?: string;
  resourceKind?: FdbResourceKind;
  insertText: string;
  /** True when this `local_file` candidate has uncommitted Git changes (prioritized in ranking). */
  gitChanged?: boolean;
  /** Relative repository path for `local_file` candidates. */
  path?: string;
}

export type SlashCommandGroup = "builtin" | "skill";
export type SlashCommandId = "new" | "compact" | "summarize" | "search" | "diff" | "terminal" | "preview" | "clear";
export interface SlashCommandSpec {
  id: SlashCommandId | string;
  command: string;
  title: string;
  description: string;
  aliases?: readonly string[];
  icon: ToneIconName;
  shortcut?: string;
  acceptsArgs?: boolean;
  group?: SlashCommandGroup;
  skillSlug?: string;
}
export interface SlashCommandInvocation {
  command: SlashCommandSpec;
  id: SlashCommandId | string;
  rawCommand: string;
  args: string;
}

export type ThreadTimeBucket = "pinned" | "today" | "yesterday" | "last7Days" | "earlier";
export interface ConversationTimeGroup {
  bucket: ThreadTimeBucket;
  label: string;
  conversations: ConversationItem[];
}

const FDB_RESOURCE_URI_RE = /(^|[^A-Za-z0-9_-])fdb:\/\/(page|table|file)\/([A-Za-z0-9._~/%-]+)/gi;

/** Extracts unique `fdb://page|table|file/<id>` references without swallowing trailing punctuation. */
export function extractFdbResourceRefs(content: string): FdbResourceRef[] {
  if (!content) return [];
  const refs: FdbResourceRef[] = [];
  const seen = new Set<string>();
  FDB_RESOURCE_URI_RE.lastIndex = 0;
  let match = FDB_RESOURCE_URI_RE.exec(content);
  while (match !== null) {
    const kind = match[2].toLowerCase() as FdbResourceKind;
    const rawId = match[3].replace(/[.,;:!?/]+$/, "");
    if (rawId) {
      const uri = `fdb://${kind}/${rawId}`;
      if (!seen.has(uri)) {
        seen.add(uri);
        refs.push({ uri, kind, id: rawId });
      }
    }
    match = FDB_RESOURCE_URI_RE.exec(content);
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

/**
 * ASCII email-local characters that immediately precede `@` in email addresses (e.g. `foo@bar.com`,
 * `a.b+c@domain.io`). Any OTHER preceding character — start-of-string, whitespace, punctuation, or
 * CJK characters (e.g. `请总结@周报`) — cleanly triggers `@mention`!
 */
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._%+-]/;

export interface ActiveAtMentionMatch {
  query: string;
  /** Index of `@` in `text`. */
  start: number;
  /** End index (exclusive) of the active `@query` span. */
  end: number;
}

/**
 * Extracts active `@query` ending at `cursorPos` (defaults to `text.length`).
 * - Triggers directly after CJK characters without a space (`请总结@周报` -> `"周报"`).
 * - Blocks email addresses (`foo@bar.com`, `a.b@c.com`) where an ASCII email-local char precedes `@`.
 */
export function extractAtMentionMatch(
  text: string,
  cursorPos = text.length,
): ActiveAtMentionMatch | null {
  if (!text) return null;
  const end = Math.max(0, Math.min(cursorPos, text.length));
  const beforeCursor = text.slice(0, end);
  const atIdx = beforeCursor.lastIndexOf("@");
  if (atIdx < 0) return null;

  // Query after `@` must not contain whitespace or another `@`.
  const query = beforeCursor.slice(atIdx + 1);
  if (/[\s@]/.test(query)) return null;

  // Block email-like tokens (`foo@bar.com`, `user_1@host`).
  if (atIdx > 0 && EMAIL_LOCAL_CHAR_RE.test(beforeCursor[atIdx - 1])) {
    return null;
  }

  return { query, start: atIdx, end };
}

/** Builds `local_file` `@mention` candidates with Git-changed files prioritized first. */
export function buildLocalFileMentionCandidates(
  files: readonly { path: string; gitChanged?: boolean; status?: string }[],
  locale?: LocaleId | string,
): MentionCandidate[] {
  const isZh = resolveEffectiveLocale(locale) === "zh-CN";
  const seen = new Set<string>();
  const normalized: { path: string; gitChanged: boolean; status?: string }[] = [];

  for (const item of files) {
    const clean = item.path.trim().replace(/^\/+/, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push({ path: clean, gitChanged: Boolean(item.gitChanged), status: item.status });
  }

  normalized.sort((a, b) => {
    if (a.gitChanged !== b.gitChanged) return a.gitChanged ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return normalized.map((item) => {
    const baseName = item.path.split("/").pop() || item.path;
    const statusSuffix = item.gitChanged
      ? isZh
        ? "Git 变更"
        : "Git changed"
      : "";
    return {
      id: `local:${item.path}`,
      group: "local_file",
      slug: baseName,
      label: baseName,
      subtitle: statusSuffix ? `${item.path} · ${statusSuffix}` : item.path,
      resourceKind: "file",
      insertText: `file://${item.path}`,
      gitChanged: item.gitChanged,
      path: item.path,
    };
  });
}

/** Filters and ranks `@mention` candidates (bots + workspace + local_file with Git-changed priority). */
export function filterMentionCandidates(
  candidates: readonly MentionCandidate[],
  query: string,
  limit?: number,
): MentionCandidate[] {
  const maxItems = limit !== undefined ? Math.max(0, Math.floor(limit)) : undefined;
  if (maxItems === 0) return [];
  const q = query.trim().replace(/^@+/, "").toLowerCase();
  if (!q) {
    // Keep Git-changed local files ahead of unchanged local files when unfiltered.
    const sorted = [...candidates].sort((a, b) => {
      if (a.group === "local_file" && b.group === "local_file") {
        if (Boolean(a.gitChanged) !== Boolean(b.gitChanged)) {
          return a.gitChanged ? -1 : 1;
        }
      }
      return 0;
    });
    return maxItems !== undefined ? sorted.slice(0, maxItems) : sorted;
  }

  return rankFiltered(
    candidates,
    (c) => {
      const slug = c.slug.toLowerCase();
      const label = c.label.toLowerCase();
      const pathLower = (c.path ?? "").toLowerCase();
      const gitBoost = c.group === "local_file" && c.gitChanged ? 0 : 0.25;
      if (slug === q || label === q) return 0 + gitBoost;
      if (slug.startsWith(q) || label.startsWith(q)) return 1 + gitBoost;
      if (slug.includes(q) || label.includes(q) || (pathLower && pathLower.includes(q))) {
        return 2 + gitBoost;
      }
      const sub = (c.subtitle ?? "").toLowerCase();
      const ins = c.insertText.toLowerCase();
      const kind = (c.resourceKind ?? "").toLowerCase();
      return sub.includes(q) || ins.includes(q) || (kind && kind.includes(q)) ? 3 + gitBoost : -1;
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
    group: "builtin",
  }));
}

/**
 * Normalizes a leading non-composing Chinese enumeration comma (`、`) into `/` (ZC-16).
 * Strictly applies only at index 0 (never modifies mid-sentence `、` or file paths).
 */
export function normalizeLeadingSlashAlias(input: string, isComposing = false): string {
  if (isComposing || !input) return input;
  if (input.startsWith("、")) {
    return `/${input.slice(1)}`;
  }
  return input;
}

/** Converts enabled Space Skills into `group: "skill"` slash commands (ZC-16). */
export function skillsToSlashCommands(
  skills: readonly Pick<SkillSummary, "id" | "slug" | "name" | "description" | "enabled">[],
  locale?: LocaleId | string,
): SlashCommandSpec[] {
  const isZh = resolveEffectiveLocale(locale) === "zh-CN";
  const out: SlashCommandSpec[] = [];
  const seen = new Set<string>();
  for (const sk of skills) {
    if (!sk.enabled) continue;
    const slug = sk.slug.trim().replace(/^\/+/, "");
    if (!slug || seen.has(slug.toLowerCase())) continue;
    seen.add(slug.toLowerCase());
    out.push({
      id: `skill:${slug}`,
      command: `/${slug}`,
      title: sk.name.trim() || slug,
      description: sk.description.trim() || (isZh ? "空间技能" : "Space skill"),
      aliases: [slug],
      icon: "sparkles",
      acceptsArgs: true,
      group: "skill",
      skillSlug: slug,
    });
  }
  return out;
}

/** Extracts active `/<token>` autocomplete query; returns null for plain text, paths, or args. */
export function extractSlashQuery(input: string, isComposing = false): string | null {
  if (isComposing) return null;
  const normalized = normalizeLeadingSlashAlias(input, false);
  const trimmedStart = normalized.trimStart();
  if (!trimmedStart.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_\u4e00-\u9fff-]*)$/.exec(trimmedStart);
  return match ? match[1] : null;
}

function scoreSlashCommandMatch(spec: SlashCommandSpec, q: string): number {
  const id = String(spec.id).toLowerCase();
  const cmd = spec.command.toLowerCase().replace(/^\/+/, "");
  const slug = (spec.skillSlug ?? "").toLowerCase();
  const aliases = (spec.aliases ?? []).map((a) => a.toLowerCase());
  if (cmd === q || id === q || slug === q || aliases.includes(q)) return 0;
  if (
    cmd.startsWith(q) ||
    id.startsWith(q) ||
    (slug && slug.startsWith(q)) ||
    aliases.some((a) => a.startsWith(q))
  ) {
    return 1;
  }
  if (
    cmd.includes(q) ||
    id.includes(q) ||
    (slug && slug.includes(q)) ||
    aliases.some((a) => a.includes(q)) ||
    spec.title.toLowerCase().includes(q)
  ) {
    return 2;
  }
  return spec.description.toLowerCase().includes(q) ? 3 : -1;
}

/** Filters slash commands by id, command, skill slug, alias, title, or description with relevance ranking. */
export function filterSlashCommands(commands: readonly SlashCommandSpec[], query: string): SlashCommandSpec[] {
  const q = query.trim().replace(/^\/+/, "").toLowerCase();
  if (!q) return [...commands];
  return rankFiltered(commands, (spec) => scoreSlashCommandMatch(spec, q));
}

/**
 * Filters grouped built-in commands & Space Skills and computes the cross-group best match index
 * (ZC-16) so keyboard highlight automatically lands on the strongest match even when it is a Skill.
 */
export function filterGroupedSlashCommands(
  commands: readonly SlashCommandSpec[],
  query: string,
): {
  builtin: SlashCommandSpec[];
  skills: SlashCommandSpec[];
  ordered: SlashCommandSpec[];
  bestMatchIndex: number;
} {
  const q = query.trim().replace(/^\/+/, "").toLowerCase();
  const builtinSrc = commands.filter((c) => (c.group ?? "builtin") !== "skill");
  const skillSrc = commands.filter((c) => c.group === "skill");

  const builtin = filterSlashCommands(builtinSrc, q);
  const skills = filterSlashCommands(skillSrc, q);
  const ordered = [...builtin, ...skills];

  if (!q || ordered.length === 0) {
    return { builtin, skills, ordered, bestMatchIndex: 0 };
  }

  let bestIdx = 0;
  let bestScore = Infinity;
  for (let i = 0; i < ordered.length; i += 1) {
    const score = scoreSlashCommandMatch(ordered[i], q);
    if (score >= 0 && score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return { builtin, skills, ordered, bestMatchIndex: bestIdx };
}

/** Parses a submitted `/command [args]` line against known slash commands, skills, and aliases. */
export function parseSlashInvocation(
  input: string,
  commands?: readonly SlashCommandSpec[],
): SlashCommandInvocation | null {
  const normalized = normalizeLeadingSlashAlias(input.trim(), false);
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(normalized);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const catalog = commands ?? getChatSlashCommands();
  const found = catalog.find(
    (s) =>
      s.command.toLowerCase().replace(/^\/+/, "") === token ||
      String(s.id).toLowerCase() === token ||
      (s.skillSlug ?? "").toLowerCase() === token ||
      (s.aliases ?? []).some((a) => a.toLowerCase() === token),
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
