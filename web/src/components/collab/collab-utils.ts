import type { CollabCommentV2, CollabGraphNode, CollabMentionUser } from "../../lib/api-gov-ops.ts";
import { buildFdbUri, formatFdbUriLabel, parseFdbUri } from "../../lib/navigation.ts";

export type CollabTab = "backlinks" | "comments" | "mentions";

export interface PickableEntity {
  uri: string;
  title: string;
  kind: string;
  spaceSlug?: string;
}

export interface ThreadedCommentGroup {
  root: CollabCommentV2;
  replies: CollabCommentV2[];
}

export interface PositionedGraphPeer {
  node: CollabGraphNode;
  x: number;
  y: number;
  label: string;
  shortLabel: string;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function extractMentionTokens(text: string): string[] {
  const matches = text.match(/@([^\s@,，。！？!?:;]+)/g) ?? [];
  const unique = new Set<string>();
  for (const m of matches) {
    const handle = m.slice(1).trim();
    if (handle) unique.add(handle);
  }
  return Array.from(unique);
}

export function resolveMentionUuids(
  body: string,
  mentionableUsers: ReadonlyArray<CollabMentionUser>,
): string[] {
  const tokens = extractMentionTokens(body);
  const mentionUuids: string[] = [];
  const seen = new Set<string>();
  for (const tk of tokens) {
    if (UUID_RE.test(tk) && !seen.has(tk)) {
      seen.add(tk);
      mentionUuids.push(tk);
      continue;
    }
    const lower = tk.toLowerCase();
    const hit = mentionableUsers.find(
      (u) => u.username.toLowerCase() === lower || u.display_name.toLowerCase() === lower,
    );
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      mentionUuids.push(hit.id);
    }
  }
  return mentionUuids;
}

export function normalizeCollabTargetUri(raw: string, fallbackSpaceSlug: string): string {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("fdb://")) return trimmed;
  const parsed = parseFdbUri(trimmed);
  if (!parsed || parsed.kind === "unknown") return trimmed;
  return buildFdbUri({
    spaceSlug: parsed.spaceSlug || fallbackSpaceSlug,
    kind: parsed.kind,
    target: parsed.target,
    subTarget: parsed.subTarget,
    fragment: parsed.fragment,
    provider: parsed.provider,
  });
}

export function formatEntityKindLabel(kind: string, isZh: boolean): string {
  switch (kind.toLowerCase()) {
    case "document":
    case "documents":
    case "file":
      return isZh ? "文件" : "File";
    case "table":
    case "tables":
      return isZh ? "业务表" : "Table";
    case "project":
    case "projects":
      return isZh ? "项目" : "Project";
    case "meeting":
    case "meetings":
      return isZh ? "会议" : "Meeting";
    case "approval":
    case "approvals":
      return isZh ? "审批" : "Approval";
    default:
      return kind;
  }
}

export function formatRelationLabel(relation: string | undefined, isZh: boolean): string {
  switch ((relation || "references").toLowerCase()) {
    case "references":
      return isZh ? "引用" : "References";
    case "derived_from":
      return isZh ? "衍生自" : "Derived from";
    case "evidence":
      return isZh ? "佐证" : "Evidence";
    case "related":
      return isZh ? "关联" : "Related";
    default:
      return relation || (isZh ? "关联" : "Related");
  }
}

export function formatTargetNoun(targetKind: string, isZh: boolean): string {
  if (targetKind === "file") return isZh ? "当前文件" : "this file";
  if (targetKind === "project") return isZh ? "当前项目" : "this project";
  if (targetKind === "meeting") return isZh ? "当前会议" : "this meeting";
  if (targetKind === "table" || targetKind === "record") {
    return isZh ? "当前业务表" : "this table";
  }
  if (targetKind === "approval") return isZh ? "当前审批" : "this approval";
  return isZh ? "当前条目" : "this item";
}

export function formatAnchorLabel(
  anchor: Record<string, unknown> | null | undefined,
): string | null {
  if (!anchor) return null;
  const label = anchor.label ?? anchor.range ?? anchor.line ?? anchor.page;
  if (typeof label === "string" && label.trim()) return label.trim();
  if (typeof label === "number") return `#${label}`;
  return null;
}

