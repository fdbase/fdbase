/**
 * Shared types and pure formatting/matching helpers extracted from `ZCodeComposer.tsx` (`<= 240L`).
 */
import type { ExecutionPermissionMode, ReasoningEffortLevel } from "../../lib/types";
import { resolveFileIconKind, type ToneIconName } from "../../ui";
import { insertAtMention } from "../bots/botsData";
import { appendMentionToken } from "./agentState";
import type { WorkspaceRefItem } from "./chatWorkspaceRefs";
import {
  type ComposerAttachment,
  type LegacyAttachmentLike,
  normalizeComposerAttachment,
} from "./composerAttachments";
import type { ComposerSlashCommand } from "./SlashCommandPopover";

export type ComposerAttachmentKind = "image" | "pdf" | "code" | "file" | "clipboard-text";

export interface ComposerAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: ComposerAttachmentKind;
  uploading?: boolean;
  uploadError?: string | null;
  uri?: string;
}

export type ComposerMentionGroup = "bot" | "workspace";
export type ComposerMentionResourceKind = "page" | "table" | "file";

export interface ComposerMentionOption {
  slug: string;
  label: string;
  subtitle?: string;
  testID: string;
  group?: ComposerMentionGroup;
  resourceKind?: ComposerMentionResourceKind;
  insertText?: string;
}

export interface ComposerSendPayloadMeta {
  attachments: ComposerAttachment[];
  contextRefs: WorkspaceRefItem[];
  permissionMode?: ExecutionPermissionMode;
}

export const EFFORT_KEYS: Record<
  ReasoningEffortLevel,
  "agent.effort.off" | "agent.effort.low" | "agent.effort.medium" | "agent.effort.high" | "agent.effort.auto"
> = {
  off: "agent.effort.off",
  low: "agent.effort.low",
  medium: "agent.effort.medium",
  high: "agent.effort.high",
  auto: "agent.effort.auto",
};

/** Formats attachment byte size into crisp tabular-friendly text (e.g. `512 B`, `4.2 KB`, `1.8 MB`). */
export function formatAttachmentSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return "";
  }
  if (sizeBytes < 1024) {
    return `${Math.round(sizeBytes)} B`;
  }
  if (sizeBytes < 1024 * 1024) {
    const kb = sizeBytes / 1024;
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
  }
  const mb = sizeBytes / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/** Maps an attachment's name and optional `kind` to a filename recognized by `FileTypeIcon`. */
export function resolveAttachmentIconName(
  att: Pick<ComposerAttachmentItem, "id" | "name"> & { kind?: string },
): string {
  const name = (att.name || "").trim();
  if (name && resolveFileIconKind(name) !== "file") {
    return name;
  }
  switch (att.kind) {
    case "image":
      return "attachment.png";
    case "pdf":
      return "attachment.pdf";
    case "code":
      return "attachment.ts";
    default:
      return name || "attachment.bin";
  }
}

/** Extracts active `/query` prefix when input starts with `/` on a single line without whitespace. */
export function extractComposerSlashQuery(text: string): string | null {
  if (!text.startsWith("/")) return null;
  if (/[\s\r\n]/.test(text)) return null;
  return text.slice(1);
}

/** Filters slash commands by command slug, id, title, or description (case-insensitive). */
export function filterComposerSlashCommands(
  commands: readonly ComposerSlashCommand[],
  query: string,
): ComposerSlashCommand[] {
  const q = query.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return [...commands];
  return commands.filter((item) => {
    const cmd = item.command.toLowerCase().replace(/^\/+/, "");
    return (
      cmd.includes(q) ||
      item.id.toLowerCase().includes(q) ||
      item.title.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
    );
  });
}

/** Matches a submitted `/command [args]` line against configured slash commands. */
export function matchSlashSubmission(
  text: string,
  commands: readonly ComposerSlashCommand[],
): { command: ComposerSlashCommand; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || commands.length === 0) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const args = (match[2] ?? "").trim();
  const hit = commands.find(
    (c) =>
      c.command.toLowerCase().replace(/^\/+/, "") === token ||
      c.id.toLowerCase() === token,
  );
  return hit ? { command: hit, args } : null;
}

/** Extracts trailing `@query` token (ASCII or CJK/Unicode, no whitespace) at end of input. */
export function extractComposerMentionQuery(text: string): string | null {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text);
  return match ? match[1] : null;
}

/** Inserts a mention option, preferring `option.insertText` over `@slug`. */
export function insertMentionOption(
  text: string,
  option: ComposerMentionOption,
  autoMentionTrigger: boolean,
): string {
  const custom = option.insertText?.trim();
  if (custom) {
    if (autoMentionTrigger && /(?:^|\s)@[^\s@]*$/.test(text)) {
      return text.replace(/(^|\s)@[^\s@]*$/, (_, lead: string) => `${lead}${custom} `);
    }
    const sep = text.length === 0 || /\s$/.test(text) ? "" : " ";
    return `${text}${sep}${custom} `;
  }
  if (autoMentionTrigger) {
    if (/(?:^|\s)@[^\s@]*$/.test(text)) {
      const clean = option.slug.replace(/^@+/, "");
      return text.replace(/(^|\s)@[^\s@]*$/, (_, lead: string) => `${lead}@${clean} `);
    }
    return insertAtMention(text, option.slug);
  }
  return appendMentionToken(text, option.slug);
}

export function resolveMentionIconName(opt: ComposerMentionOption): ToneIconName {
  if (opt.group === "workspace" || opt.resourceKind) {
    if (opt.resourceKind === "page") return "file-text";
    if (opt.resourceKind === "table") return "table-2";
    return "file";
  }
  return opt.slug === "all" ? "users" : "sparkles";
}

export function normalizeAnyAttachment(
  item: ComposerAttachment | LegacyAttachmentLike | ComposerAttachmentItem,
): ComposerAttachment & { rawKind?: string } {
  const rawKind = item.kind;
  const mappedKind: ComposerAttachment["kind"] =
    rawKind === "image" ||
    rawKind === "clipboard-text" ||
    rawKind === "directory" ||
    rawKind === "link"
      ? rawKind
      : "file";
  const isUploading = "uploading" in item && Boolean(item.uploading);
  const uploadErr =
    "uploadError" in item && typeof item.uploadError === "string" ? item.uploadError : undefined;
  const base = normalizeComposerAttachment({
    ...item,
    kind: mappedKind,
    status:
      "status" in item && item.status
        ? item.status
        : isUploading
          ? "uploading"
          : uploadErr
            ? "error"
            : "ready",
    errorMessage: "errorMessage" in item && item.errorMessage ? item.errorMessage : uploadErr,
  });
  return { ...base, rawKind };
}
