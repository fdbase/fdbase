import {
  ArrowDownLeft,
  ArrowUpRight,
  AtSign,
  Briefcase,
  CheckCircle2,
  CornerDownRight,
  FileText,
  GitFork,
  Link2,
  List,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Table2,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneHoverHighlight } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData } from "@/lib/api-data";
import {
  apiGovOps,
  type CollabBacklinkV2,
  type CollabCommentV2,
  type CollabGraphNode,
  type CollabMentionUser,
} from "@/lib/api-gov-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  type FdbNavigateHandler,
  buildFdbUri,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";

export interface CollabDrawerProps {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  targetUri: string;
  targetTitle?: string;
  onOpenUri?: (uri: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  currentUserId?: string;
}

type CollabTab = "backlinks" | "comments" | "mentions";

interface PickableEntity {
  uri: string;
  title: string;
  kind: string;
  spaceSlug?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractMentionTokens(text: string): string[] {
  const matches = text.match(/@([^\s@,，。！？!?:;]+)/g) ?? [];
  const unique = new Set<string>();
  for (const m of matches) {
    const handle = m.slice(1).trim();
    if (handle) unique.add(handle);
  }
  return Array.from(unique);
}

function normalizeCollabTargetUri(raw: string, fallbackSpaceSlug: string): string {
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

function formatEntityKindLabel(kind: string, isZh: boolean): string {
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

function formatRelationLabel(relation: string | undefined, isZh: boolean): string {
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

function formatAnchorLabel(anchor: Record<string, unknown> | null | undefined): string | null {
  if (!anchor) return null;
  const label = anchor.label ?? anchor.range ?? anchor.line ?? anchor.page;
  if (typeof label === "string" && label.trim()) return label.trim();
  if (typeof label === "number") return `#${label}`;
  return null;
}

function formatTimestamp(iso: string | undefined | null, locale: string): string | null {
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

function BacklinkMiniGraph({
  targetUri,
  targetLabel,
  nodes,
  onSelectUri,
  isZh,
}: {
  targetUri: string;
  targetLabel: string;
  nodes: CollabGraphNode[];
  onSelectUri?: (uri: string) => void;
  isZh: boolean;
}) {
  const peers = nodes.filter((n) => n.uri !== targetUri).slice(0, 8);
  if (peers.length === 0) {
    return (
      <ToneEmptyState
        compact
        illustration="inbox"
        title={isZh ? "暂无关联内容" : "No linked items yet"}
      />
    );
  }

  const cx = 170;
  const cy = 115;
  const rx = 118;
  const ry = 76;

  return (
    <ToneCard variant="subtle" radius="md" className="p-2">
      <svg
        viewBox="0 0 340 230"
        className="h-56 w-full"
        role="img"
        aria-label={isZh ? "双链关系图" : "Backlink graph"}
      >
        {peers.map((peer, idx) => {
          const angle = (idx / peers.length) * Math.PI * 2 - Math.PI / 2;
          const px = cx + Math.cos(angle) * rx;
          const py = cy + Math.sin(angle) * ry;
          return (
            <line
              key={`edge-${peer.uri}`}
              x1={cx}
              y1={cy}
              x2={px}
              y2={py}
              stroke="var(--tone-border-strong)"
              strokeWidth="1.2"
              strokeDasharray="3 3"
            />
          );
        })}

        {/* Center node */}
        <g>
          <rect
            x={cx - 56}
            y={cy - 15}
            width={112}
            height={30}
            rx={15}
            fill="var(--tone-primary)"
          />
          <text
            x={cx}
            y={cy + 4}
            textAnchor="middle"
            fill="var(--tone-ink-on-primary)"
            fontSize="12"
            fontWeight="600"
          >
            {targetLabel.length > 14 ? `${targetLabel.slice(0, 13)}…` : targetLabel}
          </text>
        </g>

        {/* Peer nodes */}
        {peers.map((peer, idx) => {
          const angle = (idx / peers.length) * Math.PI * 2 - Math.PI / 2;
          const px = cx + Math.cos(angle) * rx;
          const py = cy + Math.sin(angle) * ry;
          const label = peer.title || formatFdbUriLabel(peer.uri);
          const short = label.length > 12 ? `${label.slice(0, 11)}…` : label;
          return (
            <g
              key={peer.uri}
              className={onSelectUri ? "cursor-pointer" : undefined}
              onClick={() => onSelectUri?.(peer.uri)}
            >
              <rect
                x={px - 48}
                y={py - 12}
                width={96}
                height={24}
                rx={12}
                fill="var(--tone-bg-surface)"
                stroke="var(--tone-border-strong)"
                strokeWidth="1"
              />
              <text x={px} y={py + 3.5} textAnchor="middle" fill="var(--tone-ink)" fontSize="12">
                {short}
              </text>
            </g>
          );
        })}
      </svg>
    </ToneCard>
  );
}

export function CollabDrawer({
  open,
  onClose,
  spaceSlug,
  targetUri,
  targetTitle,
  onOpenUri,
  onNavigateUri,
  currentUserId,
}: CollabDrawerProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const navigateHandler = onNavigateUri ?? onOpenUri;

  const [tab, setTab] = useState<CollabTab>("backlinks");
  const [tabDirection, setTabDirection] = useState(1);
  const [backlinkMode, setBacklinkMode] = useState<"list" | "graph">("list");
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [inbound, setInbound] = useState<CollabBacklinkV2[]>([]);
  const [outbound, setOutbound] = useState<CollabBacklinkV2[]>([]);
  const [graphNodes, setGraphNodes] = useState<CollabGraphNode[]>([]);
  const [comments, setComments] = useState<CollabCommentV2[]>([]);
  const [mentionsInbox, setMentionsInbox] = useState<CollabCommentV2[]>([]);
  const [mentionableUsers, setMentionableUsers] = useState<CollabMentionUser[]>([]);

  // Federated entity picker for backlinks (replaces 24-request recursive file crawl!)
  const [entityQuery, setEntityQuery] = useState("");
  const [entitySearchState, setEntitySearchState] = useState<{
    key: string;
    hits: PickableEntity[];
  }>({ key: "", hits: [] });
  const [selectedEntity, setSelectedEntity] = useState<PickableEntity | null>(null);
  const [relation, setRelation] = useState("references");
  const [addingLink, setAddingLink] = useState(false);
  const [deletingLinkId, setDeletingLinkId] = useState<string | null>(null);

  // Comment composer + threaded replies + @mention autocomplete
  const [commentFilter, setCommentFilter] = useState<"all" | "open">("all");
  const [commentBody, setCommentBody] = useState("");
  const [anchorText, setAnchorText] = useState("");
  const [replyTarget, setReplyTarget] = useState<CollabCommentV2 | null>(null);
  const [postingComment, setPostingComment] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [pendingDeleteComment, setPendingDeleteComment] = useState<CollabCommentV2 | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);

  const targetIdentity = `${spaceSlug}\0${targetUri}`;
  const currentKey = open && spaceSlug && targetUri ? `${targetIdentity}\0${refreshTick}` : null;
  const loading = currentKey !== null && loadedKey !== currentKey;
  const [prevTargetIdentity, setPrevTargetIdentity] = useState(targetIdentity);

  if (prevTargetIdentity !== targetIdentity) {
    setPrevTargetIdentity(targetIdentity);
    setError(null);
    setSelectedEntity(null);
    setEntityQuery("");
    setCommentBody("");
    setAnchorText("");
    setReplyTarget(null);
    setPendingDeleteComment(null);
    setInbound([]);
    setOutbound([]);
    setGraphNodes([]);
    setComments([]);
  }

  const triggerReload = useCallback(() => {
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  // Resource-aware terminology (fixes #174: project/meeting/table no longer say "当前文件")
  const targetKind = useMemo(() => parseFdbUri(targetUri)?.kind ?? "resource", [targetUri]);
  const targetNoun = useMemo(() => {
    if (targetKind === "file") return isZh ? "当前文件" : "this file";
    if (targetKind === "project") return isZh ? "当前项目" : "this project";
    if (targetKind === "meeting") return isZh ? "当前会议" : "this meeting";
    if (targetKind === "table" || targetKind === "record")
      return isZh ? "当前业务表" : "this table";
    if (targetKind === "approval") return isZh ? "当前审批" : "this approval";
    return isZh ? "当前条目" : "this item";
  }, [isZh, targetKind]);

  // Load backlinks, comments, mentionable users, and @me inbox
  useEffect(() => {
    if (!currentKey) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      apiGovOps.listBacklinksV2(spaceSlug, targetUri, controller.signal),
      apiGovOps.listCommentsV2(spaceSlug, targetUri, controller.signal),
      apiGovOps.listMentionableUsers(spaceSlug, "", controller.signal).catch(() => []),
      apiGovOps.listMentionsInbox(false, controller.signal).catch(() => []),
    ])
      .then(([linksRes, commentsRes, usersRes, inboxRes]) => {
        if (!active) return;
        setInbound(linksRes.inbound);
        setOutbound(linksRes.outbound);
        setGraphNodes(linksRes.nodes);
        setComments(commentsRes);
        setMentionableUsers(usersRes);
        setMentionsInbox(inboxRes);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, t, "collab.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedKey(currentKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [currentKey, spaceSlug, t, targetUri]);

  // Debounced cross-space federated entity search for adding backlinks (replaces recursive crawl)
  const trimmedEntityQuery = entityQuery.trim();
  const shouldSearchEntities =
    open && tab === "backlinks" && !selectedEntity && !trimmedEntityQuery.startsWith("fdb://");
  const entitySearchKey = shouldSearchEntities ? `${targetUri}\0${trimmedEntityQuery}` : "";

  useEffect(() => {
    if (!shouldSearchEntities) return;
    let active = true;
    const controller = new AbortController();
    const key = entitySearchKey;
    const q = trimmedEntityQuery;
    const timer = window.setTimeout(
      () => {
        apiGovOps
          .searchFederated({
            q: q || "",
            types: "documents,tables,projects,meetings,approvals",
            limit: 10,
            signal: controller.signal,
          })
          .then((res) => {
            if (!active) return;
            setEntitySearchState({
              key,
              hits: res.items
                .filter((hit) => hit.uri && hit.uri !== targetUri)
                .map((hit) => ({
                  uri: hit.uri,
                  title: hit.title || formatFdbUriLabel(hit.uri),
                  kind: hit.type,
                  spaceSlug: hit.space_slug,
                })),
            });
          })
          .catch(() => {
            if (active) setEntitySearchState({ key, hits: [] });
          });
      },
      q ? 180 : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [entitySearchKey, shouldSearchEntities, targetUri, trimmedEntityQuery]);

  const entityHits =
    shouldSearchEntities && entitySearchState.key === entitySearchKey ? entitySearchState.hits : [];
  const searchingEntities = shouldSearchEntities && entitySearchState.key !== entitySearchKey;

  // Active @mention autocomplete trigger detection
  const activeMentionQuery = useMemo(() => {
    const match = commentBody.match(/(?:^|\s)@([^\s@]*)$/);
    return match ? match[1] : null;
  }, [commentBody]);

  const mentionSuggestions = useMemo(() => {
    if (activeMentionQuery === null) return [];
    const q = activeMentionQuery.toLowerCase();
    return mentionableUsers
      .filter(
        (u) =>
          !q || u.username.toLowerCase().includes(q) || u.display_name.toLowerCase().includes(q),
      )
      .slice(0, 6);
  }, [activeMentionQuery, mentionableUsers]);

  function insertMentionHandle(user: CollabMentionUser) {
    setCommentBody((prev) => prev.replace(/(^|\s)@[^\s@]*$/, `$1@${user.username} `));
    commentInputRef.current?.focus();
  }

  const userNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of mentionableUsers) {
      map.set(u.id, u.display_name || u.username);
    }
    return map;
  }, [mentionableUsers]);

  function resolveMentionDisplay(comment: CollabCommentV2, mentionId: string): string {
    const matched = comment.mention_users?.find((u) => u.id === mentionId);
    if (matched) return matched.display_name || matched.username;
    const fromDir = userNameMap.get(mentionId);
    if (fromDir) return fromDir;
    if (UUID_RE.test(mentionId)) return isZh ? "团队成员" : "Member";
    return mentionId;
  }

  function resolveAuthorDisplay(comment: CollabCommentV2): string {
    if (comment.author_name?.trim()) return comment.author_name.trim();
    if (comment.author_username?.trim()) return comment.author_username.trim();
    if (comment.author_id) {
      const fromDir = userNameMap.get(comment.author_id);
      if (fromDir) return fromDir;
    }
    return isZh ? "团队成员" : "Member";
  }

  const tabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<CollabTab>>>(
    () => [
      {
        value: "backlinks",
        label: `${isZh ? "双向链接" : "Backlinks"} (${inbound.length + outbound.length})`,
      },
      { value: "comments", label: `${isZh ? "批注讨论" : "Comments"} (${comments.length})` },
      {
        value: "mentions",
        label: `${isZh ? "@我的" : "@Me"}${mentionsInbox.length > 0 ? ` (${mentionsInbox.length})` : ""}`,
      },
    ],
    [comments.length, inbound.length, isZh, mentionsInbox.length, outbound.length],
  );

  const backlinkModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"list" | "graph">>>(
    () => [
      {
        value: "list",
        label: isZh ? "列表" : "List",
        icon: <List className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        value: "graph",
        label: isZh ? "关系图" : "Graph",
        icon: (
          <GitFork className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
    ],
    [isZh],
  );

  const handleTabChange = useCallback(
    (next: CollabTab) => {
      const order: CollabTab[] = ["backlinks", "comments", "mentions"];
      setTabDirection(order.indexOf(next) >= order.indexOf(tab) ? 1 : -1);
      setTab(next);
    },
    [tab],
  );

  const relationOptions: ReadonlyArray<ToneSelectOption> = [
    { value: "references", label: isZh ? "引用" : "References" },
    { value: "derived_from", label: isZh ? "衍生自" : "Derived from" },
    { value: "evidence", label: isZh ? "佐证" : "Evidence" },
    { value: "related", label: isZh ? "关联" : "Related" },
  ];

  async function handleAddBacklink(overrideUri?: string) {
    if (addingLink) return;
    const raw = (overrideUri ?? selectedEntity?.uri ?? "").trim() || entityQuery.trim();
    if (!raw) return;
    const normalizedUri = normalizeCollabTargetUri(raw, spaceSlug);
    setAddingLink(true);
    setError(null);
    try {
      await api.createBacklink(spaceSlug, {
        from_uri: targetUri,
        to_uri: normalizedUri,
        relation,
      });
      setSelectedEntity(null);
      setEntityQuery("");
      toneToast.success(isZh ? "已创建双向关联" : "Backlink created");
      triggerReload();
    } catch (err) {
      setError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setAddingLink(false);
    }
  }

  async function handleDeleteBacklink(link: CollabBacklinkV2) {
    if (!link.id || deletingLinkId) return;
    setDeletingLinkId(link.id);
    setError(null);
    try {
      await apiData.deleteBacklink(spaceSlug, link.id);
      setInbound((prev) => prev.filter((l) => l.id !== link.id));
      setOutbound((prev) => prev.filter((l) => l.id !== link.id));
      toneToast.success(isZh ? "已移除关联" : "Backlink removed", {
        action: {
          label: isZh ? "撤销" : "Undo",
          onClick: () => {
            void api
              .createBacklink(spaceSlug, {
                from_uri: link.from_uri,
                to_uri: link.to_uri,
                relation: link.relation || "references",
              })
              .then(() => triggerReload())
              .catch(() => {});
          },
        },
      });
    } catch (err) {
      setError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setDeletingLinkId(null);
    }
  }

  async function handlePostComment() {
    if (postingComment) return;
    const body = commentBody.trim();
    if (!body) return;
    setPostingComment(true);
    setError(null);
    try {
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
      const created = await apiGovOps.createCommentV2(spaceSlug, {
        target_uri: targetUri,
        parent_id: replyTarget?.id,
        body,
        mentions: mentionUuids,
        anchor_json: anchorText.trim() ? { label: anchorText.trim() } : undefined,
      });
      setComments((prev) => [...prev, created]);
      setCommentBody("");
      setAnchorText("");
      setReplyTarget(null);
      toneToast.success(isZh ? "评论已发布" : "Comment posted");
    } catch (err) {
      setError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setPostingComment(false);
    }
  }

  async function handleToggleResolved(comment: CollabCommentV2) {
    if (resolvingId) return;
    const nextResolved = !comment.resolved_at;
    setResolvingId(comment.id);
    setError(null);
    try {
      const updated = nextResolved
        ? ((await api.resolveComment(comment.id)) as unknown as CollabCommentV2)
        : await apiGovOps.toggleCommentResolved(comment.id, false);
      setComments((prev) =>
        prev.map((c) =>
          c.id === comment.id
            ? {
                ...c,
                ...updated,
                resolved_at: nextResolved ? updated.resolved_at || new Date().toISOString() : null,
              }
            : c,
        ),
      );
      toneToast.success(
        nextResolved
          ? isZh
            ? "已标记解决"
            : "Marked resolved"
          : isZh
            ? "已重新打开讨论"
            : "Discussion reopened",
      );
    } catch (err) {
      setError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setResolvingId(null);
    }
  }

  async function handleSaveCommentEdit(commentId: string, nextBody: string) {
    const trimmed = nextBody.trim();
    if (!trimmed) return;
    setError(null);
    const updated = await apiData.updateComment(commentId, trimmed);
    setComments((prev) =>
      prev.map((c) =>
        c.id === commentId ? { ...c, ...updated, body: updated?.body ?? trimmed } : c,
      ),
    );
    toneToast.success(isZh ? "评论已更新" : "Comment updated");
  }

  async function handleDeleteComment(commentId: string) {
    if (deletingCommentId) return;
    setDeletingCommentId(commentId);
    setError(null);
    try {
      await apiData.deleteComment(commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId && c.parent_id !== commentId));
      setPendingDeleteComment(null);
      toneToast.success(isZh ? "评论已删除" : "Comment deleted");
    } catch (err) {
      setError(formatHumanError(err, t, "collab.loadFailed").message);
    } finally {
      setDeletingCommentId(null);
    }
  }

  // Group comments into parent threads + nested replies
  const threadedComments = useMemo(() => {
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
  }, [commentFilter, comments]);

  const effectiveTarget =
    selectedEntity?.uri.trim() ||
    (entityQuery.trim().startsWith("fdb://") ? entityQuery.trim() : "");

  function renderLinkRow(link: CollabBacklinkV2, direction: "in" | "out") {
    const peerUri = direction === "in" ? link.from_uri : link.to_uri;
    const peerTitle = direction === "in" ? link.from_title : link.to_title;
    const label = peerTitle || formatFdbUriLabel(peerUri);
    const isClickable = Boolean(navigateHandler && peerUri.startsWith("fdb://"));

    return (
      <div
        key={link.id || `${direction}-${link.from_uri}-${link.to_uri}`}
        className="group flex items-center justify-between gap-2 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {direction === "in" ? (
            <ArrowDownLeft
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ) : (
            <ArrowUpRight
              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          )}
          {isClickable ? (
            <ToneButton
              variant="link"
              size="xs"
              onClick={() => {
                navigateHandler?.(peerUri);
                onClose();
              }}
              className="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
              title={peerUri}
            >
              <span className="truncate">{label}</span>
            </ToneButton>
          ) : (
            <span
              className="truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
              title={peerUri}
            >
              {label}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ToneBadge tone="neutral">{formatRelationLabel(link.relation, isZh)}</ToneBadge>
          {link.id && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={deletingLinkId === link.id}
              aria-label={isZh ? "移除关联" : "Remove backlink"}
              onClick={() => void handleDeleteBacklink(link)}
              className="tone-hover-reveal tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Unlink className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>
    );
  }

  function renderCommentCard(comment: CollabCommentV2, isReply = false) {
    const isResolved = Boolean(comment.resolved_at);
    const anchorLabel = formatAnchorLabel(comment.anchor_json);
    const tsLabel = formatTimestamp(comment.created_at, locale);
    const authorName = resolveAuthorDisplay(comment);
    const canModify = currentUserId
      ? Boolean(comment.author_id && comment.author_id === currentUserId)
      : !comment.author_id;

    return (
      <ToneCard
        key={comment.id}
        variant={isReply ? "subtle" : "default"}
        radius="md"
        className={toneCn(
          isReply && "ml-4 border-l-2 border-l-[var(--tone-border-strong)] sm:ml-6",
          isResolved && "opacity-75",
        )}
      >
        <ToneCardContent className="space-y-2 p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <ToneAvatar name={authorName} size="xs" locale={toneLocale} />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                    {authorName}
                  </span>
                  {anchorLabel && (
                    <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      · {anchorLabel}
                    </span>
                  )}
                  {isResolved && (
                    <ToneBadge tone="success">{isZh ? "已解决" : "Resolved"}</ToneBadge>
                  )}
                </div>
                {tsLabel && (
                  <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {tsLabel}
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {!isReply && (
                <ToneButton
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setReplyTarget(comment);
                    commentInputRef.current?.focus();
                  }}
                >
                  <CornerDownRight
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "回复" : "Reply"}
                </ToneButton>
              )}
              <ToneButton
                variant="ghost"
                size="xs"
                loading={resolvingId === comment.id}
                onClick={() => void handleToggleResolved(comment)}
              >
                {isResolved ? (
                  <>
                    <RotateCcw
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {isZh ? "重开" : "Reopen"}
                  </>
                ) : (
                  <>
                    <CheckCircle2
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {isZh ? "解决" : "Resolve"}
                  </>
                )}
              </ToneButton>
              {canModify && (
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  loading={deletingCommentId === comment.id}
                  aria-label={isZh ? "删除评论" : "Delete comment"}
                  onClick={() => setPendingDeleteComment(comment)}
                  className="h-7 w-7 text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                >
                  <Trash2
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              )}
            </div>
          </div>

          {canModify ? (
            <ToneInlineEdit
              multiline
              rows={2}
              value={comment.body}
              allowEmpty={false}
              showControls
              showEditIcon
              locale={toneLocale}
              aria-label={isZh ? "编辑评论" : "Edit comment"}
              displayClassName="tn-prose-cjk px-0 py-0.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-secondary)]"
              onSave={async (nextBody) => {
                await handleSaveCommentEdit(comment.id, nextBody);
              }}
            />
          ) : (
            <p className="tn-prose-cjk whitespace-pre-wrap text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {comment.body}
            </p>
          )}

          {comment.mentions.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {comment.mentions.map((mentionId) => (
                <ToneBadge key={mentionId} tone="info">
                  @{resolveMentionDisplay(comment, mentionId)}
                </ToneBadge>
              ))}
            </div>
          )}
        </ToneCardContent>
      </ToneCard>
    );
  }

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={targetTitle ? `${t("collab.title")} · ${targetTitle}` : t("collab.title")}
      locale={toneLocale}
    >
      <div className="space-y-4">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
              {targetTitle || formatFdbUriLabel(targetUri)}
            </span>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={loading}
              onClick={triggerReload}
              aria-label={t("common.refresh")}
              className="tone-touch-target shrink-0"
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </div>
          <ToneL2Disclosure
            label={t("l2.advancedIdentifier")}
            copyValue={targetUri}
            locale={toneLocale}
          >
            <code className="block break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              {targetUri}
            </code>
          </ToneL2Disclosure>
          <ToneSeparator />
        </div>

        <ToneSegmentedControl
          aria-label={t("collab.title")}
          size="sm"
          options={tabOptions}
          value={tab}
          onChange={handleTabChange}
          className="tone-tabular max-w-full"
        />

        {error && (
          <ToneAlert
            tone="destructive"
            title={isZh ? "协作数据加载失败" : "Collaboration error"}
            locale={toneLocale}
            dismissible
            onDismiss={() => setError(null)}
            action={
              <ToneButton variant="secondary" size="xs" onClick={triggerReload}>
                {t("common.refresh")}
              </ToneButton>
            }
          >
            {error}
          </ToneAlert>
        )}

        {loading && inbound.length === 0 && outbound.length === 0 && comments.length === 0 ? (
          <div role="status" aria-busy="true" className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : (
          <ToneTransitionPanel activeKey={tab} direction={tabDirection}>
            {tab === "backlinks" ? (
              <div className="space-y-5">
                {/* Cross-space Federated Entity Picker */}
                <div className="space-y-2.5">
                  <ToneCollapse open={Boolean(selectedEntity)} unmountOnExit>
                    {selectedEntity && (
                      <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <Link2
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                            {selectedEntity.title}
                          </span>
                          <ToneBadge tone="neutral">
                            {formatEntityKindLabel(selectedEntity.kind, isZh)}
                          </ToneBadge>
                        </div>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isZh ? "清除已选" : "Clear selected"}
                          onClick={() => setSelectedEntity(null)}
                          className="h-6 w-6 shrink-0"
                        >
                          <X
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    )}
                  </ToneCollapse>

                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                      <ToneInput
                        size="sm"
                        clearable
                        value={entityQuery}
                        onChange={(e) => {
                          if (selectedEntity) setSelectedEntity(null);
                          setEntityQuery(e.target.value);
                        }}
                        onClear={() => {
                          setSelectedEntity(null);
                          setEntityQuery("");
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !isImeComposing(e)) {
                            e.preventDefault();
                            if (effectiveTarget) void handleAddBacklink(effectiveTarget);
                          }
                        }}
                        placeholder={
                          isZh
                            ? "跨空间搜索文件、业务表、会议或项目…"
                            : "Search files, tables, meetings, or projects…"
                        }
                        aria-label={isZh ? "关联目标" : "Link target"}
                        leadingIcon={
                          <Search
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        }
                      />
                    </div>
                    <div className="w-full shrink-0 sm:w-28">
                      <ToneSelect
                        size="sm"
                        value={relation}
                        onValueChange={setRelation}
                        options={relationOptions}
                        aria-label={isZh ? "关联关系" : "Relation"}
                      />
                    </div>
                  </div>

                  {!selectedEntity &&
                    !entityQuery.trim().startsWith("fdb://") &&
                    (searchingEntities ? (
                      <div className="px-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {isZh ? "搜索可关联条目…" : "Searching linkable items…"}
                      </div>
                    ) : entityHits.length > 0 ? (
                      <ToneListGroup
                        variant="inset"
                        className="tone-scrollbar max-h-44 overflow-y-auto"
                      >
                        {entityHits.map((entity) => (
                          <ToneListCell
                            key={entity.uri}
                            title={entity.title}
                            value={
                              <ToneBadge tone="neutral">
                                {formatEntityKindLabel(entity.kind, isZh)}
                              </ToneBadge>
                            }
                            leadingIcon={
                              entity.kind === "table" ? (
                                <Table2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : entity.kind === "meeting" ? (
                                <Mic
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : entity.kind === "project" ? (
                                <Briefcase
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : (
                                <FileText
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              )
                            }
                            showChevron={false}
                            className="min-h-11 py-1.5"
                            onClick={() => {
                              setSelectedEntity(entity);
                              setEntityQuery("");
                            }}
                          />
                        ))}
                      </ToneListGroup>
                    ) : null)}

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <ToneSegmentedControl
                      size="sm"
                      options={backlinkModeOptions}
                      value={backlinkMode}
                      onChange={setBacklinkMode}
                      aria-label={isZh ? "双链展示方式" : "Backlink view mode"}
                    />
                    <ToneButton
                      variant="primary"
                      size="sm"
                      loading={addingLink}
                      disabled={!effectiveTarget}
                      onClick={() => void handleAddBacklink(effectiveTarget)}
                    >
                      <Plus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isZh ? "添加关联" : "Add Link"}
                    </ToneButton>
                  </div>
                  <ToneSeparator className="pt-1" />
                </div>

                {backlinkMode === "graph" ? (
                  <BacklinkMiniGraph
                    targetUri={targetUri}
                    targetLabel={targetTitle || formatFdbUriLabel(targetUri)}
                    nodes={graphNodes}
                    isZh={isZh}
                    onSelectUri={
                      navigateHandler
                        ? (uri) => {
                            navigateHandler(uri);
                            onClose();
                          }
                        : undefined
                    }
                  />
                ) : (
                  <>
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          <ArrowDownLeft
                            className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {isZh ? `被以下内容引用` : `Linked to ${targetNoun}`}
                        </span>
                        <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {inbound.length}
                        </span>
                      </div>
                      {inbound.length === 0 ? (
                        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {isZh
                            ? `暂无条目引用${targetNoun}。`
                            : `Nothing links to ${targetNoun} yet.`}
                        </p>
                      ) : (
                        <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                          {inbound.map((link) => renderLinkRow(link, "in"))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          <ArrowUpRight
                            className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {isZh ? `引用了以下内容` : `Links from ${targetNoun}`}
                        </span>
                        <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {outbound.length}
                        </span>
                      </div>
                      {outbound.length === 0 ? (
                        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {isZh
                            ? `${targetNoun}尚未主动关联其他条目。`
                            : `No outbound links from ${targetNoun} yet.`}
                        </p>
                      ) : (
                        <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                          {outbound.map((link) => renderLinkRow(link, "out"))}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            ) : tab === "comments" ? (
              <div className="space-y-4">
                {/* Composer with Reply Indicator & @Mention Autocomplete */}
                <div className="space-y-2.5">
                  <ToneCollapse open={Boolean(replyTarget)} unmountOnExit>
                    {replyTarget && (
                      <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        <span className="truncate">
                          {isZh
                            ? `回复 ${resolveAuthorDisplay(replyTarget)}：${replyTarget.body.slice(0, 40)}`
                            : `Replying to ${resolveAuthorDisplay(replyTarget)}: ${replyTarget.body.slice(0, 40)}`}
                        </span>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="h-6 w-6 shrink-0"
                          aria-label={isZh ? "取消回复" : "Cancel reply"}
                          onClick={() => setReplyTarget(null)}
                        >
                          <X
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    )}
                  </ToneCollapse>

                  {!replyTarget && (
                    <ToneField
                      htmlFor="collab-anchor"
                      label={isZh ? "位置锚点" : "Anchor"}
                      optionalLabel={t("common.optional")}
                    >
                      <ToneInput
                        id="collab-anchor"
                        size="sm"
                        value={anchorText}
                        onChange={(e) => setAnchorText(e.target.value)}
                        placeholder={
                          isZh
                            ? "如 第 3 页 / 报价表第 5 行 / 02:15"
                            : "e.g. Page 3 / Row 5 / 02:15"
                        }
                      />
                    </ToneField>
                  )}

                  <div className="relative">
                    <ToneTextarea
                      ref={commentInputRef}
                      rows={3}
                      value={commentBody}
                      onChange={(e) => setCommentBody(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e)) {
                          e.preventDefault();
                          if (commentBody.trim()) void handlePostComment();
                        }
                      }}
                      placeholder={
                        isZh
                          ? "输入评论，键入 @ 可选择团队成员…"
                          : "Write a comment, type @ to mention teammates…"
                      }
                      aria-label={isZh ? "评论内容" : "Comment body"}
                    />

                    <ToneCollapse open={mentionSuggestions.length > 0} unmountOnExit>
                      <ToneCard radius="md" className="mt-1.5 p-1">
                        <div className="px-2.5 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {isZh ? "选择提及成员" : "Mention teammate"}
                        </div>
                        <ToneHoverHighlight
                          role="listbox"
                          ariaLabel={isZh ? "选择提及成员" : "Mention teammate"}
                          items={mentionSuggestions.map((u) => ({
                            id: u.id,
                            label: <span className="font-medium">{u.display_name}</span>,
                            icon: (
                              <AtSign
                                className="h-3 w-3"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            ),
                            meta: <span className="font-mono">@{u.username}</span>,
                          }))}
                          onSelect={(id) => {
                            const chosen = mentionSuggestions.find((u) => u.id === id);
                            if (chosen) insertMentionHandle(chosen);
                          }}
                        />
                      </ToneCard>
                    </ToneCollapse>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:inline">
                      {isZh ? "⌘/Ctrl + Enter 发送" : "⌘/Ctrl + Enter to send"}
                    </span>
                    <ToneButton
                      variant="primary"
                      size="sm"
                      className="ml-auto sm:ml-0"
                      loading={postingComment}
                      disabled={!commentBody.trim()}
                      onClick={() => void handlePostComment()}
                    >
                      <Send
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {replyTarget ? (isZh ? "发送回复" : "Reply") : isZh ? "发布评论" : "Post"}
                    </ToneButton>
                  </div>
                  <ToneSeparator className="pt-1" />
                </div>

                {comments.some((c) => Boolean(c.resolved_at)) && (
                  <div className="flex items-center justify-end">
                    <ToneSegmentedControl
                      size="sm"
                      options={[
                        { value: "all", label: isZh ? "全部" : "All" },
                        { value: "open", label: isZh ? "未解决" : "Open" },
                      ]}
                      value={commentFilter}
                      onChange={setCommentFilter}
                      aria-label={isZh ? "评论筛选" : "Filter comments"}
                    />
                  </div>
                )}

                {threadedComments.length === 0 ? (
                  <ToneEmptyState
                    compact
                    illustration="inbox"
                    title={isZh ? "暂无协作评论" : "No comments yet"}
                  />
                ) : (
                  <ToneAnimatedList className="space-y-3">
                    {threadedComments.map(({ root, replies }, idx) => (
                      <ToneAnimatedItem key={root.id} staggerIndex={idx} className="space-y-2">
                        {renderCommentCard(root, false)}
                        {replies.map((rep) => renderCommentCard(rep, true))}
                      </ToneAnimatedItem>
                    ))}
                  </ToneAnimatedList>
                )}
              </div>
            ) : (
              /* @Mentions Inbox Tab */
              <div className="space-y-3">
                {mentionsInbox.length === 0 ? (
                  <ToneEmptyState
                    compact
                    illustration="inbox"
                    title={isZh ? "暂无 @你的协同提及" : "No @mentions for you yet"}
                    description={
                      isZh
                        ? "当同事在任意资料、项目、会议或业务表中 @你 时，会实时汇总在这里。"
                        : "Comments mentioning you across files, projects, meetings, or tables appear here."
                    }
                  />
                ) : (
                  <ToneAnimatedList className="space-y-2.5">
                    {mentionsInbox.map((cm, idx) => (
                      <ToneAnimatedItem key={cm.id} staggerIndex={idx}>
                        <ToneCard radius="md">
                          <ToneCardContent className="space-y-1.5 p-3">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-2">
                                <ToneAvatar
                                  name={resolveAuthorDisplay(cm)}
                                  size="xs"
                                  locale={toneLocale}
                                />
                                <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                                  {resolveAuthorDisplay(cm)}
                                </span>
                                {cm.resolved_at && (
                                  <ToneBadge tone="success">
                                    {isZh ? "已解决" : "Resolved"}
                                  </ToneBadge>
                                )}
                              </div>
                              <ToneButton
                                variant="link"
                                size="xs"
                                onClick={() => {
                                  navigateHandler?.(cm.target_uri);
                                  onClose();
                                }}
                              >
                                {isZh ? "前往" : "Open"}
                                <ArrowUpRight
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </ToneButton>
                            </div>
                            <p className="line-clamp-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                              {cm.body}
                            </p>
                            <div className="truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {formatFdbUriLabel(cm.target_uri)}
                            </div>
                          </ToneCardContent>
                        </ToneCard>
                      </ToneAnimatedItem>
                    ))}
                  </ToneAnimatedList>
                )}
              </div>
            )}
          </ToneTransitionPanel>
        )}
      </div>

      <ToneConfirmDialog
        open={Boolean(pendingDeleteComment)}
        onClose={() => {
          if (!deletingCommentId) setPendingDeleteComment(null);
        }}
        onConfirm={() => {
          if (pendingDeleteComment) void handleDeleteComment(pendingDeleteComment.id);
        }}
        title={isZh ? "确认删除评论？" : "Delete comment?"}
        message={
          isZh
            ? "删除后该条评论及其回复将不可恢复。"
            : "This comment and its replies will be permanently removed."
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={Boolean(deletingCommentId)}
        locale={toneLocale}
      />
    </ToneSheet>
  );
}