export function formatTimestamp(iso: string | undefined | null, locale: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function extractActiveMentionQuery(commentBody: string): string | null {
  const match = commentBody.match(/(?:^|\s)@([^\s@]*)$/);
  return match ? match[1] : null;
}

export function filterMentionSuggestions(
  mentionableUsers: ReadonlyArray<CollabMentionUser>,
  activeMentionQuery: string | null,
  limit = 6,
): CollabMentionUser[] {
  if (activeMentionQuery === null) return [];
  const q = activeMentionQuery.toLowerCase();
  return mentionableUsers
    .filter(
      (u) => !q || u.username.toLowerCase().includes(q) || u.display_name.toLowerCase().includes(q),
    )
    .slice(0, limit);
}

export function applyMentionInsert(commentBody: string, username: string): string {
  return commentBody.replace(/(^|\s)@[^\s@]*$/, `$1@${username} `);
}

export function buildUserNameMap(
  mentionableUsers: ReadonlyArray<CollabMentionUser>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const u of mentionableUsers) {
    map.set(u.id, u.display_name || u.username);
  }
  return map;
}

export function resolveMentionDisplay(
  comment: CollabCommentV2,
  mentionId: string,
  userNameMap: ReadonlyMap<string, string>,
  isZh: boolean,
): string {
  const matched = comment.mention_users?.find((u) => u.id === mentionId);
  if (matched) return matched.display_name || matched.username;
  const fromDir = userNameMap.get(mentionId);
  if (fromDir) return fromDir;
  if (UUID_RE.test(mentionId)) return isZh ? "团队成员" : "Member";
  return mentionId;
}

export function resolveAuthorDisplay(
  comment: CollabCommentV2,
  userNameMap: ReadonlyMap<string, string>,
  isZh: boolean,
): string {
  if (comment.author_name?.trim()) return comment.author_name.trim();
  if (comment.author_username?.trim()) return comment.author_username.trim();
  if (comment.author_id) {
    const fromDir = userNameMap.get(comment.author_id);
    if (fromDir) return fromDir;
  }
  return isZh ? "团队成员" : "Member";
}

export function groupThreadedComments(
  comments: ReadonlyArray<CollabCommentV2>,
  commentFilter: "all" | "open",
): ThreadedCommentGroup[] {
  const filtered = commentFilter === "open" ? comments.filter((c) => !c.resolved_at) : comments;
  const byId = new Map(filtered.map((c) => [c.id, c]));
  const repliesMap = new Map<string, CollabCommentV2[]>();
  const roots: CollabCommentV2[] = [];
  for (const c of filtered) {
    if (c.parent_id && byId.has(c.parent_id)) {
      const list = repliesMap.get(c.parent_id) ?? [];
      list.push(c);
      repliesMap.set(c.parent_id, list);
    } else {
      roots.push(c);
    }
  }
  return roots.map((root) => ({
    root,
    replies: repliesMap.get(root.id) ?? [],
  }));
}

export function computeGraphPeerPositions(
  nodes: ReadonlyArray<CollabGraphNode>,
  targetUri: string,
  options: { cx?: number; cy?: number; rx?: number; ry?: number; maxPeers?: number } = {},
): PositionedGraphPeer[] {
  const cx = options.cx ?? 170;
  const cy = options.cy ?? 115;
  const rx = options.rx ?? 118;
  const ry = options.ry ?? 76;
  const maxPeers = options.maxPeers ?? 8;
  const peers = nodes.filter((n) => n.uri !== targetUri).slice(0, maxPeers);
  return peers.map((node, idx) => {
    const angle = (idx / peers.length) * Math.PI * 2 - Math.PI / 2;
    const x = cx + Math.cos(angle) * rx;
    const y = cy + Math.sin(angle) * ry;
    const label = node.title || formatFdbUriLabel(node.uri);
    const shortLabel = label.length > 12 ? `${label.slice(0, 11)}…` : label;
    return { node, x, y, label, shortLabel };
  });
}
