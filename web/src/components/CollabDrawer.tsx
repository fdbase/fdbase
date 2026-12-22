import {
  ArrowDownLeft,
  ArrowUpRight,
  Briefcase,
  CheckCircle2,
  FileText,
  Link2,
  Mic,
  Plus,
  RefreshCw,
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
import { ToneChatMessage } from "@/components/ui/chat-message";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type OrgUserSummary, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type FdbNavigateHandler,
  buildFdbUri,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type { BacklinkItem, CommentItem } from "@/types";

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

type CollabTab = "backlinks" | "comments";

interface PickableEntity {
  uri: string;
  title: string;
  kind: "file" | "table" | "meeting" | "project" | "resource";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractMentions(text: string): string[] {
  const matches = text.match(/@([a-zA-Z0-9._-]+)/g) ?? [];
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

async function listSpaceFilesRecursive(
  spaceSlug: string,
  signal?: AbortSignal,
): Promise<Array<{ rel_path: string; name: string }>> {
  const out: Array<{ rel_path: string; name: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  const visited = new Set<string>([""]);
  const maxDirs = 24;
  const maxDepth = 3;

  while (queue.length > 0 && visited.size <= maxDirs) {
    const current = queue.shift()!;
    const res = await api
      .listSpaceFiles(spaceSlug, current.dir, signal ? { signal } : undefined)
      .catch(() => ({ items: [] }));
    for (const entry of res.items ?? []) {
      if (entry.is_dir) {
        if (current.depth < maxDepth && !visited.has(entry.rel_path) && visited.size < maxDirs) {
          visited.add(entry.rel_path);
          queue.push({ dir: entry.rel_path, depth: current.depth + 1 });
        }
      } else {
        out.push({ rel_path: entry.rel_path, name: entry.name });
      }
    }
  }
  return out;
}

function formatAnchorLabel(anchor: Record<string, unknown> | null | undefined): string | null {
  if (!anchor) return null;
  const label = anchor.label ?? anchor.range ?? anchor.line ?? anchor.page;
  if (typeof label === "string" && label.trim()) return label.trim();
  if (typeof label === "number") return `#${label}`;
  return null;
}

function formatTimestamp(iso: string | undefined, locale: "zh" | "en"): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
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
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const navigateHandler = onNavigateUri ?? onOpenUri;

  const [tab, setTab] = useState<CollabTab>("backlinks");
  const [refreshTick, setRefreshTick] = useState(0);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [inbound, setInbound] = useState<BacklinkItem[]>([]);
  const [outbound, setOutbound] = useState<BacklinkItem[]>([]);
  const [comments, setComments] = useState<CommentItem[]>([]);

  // Searchable entity picker for backlinks
  const [entityQuery, setEntityQuery] = useState("");
  const [spaceEntities, setSpaceEntities] = useState<PickableEntity[]>([]);
  const [orgUsers, setOrgUsers] = useState<OrgUserSummary[]>([]);
  const [selectedEntity, setSelectedEntity] = useState<PickableEntity | null>(null);
  const [relation, setRelation] = useState("references");
  const [addingLink, setAddingLink] = useState(false);
  const [deletingLinkId, setDeletingLinkId] = useState<string | null>(null);

  // Comment composer + inline edit/delete + resolved filter
  const [commentFilter, setCommentFilter] = useState<"all" | "open">("all");
  const [commentBody, setCommentBody] = useState("");
  const [anchorText, setAnchorText] = useState("");
  const [postingComment, setPostingComment] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(null);
  const [pendingDeleteComment, setPendingDeleteComment] = useState<CommentItem | null>(null);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);

  const targetIdentity = `${spaceSlug}\0${targetUri}`;
  const currentKey = open && spaceSlug && targetUri ? `${targetIdentity}\0${refreshTick}` : null;
  const loading = currentKey !== null && loadedKey !== currentKey;
  const [dataOwnerKey, setDataOwnerKey] = useState<string | null>(null);
  const [prevTargetIdentity, setPrevTargetIdentity] = useState(targetIdentity);
  const isStaleTargetData = dataOwnerKey !== targetIdentity;

  // Reset drafts & stale list state when switching target resource while drawer is open
  if (prevTargetIdentity !== targetIdentity) {
    setPrevTargetIdentity(targetIdentity);
    setError(null);
    setSelectedEntity(null);
    setEntityQuery("");
    setCommentBody("");
    setAnchorText("");
    setPendingDeleteComment(null);
    setInbound([]);
    setOutbound([]);
    setComments([]);
    setDataOwnerKey(null);
  }

  const triggerReload = useCallback(() => {
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    if (!currentKey) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      api.listBacklinks(spaceSlug, targetUri, { signal: controller.signal }),
      api.listComments(spaceSlug, targetUri, { signal: controller.signal }),
    ])
      .then(([linksRes, commentsRes]) => {
        if (!active) return;
        setInbound(linksRes.inbound ?? []);
        setOutbound(linksRes.outbound ?? []);
        setComments(commentsRes ?? []);
        setDataOwnerKey(targetIdentity);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("collab.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedKey(currentKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [currentKey, spaceSlug, targetIdentity, targetUri]);

  // Preload organization users for resolving @username mentions to user UUIDs
  useEffect(() => {
    if (!open) return;
    let active = true;
    apiData
      .listOrgUsers()
      .then((list) => {
        if (active) setOrgUsers(list);
      })
      .catch(() => {
        // Non-admin users may not have org directory access; mentions gracefully degrade.
      });
    return () => {
      active = false;
    };
  }, [open]);

  // Preload pickable entities from the current space (nested files, tables, meetings, projects)
  useEffect(() => {
    if (!open || !spaceSlug) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      listSpaceFilesRecursive(spaceSlug, controller.signal),
      api.listTables(spaceSlug, { signal: controller.signal }).catch(() => []),
      api.listMeetings(spaceSlug, { signal: controller.signal }).catch(() => []),
      api.listProjects(spaceSlug, { signal: controller.signal }).catch(() => []),
    ]).then(([fileList, tableList, meetingList, projectList]) => {
      if (!active) return;
      const items: PickableEntity[] = [];
      for (const f of fileList) {
        items.push({
          uri: buildFdbUri({ spaceSlug, kind: "file", target: f.rel_path }),
          title: f.rel_path || f.name,
          kind: "file",
        });
      }
      for (const tb of tableList) {
        items.push({
          uri: buildFdbUri({ spaceSlug, kind: "table", target: tb.id }),
          title: tb.name,
          kind: "table",
        });
      }
      for (const mt of meetingList) {
        items.push({
          uri: buildFdbUri({ spaceSlug, kind: "meeting", target: mt.id }),
          title: mt.title,
          kind: "meeting",
        });
      }
      for (const prj of projectList) {
        items.push({
          uri: buildFdbUri({ spaceSlug, kind: "project", target: prj.id }),
          title: prj.name,
          kind: "project",
        });
      }
      setSpaceEntities(items);
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [open, spaceSlug, refreshTick]);

  const matchingEntities = useMemo(() => {
    const q = entityQuery.trim().toLowerCase();
    const list = spaceEntities.filter((e) => e.uri !== targetUri);
    if (!q) return list.slice(0, 6);
    return list
      .filter((e) => e.title.toLowerCase().includes(q) || e.uri.toLowerCase().includes(q))
      .slice(0, 8);
  }, [entityQuery, spaceEntities, targetUri]);

  const tabOptions = useMemo<ReadonlyArray<ToneSegmentedOption<CollabTab>>>(
    () => [
      {
        value: "backlinks",
        label: `${t("collab.tab.backlinks")} (${inbound.length + outbound.length})`,
      },
      {
        value: "comments",
        label: `${t("collab.tab.comments")} (${comments.length})`,
      },
    ],
    [comments.length, inbound.length, outbound.length, t],
  );

  const relationOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "references", label: t("collab.relation.references") },
      { value: "derived_from", label: t("collab.relation.derived_from") },
      { value: "evidence", label: t("collab.relation.evidence") },
      { value: "related", label: t("collab.relation.related") },
    ],
    [t],
  );

  async function handleAddBacklink(overrideUri?: string) {
    if (addingLink) return;
    const raw = (overrideUri ?? selectedEntity?.uri ?? "").trim() || entityQuery.trim();
    if (!raw) {
      setError(t("collab.backlinkRequiredError"));
      return;
    }
    const normalizedUri = normalizeCollabTargetUri(raw, spaceSlug);
    setAddingLink(true);
    setError(null);
    try {
      const created = await api.createBacklink(spaceSlug, {
        from_uri: targetUri,
        to_uri: normalizedUri,
        relation,
      });
      setOutbound((prev) => [created, ...prev]);
      setSelectedEntity(null);
      setEntityQuery("");
      toneToast.success(t("collab.backlinkCreatedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    } finally {
      setAddingLink(false);
    }
  }

  function formatRelationLabel(rel?: string): string {
    switch (rel) {
      case "derived_from":
        return t("collab.relation.derived_from");
      case "evidence":
        return t("collab.relation.evidence");
      case "related":
        return t("collab.relation.related");
      case "references":
      case "":
      case undefined:
        return t("collab.relation.references");
      default:
        return rel;
    }
  }

  function formatEntityKind(kind: PickableEntity["kind"]): string {
    switch (kind) {
      case "file":
        return t("collab.kind.file");
      case "table":
        return t("collab.kind.table");
      case "meeting":
        return t("collab.kind.meeting");
      case "project":
        return td("projects.ext.sourceKind.project");
      default:
        return t("collab.kind.resource");
    }
  }

  async function handleUndoRemoveBacklink(link: BacklinkItem, direction: "in" | "out") {
    try {
      const restored = await api.createBacklink(spaceSlug, {
        from_uri: link.from_uri,
        to_uri: link.to_uri,
        relation: link.relation || "references",
      });
      if (direction === "in") {
        setInbound((prev) => [restored, ...prev]);
      } else {
        setOutbound((prev) => [restored, ...prev]);
      }
      toneToast.success(t("collab.backlinkRestoredToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    }
  }

  async function handleDeleteBacklink(link: BacklinkItem, direction: "in" | "out") {
    if (!link.id || deletingLinkId) return;
    setDeletingLinkId(link.id);
    setError(null);
    try {
      await apiData.deleteBacklink(spaceSlug, link.id);
      setInbound((prev) => prev.filter((l) => l.id !== link.id));
      setOutbound((prev) => prev.filter((l) => l.id !== link.id));
      toneToast.success(td("collab.ext.backlinkDeletedToast"), {
        action: {
          label: t("collab.undoRemove"),
          onClick: () => void handleUndoRemoveBacklink(link, direction),
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    } finally {
      setDeletingLinkId(null);
    }
  }

  async function handlePostComment() {
    if (postingComment) return;
    const body = commentBody.trim();
    if (!body) {
      setError(t("collab.commentRequiredError"));
      return;
    }
    setPostingComment(true);
    setError(null);
    try {
      const rawHandles = extractMentions(body);
      const mentionUuids: string[] = [];
      const seenUuids = new Set<string>();
      for (const handle of rawHandles) {
        if (UUID_RE.test(handle)) {
          if (!seenUuids.has(handle)) {
            seenUuids.add(handle);
            mentionUuids.push(handle);
          }
          continue;
        }
        const lower = handle.toLowerCase();
        const matched = orgUsers.find(
          (u) =>
            u.username?.toLowerCase() === lower ||
            u.display_name?.toLowerCase() === lower ||
            u.email?.split("@")[0]?.toLowerCase() === lower,
        );
        if (matched?.id && UUID_RE.test(matched.id) && !seenUuids.has(matched.id)) {
          seenUuids.add(matched.id);
          mentionUuids.push(matched.id);
        }
      }
      const anchor = anchorText.trim();
      const created = await api.createComment(spaceSlug, {
        target_uri: targetUri,
        body,
        mentions: mentionUuids,
        anchor_json: anchor ? { label: anchor } : undefined,
      });
      setComments((prev) => [created, ...prev]);
      setCommentBody("");
      setAnchorText("");
      toneToast.success(t("collab.commentPostedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    } finally {
      setPostingComment(false);
    }
  }

  async function handleResolveComment(commentId: string) {
    if (resolvingId) return;
    setResolvingId(commentId);
    setError(null);
    try {
      const updated = await api.resolveComment(commentId);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId
            ? {
                ...c,
                ...updated,
                resolved_at: updated.resolved_at || new Date().toISOString(),
              }
            : c,
        ),
      );
      toneToast.success(t("collab.resolvedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    } finally {
      setResolvingId(null);
    }
  }

  async function handleSaveCommentEdit(commentId: string, nextBody: string) {
    const trimmed = nextBody.trim();
    if (!trimmed) return;
    setError(null);
    try {
      const updated = await apiData.updateComment(commentId, trimmed);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId ? { ...c, ...updated, body: updated?.body ?? trimmed } : c,
        ),
      );
      toneToast.success(td("collab.ext.commentUpdatedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
      throw err;
    }
  }

  async function handleDeleteComment(commentId: string) {
    if (deletingCommentId) return;
    setDeletingCommentId(commentId);
    setError(null);
    try {
      await apiData.deleteComment(commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
      setPendingDeleteComment(null);
      toneToast.success(td("collab.ext.commentDeletedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("collab.loadFailed"));
    } finally {
      setDeletingCommentId(null);
    }
  }

  const entityTitleByUri = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of spaceEntities) map.set(e.uri, e.title);
    return map;
  }, [spaceEntities]);

  function renderLinkRow(link: BacklinkItem, direction: "in" | "out") {
    const peerUri = direction === "in" ? link.from_uri : link.to_uri;
    const label = entityTitleByUri.get(peerUri) || formatFdbUriLabel(peerUri);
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
              className="truncate font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
              title={peerUri}
            >
              {label}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {formatRelationLabel(link.relation)}
          </span>
          {link.id && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={deletingLinkId === link.id}
              aria-label={td("collab.ext.deleteBacklink")}
              onClick={() => void handleDeleteBacklink(link, direction)}
              className="tone-hover-reveal tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <Unlink className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>
      </div>
    );
  }

  const effectiveTarget =
    selectedEntity?.uri.trim() ||
    (entityQuery.trim().startsWith("fdb://") ? entityQuery.trim() : "");

  const commentFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"all" | "open">>>(
    () => [
      { value: "all", label: t("collab.filterAll") },
      { value: "open", label: t("collab.filterOpen") },
    ],
    [t],
  );

  const visibleComments = useMemo(
    () => (commentFilter === "open" ? comments.filter((c) => !c.resolved_at) : comments),
    [commentFilter, comments],
  );

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={targetTitle ? `${t("collab.title")} · ${targetTitle}` : t("collab.title")}
      locale={toneLocale}
    >
      <div className="space-y-4">
        {/* Compact Target URI Header */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border)] pb-2.5">
          <span
            className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]"
            title={targetUri}
          >
            {targetUri}
          </span>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            loading={loading}
            onClick={triggerReload}
            aria-label={t("common.refresh")}
            className="tone-touch-target"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>

        <ToneSegmentedControl
          aria-label={t("collab.title")}
          size="sm"
          options={tabOptions}
          value={tab}
          onChange={setTab}
          className="tone-tabular"
        />

        {error && (
          <ToneAlert
            tone="destructive"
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

        {loading &&
        (isStaleTargetData ||
          (inbound.length === 0 && outbound.length === 0 && comments.length === 0)) ? (
          <div role="status" aria-busy="true" className="py-4">
            <ToneSkeleton variant="text" lines={4} />
          </div>
        ) : tab === "backlinks" ? (
          <div className="space-y-5">
            {/* Searchable Entity Picker to Add Backlink */}
            <div className="space-y-2.5 border-b border-[var(--tone-border)] pb-4">
              {selectedEntity && (
                <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <Link2
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-accent)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                      {selectedEntity.title}
                    </span>
                    <ToneBadge tone="neutral">{formatEntityKind(selectedEntity.kind)}</ToneBadge>
                  </div>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("collab.clearSelectedTarget")}
                    onClick={() => setSelectedEntity(null)}
                    className="tone-touch-target h-6 w-6 shrink-0"
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </div>
              )}
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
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
                    placeholder={td("collab.ext.searchEntityPlaceholder")}
                    aria-label={t("collab.toUriLabel")}
                  />
                </div>
                <div className="w-32 shrink-0">
                  <ToneSelect
                    size="sm"
                    value={relation}
                    onValueChange={setRelation}
                    options={relationOptions}
                    aria-label={t("collab.relationLabel")}
                  />
                </div>
              </div>

              {/* Filtered entity suggestions */}
              {!selectedEntity && matchingEntities.length > 0 && (
                <ToneListGroup variant="inset" className="tone-scrollbar max-h-48 overflow-y-auto">
                  {matchingEntities.map((entity) => (
                    <ToneListCell
                      key={entity.uri}
                      title={entity.title}
                      value={
                        <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {formatEntityKind(entity.kind)}
                        </span>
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
                      className="min-h-10 py-1.5"
                      onClick={() => {
                        setSelectedEntity(entity);
                        setEntityQuery("");
                      }}
                    />
                  ))}
                </ToneListGroup>
              )}

              {!selectedEntity &&
                entityQuery.trim() &&
                !entityQuery.trim().startsWith("fdb://") &&
                matchingEntities.length === 0 && (
                  <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <Search
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>{td("collab.ext.noMatchingEntities")}</span>
                  </div>
                )}

              <div className="flex items-center justify-end">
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
                  {t("collab.addBacklinkBtn")}
                </ToneButton>
              </div>
            </div>

            {/* Inbound */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <Link2
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("collab.inboundTitle")}
                </span>
                <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {inbound.length}
                </span>
              </div>
              {inbound.length === 0 ? (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("collab.noInbound")}
                </p>
              ) : (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {inbound.map((link) => renderLinkRow(link, "in"))}
                </div>
              )}
            </div>

            {/* Outbound */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <ArrowUpRight
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("collab.outboundTitle")}
                </span>
                <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {outbound.length}
                </span>
              </div>
              {outbound.length === 0 ? (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("collab.noOutbound")}
                </p>
              ) : (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {outbound.map((link) => renderLinkRow(link, "out"))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Comment Composer */}
            <div className="space-y-2.5 border-b border-[var(--tone-border)] pb-4">
              <ToneField
                htmlFor="collab-anchor"
                label={t("collab.anchorLabel")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="collab-anchor"
                  size="sm"
                  value={anchorText}
                  onChange={(e) => setAnchorText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      commentInputRef.current?.focus();
                    }
                  }}
                  placeholder={t("collab.anchorPlaceholder")}
                />
              </ToneField>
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
                placeholder={t("collab.commentPlaceholder")}
                aria-label={t("collab.commentPlaceholder")}
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1">
                  {extractMentions(commentBody).length > 0 ? (
                    extractMentions(commentBody).map((handle) => (
                      <ToneBadge key={handle} tone="info">
                        @{handle}
                      </ToneBadge>
                    ))
                  ) : (
                    <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("collab.commentShortcutHint")}
                    </span>
                  )}
                </div>
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={postingComment}
                  disabled={!commentBody.trim()}
                  onClick={() => void handlePostComment()}
                >
                  <Send
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("collab.postCommentBtn")}
                </ToneButton>
              </div>
            </div>

            {/* Comments Filter & List */}
            {comments.some((c) => Boolean(c.resolved_at)) && (
              <div className="flex items-center justify-end">
                <ToneSegmentedControl
                  aria-label={t("collab.tab.comments")}
                  size="sm"
                  options={commentFilterOptions}
                  value={commentFilter}
                  onChange={setCommentFilter}
                />
              </div>
            )}
            {visibleComments.length === 0 ? (
              <ToneEmptyState compact illustration="inbox" title={t("collab.commentsEmpty")} />
            ) : (
              <ToneAnimatedList className="divide-y divide-[var(--tone-border-subtle)]">
                {visibleComments.map((comment) => {
                  const isResolved = Boolean(comment.resolved_at);
                  const anchorLabel = formatAnchorLabel(comment.anchor_json);
                  const tsLabel = formatTimestamp(comment.created_at, toneLocale);
                  const authorName =
                    comment.author_name || comment.author_id || t("collab.defaultMember");
                  const canModify = currentUserId
                    ? Boolean(comment.author_id && comment.author_id === currentUserId)
                    : !comment.author_id;

                  return (
                    <ToneAnimatedItem key={comment.id} className="py-3">
                      <ToneChatMessage
                        role="assistant"
                        timestamp={tsLabel ?? undefined}
                        copyText={comment.body}
                        actions={
                          <>
                            {!isResolved && (
                              <ToneButton
                                variant="secondary"
                                size="xs"
                                loading={resolvingId === comment.id}
                                disabled={Boolean(resolvingId)}
                                onClick={() => void handleResolveComment(comment.id)}
                              >
                                <CheckCircle2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {t("collab.resolveBtn")}
                              </ToneButton>
                            )}
                            {canModify && (
                              <ToneButton
                                variant="ghost"
                                size="icon-sm"
                                loading={deletingCommentId === comment.id}
                                aria-label={td("collab.ext.deleteComment")}
                                onClick={() => setPendingDeleteComment(comment)}
                                className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                              >
                                <Trash2
                                  className="h-3.5 w-3.5"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </ToneButton>
                            )}
                          </>
                        }
                        content={
                          <div className="space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <ToneAvatar name={authorName} size="xs" locale={toneLocale} />
                              <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                                {authorName}
                              </span>
                              {anchorLabel && (
                                <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                  · {anchorLabel}
                                </span>
                              )}
                              {isResolved && (
                                <ToneBadge tone="success">{t("collab.resolvedBadge")}</ToneBadge>
                              )}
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
                                aria-label={td("collab.ext.editComment")}
                                displayClassName="tn-prose-cjk px-0 py-0.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-secondary)]"
                                inputClassName="sm:text-[length:var(--tone-text-sm)] leading-relaxed"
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
                              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                {comment.mentions.map((mention) => (
                                  <ToneBadge key={mention} tone="info">
                                    @{mention}
                                  </ToneBadge>
                                ))}
                              </div>
                            )}
                          </div>
                        }
                      />
                    </ToneAnimatedItem>
                  );
                })}
              </ToneAnimatedList>
            )}
          </div>
        )}
      </div>

      <ToneConfirmDialog
        open={Boolean(pendingDeleteComment)}
        onClose={() => {
          if (!deletingCommentId) setPendingDeleteComment(null);
        }}
        onConfirm={() => {
          if (pendingDeleteComment) {
            void handleDeleteComment(pendingDeleteComment.id);
          }
        }}
        title={t("collab.deleteCommentTitle")}
        message={t("collab.deleteCommentConfirm")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={Boolean(deletingCommentId)}
        locale={toneLocale}
      />
    </ToneSheet>
  );
}
