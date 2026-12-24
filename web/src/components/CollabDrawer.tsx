import { RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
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
import { type FdbNavigateHandler, formatFdbUriLabel, parseFdbUri } from "@/lib/navigation";

import { CollabBacklinksTab } from "./collab/CollabBacklinksTab";
import { CollabCommentsTab } from "./collab/CollabCommentsTab";
import { CollabMentionsTab } from "./collab/CollabMentionsTab";
import {
  applyMentionInsert,
  buildUserNameMap,
  type CollabTab,
  extractActiveMentionQuery,
  filterMentionSuggestions,
  formatTargetNoun,
  groupThreadedComments,
  normalizeCollabTargetUri,
  type PickableEntity,
  resolveMentionUuids,
} from "./collab/collab-utils";

export interface CollabDrawerProps {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  targetUri: string;
  targetTitle?: string;
  onOpenUri?: (uri: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  currentUserId?: string;
  slotSwitcher?: ReactNode;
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
  slotSwitcher,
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

  // Resource-aware terminology (project/meeting/table no longer say "当前文件")
  const targetKind = useMemo(() => parseFdbUri(targetUri)?.kind ?? "resource", [targetUri]);
  const targetNoun = useMemo(() => formatTargetNoun(targetKind, isZh), [isZh, targetKind]);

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

  // Debounced cross-space federated entity search for adding backlinks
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

  const activeMentionQuery = useMemo(() => extractActiveMentionQuery(commentBody), [commentBody]);
  const mentionSuggestions = useMemo(
    () => filterMentionSuggestions(mentionableUsers, activeMentionQuery),
    [activeMentionQuery, mentionableUsers],
  );

  function insertMentionHandle(user: CollabMentionUser) {
    setCommentBody((prev) => applyMentionInsert(prev, user.username));
    commentInputRef.current?.focus();
  }

  const userNameMap = useMemo(() => buildUserNameMap(mentionableUsers), [mentionableUsers]);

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

  const handleTabChange = useCallback(
    (next: CollabTab) => {
      const order: CollabTab[] = ["backlinks", "comments", "mentions"];
      setTabDirection(order.indexOf(next) >= order.indexOf(tab) ? 1 : -1);
      setTab(next);
    },
    [tab],
  );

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
      const mentionUuids = resolveMentionUuids(body, mentionableUsers);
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

  const threadedComments = useMemo(
    () => groupThreadedComments(comments, commentFilter),
    [commentFilter, comments],
  );

  const effectiveTarget =
    selectedEntity?.uri.trim() ||
    (entityQuery.trim().startsWith("fdb://") ? entityQuery.trim() : "");

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={targetTitle ? `${t("collab.title")} · ${targetTitle}` : t("collab.title")}
      locale={toneLocale}
    >
      <div className="space-y-4">
        {slotSwitcher}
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
              <CollabBacklinksTab
                isZh={isZh}
                targetUri={targetUri}
                targetTitle={targetTitle}
                targetNoun={targetNoun}
                inbound={inbound}
                outbound={outbound}
                graphNodes={graphNodes}
                backlinkMode={backlinkMode}
                entityQuery={entityQuery}
                selectedEntity={selectedEntity}
                entityHits={entityHits}
                searchingEntities={searchingEntities}
                relation={relation}
                effectiveTarget={effectiveTarget}
                addingLink={addingLink}
                deletingLinkId={deletingLinkId}
                navigateHandler={navigateHandler}
                onChangeBacklinkMode={setBacklinkMode}
                onChangeEntityQuery={(val) => {
                  if (selectedEntity) setSelectedEntity(null);
                  setEntityQuery(val);
                }}
                onClearEntitySearch={() => {
                  setSelectedEntity(null);
                  setEntityQuery("");
                }}
                onSelectEntity={(entity) => {
                  setSelectedEntity(entity);
                  setEntityQuery("");
                }}
                onClearSelectedEntity={() => setSelectedEntity(null)}
                onChangeRelation={setRelation}
                onAddBacklink={(uri) => void handleAddBacklink(uri)}
                onDeleteBacklink={(link) => void handleDeleteBacklink(link)}
                onCloseDrawer={onClose}
              />
            ) : tab === "comments" ? (
              <CollabCommentsTab
                currentUserId={currentUserId}
                comments={comments}
                threadedComments={threadedComments}
                userNameMap={userNameMap}
                commentFilter={commentFilter}
                commentBody={commentBody}
                anchorText={anchorText}
                replyTarget={replyTarget}
                mentionSuggestions={mentionSuggestions}
                postingComment={postingComment}
                resolvingId={resolvingId}
                deletingCommentId={deletingCommentId}
                commentInputRef={commentInputRef}
                onChangeCommentFilter={setCommentFilter}
                onChangeCommentBody={setCommentBody}
                onChangeAnchorText={setAnchorText}
                onSetReplyTarget={setReplyTarget}
                onInsertMention={insertMentionHandle}
                onPostComment={() => void handlePostComment()}
                onToggleResolved={(comment) => void handleToggleResolved(comment)}
                onSaveCommentEdit={handleSaveCommentEdit}
                onRequestDeleteComment={setPendingDeleteComment}
              />
            ) : (
              <CollabMentionsTab
                mentionsInbox={mentionsInbox}
                userNameMap={userNameMap}
                navigateHandler={navigateHandler}
                onCloseDrawer={onClose}
              />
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
