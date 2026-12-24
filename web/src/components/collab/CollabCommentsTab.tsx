import { AtSign, CheckCircle2, CornerDownRight, RotateCcw, Send, Trash2, X } from "lucide-react";
import type { RefObject } from "react";

import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneAvatar } from "@/components/ui/avatar";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneHoverHighlight } from "@/components/ui/hover-highlight";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTextarea } from "@/components/ui/textarea";
import type { CollabCommentV2, CollabMentionUser } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";

import {
  formatAnchorLabel,
  formatTimestamp,
  resolveAuthorDisplay,
  resolveMentionDisplay,
  type ThreadedCommentGroup,
} from "./collab-utils";

export interface CollabCommentsTabProps {
  currentUserId?: string;
  comments: CollabCommentV2[];
  threadedComments: ThreadedCommentGroup[];
  userNameMap: ReadonlyMap<string, string>;
  commentFilter: "all" | "open";
  commentBody: string;
  anchorText: string;
  replyTarget: CollabCommentV2 | null;
  mentionSuggestions: CollabMentionUser[];
  postingComment: boolean;
  resolvingId: string | null;
  deletingCommentId: string | null;
  commentInputRef: RefObject<HTMLTextAreaElement | null>;
  onChangeCommentFilter: (filter: "all" | "open") => void;
  onChangeCommentBody: (body: string) => void;
  onChangeAnchorText: (anchor: string) => void;
  onSetReplyTarget: (comment: CollabCommentV2 | null) => void;
  onInsertMention: (user: CollabMentionUser) => void;
  onPostComment: () => void;
  onToggleResolved: (comment: CollabCommentV2) => void;
  onSaveCommentEdit: (commentId: string, nextBody: string) => Promise<void>;
  onRequestDeleteComment: (comment: CollabCommentV2) => void;
}

export function CollabCommentsTab({
  currentUserId,
  comments,
  threadedComments,
  userNameMap,
  commentFilter,
  commentBody,
  anchorText,
  replyTarget,
  mentionSuggestions,
  postingComment,
  resolvingId,
  deletingCommentId,
  commentInputRef,
  onChangeCommentFilter,
  onChangeCommentBody,
  onChangeAnchorText,
  onSetReplyTarget,
  onInsertMention,
  onPostComment,
  onToggleResolved,
  onSaveCommentEdit,
  onRequestDeleteComment,
}: CollabCommentsTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  function renderCommentCard(comment: CollabCommentV2, isReply = false) {
    const isResolved = Boolean(comment.resolved_at);
    const anchorLabel = formatAnchorLabel(comment.anchor_json);
    const tsLabel = formatTimestamp(comment.created_at, locale);
    const authorName = resolveAuthorDisplay(comment, userNameMap, isZh);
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
                    onSetReplyTarget(comment);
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
                onClick={() => onToggleResolved(comment)}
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
                  onClick={() => onRequestDeleteComment(comment)}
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
                await onSaveCommentEdit(comment.id, nextBody);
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
                  @{resolveMentionDisplay(comment, mentionId, userNameMap, isZh)}
                </ToneBadge>
              ))}
            </div>
          )}
        </ToneCardContent>
      </ToneCard>
    );
  }

  return (
    <div className="space-y-4">
      {/* Composer with Reply Indicator & @Mention Autocomplete */}
      <div className="space-y-2.5">
        <ToneCollapse open={Boolean(replyTarget)} unmountOnExit>
          {replyTarget && (
            <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              <span className="truncate">
                {isZh
                  ? `回复 ${resolveAuthorDisplay(replyTarget, userNameMap, isZh)}：${replyTarget.body.slice(0, 40)}`
                  : `Replying to ${resolveAuthorDisplay(replyTarget, userNameMap, isZh)}: ${replyTarget.body.slice(0, 40)}`}
              </span>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                className="h-6 w-6 shrink-0"
                aria-label={isZh ? "取消回复" : "Cancel reply"}
                onClick={() => onSetReplyTarget(null)}
              >
                <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
              onChange={(e) => onChangeAnchorText(e.target.value)}
              placeholder={
                isZh ? "如 第 3 页 / 报价表第 5 行 / 02:15" : "e.g. Page 3 / Row 5 / 02:15"
              }
            />
          </ToneField>
        )}

        <div className="relative">
          <ToneTextarea
            ref={commentInputRef}
            rows={3}
            value={commentBody}
            onChange={(e) => onChangeCommentBody(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                if (commentBody.trim()) onPostComment();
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
                  if (chosen) onInsertMention(chosen);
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
            onClick={onPostComment}
          >
            <Send className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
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
            onChange={onChangeCommentFilter}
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
  );
}
