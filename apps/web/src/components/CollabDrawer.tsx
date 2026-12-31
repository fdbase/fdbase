import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  CheckCircle2,
  Quote,
  RotateCcw,
  Send,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { CollabThreadId, SpaceId } from '../api/types';
import { useCollab, type CollabStatusFilter } from '../hooks/useCollab';
import { Sheet } from '../primitives';
import './collab-drawer.css';

export interface CollabDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: SpaceId | null;
  targetUri: string;
  resourceTitle: string;
  defaultQuote?: string;
}

const STATUS_TABS: ReadonlyArray<{ id: CollabStatusFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'open', label: '未解决' },
  { id: 'resolved', label: '已解决' },
];

const MENTION_PATTERN = /(@[\w\u4e00-\u9fa5.-]+)/g;

function formatCollabTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function renderCommentWithMentions(body: string): ReactNode {
  const parts = body.split(MENTION_PATTERN);
  return parts.map((part, idx) =>
    part.startsWith('@') && part.length > 1 ? (
      <span key={`${idx}-${part}`} className="collab-mention-token">
        {part}
      </span>
    ) : (
      <span key={idx}>{part}</span>
    ),
  );
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function CollabDrawer({
  open,
  onOpenChange,
  spaceId,
  targetUri,
  resourceTitle,
  defaultQuote,
}: CollabDrawerProps) {
  const collab = useCollab({
    open,
    spaceId,
    targetUri,
    cursorLabel: resourceTitle,
  });

  const [anchorQuote, setAnchorQuote] = useState<string>(defaultQuote ?? '');
  const [newBody, setNewBody] = useState<string>('');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (open) {
      setAnchorQuote(defaultQuote ?? '');
    }
  }, [defaultQuote, open, targetUri]);

  const handleCreateSubmit = async () => {
    if (collab.phase.kind === 'creating' || !newBody.trim()) return;
    const ok = await collab.createThread(newBody, anchorQuote);
    if (ok) {
      setNewBody('');
      setAnchorQuote('');
    }
  };

  const handleNewBodyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void handleCreateSubmit();
    }
  };

  const handleReplySubmit = async (threadId: CollabThreadId) => {
    const draft = replyDrafts[threadId] ?? '';
    if (!draft.trim()) return;
    const ok = await collab.addComment(threadId, draft);
    if (ok) {
      setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }));
    }
  };

  const handleReplyKeyDown = (
    threadId: CollabThreadId,
    event: KeyboardEvent<HTMLInputElement>,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleReplySubmit(threadId);
    }
  };

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={onOpenChange}
      title="协同批注"
      description={resourceTitle}
    >
      <div className="collab-drawer-root">
        {/* Active Presence Bar */}
        <div className="collab-presence-bar" aria-label="当前在线协作者">
          <span className="collab-presence-label">
            <span className="collab-presence-dot" aria-hidden="true" />
            <Users size={13} strokeWidth={1.75} aria-hidden="true" />
            <span className="tabular-nums">
              在线查看 {collab.presence.length}
            </span>
          </span>
          <div className="collab-presence-avatars">
            {collab.presence.length > 0 ? (
              collab.presence.map((member) => (
                <span key={member.user_id} className="collab-presence-chip">
                  {member.display_name}
                </span>
              ))
            ) : (
              <span className="collab-presence-empty">仅当前会话</span>
            )}
          </div>
        </div>

        {/* Status Filter Tabs (Locked Width) */}
        <div
          className="collab-filter-bar"
          role="tablist"
          aria-label="按批注状态筛选"
        >
          {STATUS_TABS.map((tab) => {
            const active = collab.statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`collab-filter-tab${active ? ' is-active' : ''}`}
                onClick={() => collab.setStatusFilter(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {collab.phase.kind === 'error' ? (
          <div className="collab-error-banner" role="alert">
            <span>{collab.phase.message}</span>
            <button
              type="button"
              className="collab-error-dismiss"
              aria-label="关闭错误提示"
              onClick={collab.clearError}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {/* New Anchored Thread Composer */}
        <div className="collab-composer">
          <input
            type="text"
            className="collab-quote-input"
            value={anchorQuote}
            onChange={(e) => setAnchorQuote(e.target.value)}
            placeholder="可选：锚定引用片段…"
            aria-label="锚定引用片段"
            disabled={collab.phase.kind === 'creating' || !spaceId}
          />
          <textarea
            className="collab-textarea"
            value={newBody}
            onChange={(e) => setNewBody(e.target.value)}
            onKeyDown={handleNewBodyKeyDown}
            placeholder="添加协同批注，输入 @成员 可提及协作者，Enter 发送…"
            aria-label="新批注内容"
            disabled={collab.phase.kind === 'creating' || !spaceId}
          />
          <div className="collab-composer-footer">
            <span className="collab-mention-hint">
              支持 @成员 · Enter 提交 · Shift+Enter 换行
            </span>
            <button
              type="button"
              className="collab-submit-btn"
              disabled={
                collab.phase.kind === 'creating' ||
                !spaceId ||
                !newBody.trim()
              }
              onClick={() => void handleCreateSubmit()}
            >
              <Send size={12} strokeWidth={1.9} />
              <span>
                {collab.phase.kind === 'creating' ? '提交中…' : '发布批注'}
              </span>
            </button>
          </div>
        </div>

        {/* Thread Cards */}
        <div className="collab-thread-list">
          {collab.phase.kind === 'loading' && collab.threads.length === 0 ? (
            <div className="collab-empty-state" role="status">
              正在加载协同批注…
            </div>
          ) : collab.threads.length === 0 ? (
            <div className="collab-empty-state">
              当前筛选条件下暂无批注，在上方输入内容即可发起讨论。
            </div>
          ) : (
            collab.threads.map((thread) => {
              const isUpdating =
                collab.phase.kind === 'updating' &&
                collab.phase.threadId === thread.id;
              const isDeleting =
                collab.phase.kind === 'deleting' &&
                collab.phase.threadId === thread.id;
              const isReplying =
                collab.phase.kind === 'replying' &&
                collab.phase.threadId === thread.id;
              const replyDraft = replyDrafts[thread.id] ?? '';

              return (
                <article key={thread.id} className="collab-thread-card">
                  <div className="collab-thread-head">
                    <div className="collab-thread-author-row">
                      <span
                        className={`collab-status-dot is-${thread.status}`}
                        aria-hidden="true"
                      />
                      <span className="collab-author-name">
                        {thread.created_by_name}
                      </span>
                      <span className="collab-timestamp tabular-nums">
                        {formatCollabTime(thread.created_at)}
                      </span>
                    </div>

                    <div className="collab-thread-actions">
                      <button
                        type="button"
                        className="collab-action-pill"
                        disabled={isUpdating || isDeleting}
                        onClick={() => void collab.toggleThreadStatus(thread)}
                      >
                        {thread.status === 'open' ? (
                          <>
                            <CheckCircle2 size={11} strokeWidth={1.9} />
                            <span>解决</span>
                          </>
                        ) : (
                          <>
                            <RotateCcw size={11} strokeWidth={1.9} />
                            <span>重新打开</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        className="collab-action-pill is-danger"
                        aria-label="删除批注线程"
                        disabled={isDeleting}
                        onClick={() => void collab.removeThread(thread.id)}
                      >
                        <Trash2 size={11} strokeWidth={1.9} />
                      </button>
                    </div>
                  </div>

                  {thread.anchor.quote ? (
                    <div className="collab-anchor-quote">
                      <Quote
                        size={12}
                        strokeWidth={1.75}
                        className="collab-anchor-quote-icon"
                        aria-hidden="true"
                      />
                      <span>{thread.anchor.quote}</span>
                    </div>
                  ) : null}

                  <div className="collab-comments">
                    {thread.comments.map((comment, idx) => (
                      <div
                        key={comment.id}
                        className={`collab-comment-item${idx > 0 ? ' is-reply' : ''}`}
                      >
                        {idx > 0 ? (
                          <div className="collab-comment-meta">
                            <span className="collab-comment-author">
                              {comment.author_name}
                            </span>
                            <span className="tabular-nums">
                              {formatCollabTime(comment.created_at)}
                            </span>
                          </div>
                        ) : null}
                        <p className="collab-comment-body">
                          {renderCommentWithMentions(comment.body)}
                        </p>
                      </div>
                    ))}
                  </div>

                  <div className="collab-reply-row">
                    <input
                      type="text"
                      className="collab-reply-input"
                      value={replyDraft}
                      onChange={(e) =>
                        setReplyDrafts((prev) => ({
                          ...prev,
                          [thread.id]: e.target.value,
                        }))
                      }
                      onKeyDown={(e) => handleReplyKeyDown(thread.id, e)}
                      placeholder="回复此批注（支持 @成员）…"
                      aria-label="回复批注"
                      disabled={isReplying}
                    />
                    <button
                      type="button"
                      className="collab-reply-send"
                      aria-label="发送回复"
                      disabled={isReplying || !replyDraft.trim()}
                      onClick={() => void handleReplySubmit(thread.id)}
                    >
                      <Send size={12} strokeWidth={1.9} />
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </div>
      </div>
    </Sheet>
  );
}
