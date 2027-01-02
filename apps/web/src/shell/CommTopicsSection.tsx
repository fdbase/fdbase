import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Users, X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import { createConversation, updateConversation } from '../api/endpoints';
import type { ConversationId, ConversationSummary, SpaceId, SpaceSummary } from '../api/types';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Select } from '../primitives';
import { stripMarkdownPreview } from '../views/chat/approvalCopy';
import { CommAvatar } from './CommAvatar';

const stopImeKey = (e: KeyboardEvent<HTMLInputElement>) => {
  if ((e.nativeEvent.isComposing || e.keyCode === 229) && (e.key === 'Enter' || e.key === 'Escape')) e.stopPropagation();
};

const slugify = (t: string) => t.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);

type TopicDraft = { spaceId: SpaceId; title: string; slug: string; phase: 'idle' | 'submitting'; error: string | null };

export interface CommTopicsSectionProps {
  readonly spaces: readonly SpaceSummary[];
  readonly conversations: readonly ConversationSummary[];
  readonly filterSpaceId: SpaceId | null;
  readonly searchQuery: string;
  readonly selectedConversationId: ConversationId | null;
  readonly createDialogOpen: boolean;
  readonly onCreateDialogOpenChange: (open: boolean) => void;
  readonly onSelectConversation?: (id: ConversationId) => void;
  readonly onTopicCreated?: (conv: ConversationSummary) => void;
  readonly onManageParticipants: (conv: ConversationSummary) => void;
}

export function CommTopicsSection({
  spaces, conversations, filterSpaceId, searchQuery, selectedConversationId,
  createDialogOpen, onCreateDialogOpenChange, onSelectConversation, onTopicCreated, onManageParticipants,
}: CommTopicsSectionProps) {
  const defaultSpaceId = filterSpaceId ?? spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? '';
  const [draft, setDraft] = useState<TopicDraft>({ spaceId: defaultSpaceId, title: '', slug: '', phase: 'idle', error: null });

  useEffect(() => {
    if (createDialogOpen) setDraft({ spaceId: defaultSpaceId, title: '', slug: '', phase: 'idle', error: null });
  }, [createDialogOpen, defaultSpaceId]);

  const topics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (c.space_kind !== 'topic') return false;
      if (filterSpaceId && c.space_id !== filterSpaceId) return false;
      return !q || `${c.title} ${c.topic_slug ?? ''} ${c.last_message_preview}`.toLowerCase().includes(q);
    });
  }, [conversations, filterSpaceId, searchQuery]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (draft.phase === 'submitting') return;
    const title = draft.title.trim();
    if (!draft.spaceId || !title) return;
    setDraft((p) => ({ ...p, phase: 'submitting', error: null }));
    try {
      const created = await createConversation({ space_id: draft.spaceId, title });
      const promoted = await updateConversation(created.id, { space_kind: 'topic', topic_slug: (draft.slug.trim() || slugify(title)) || null });
      onCreateDialogOpenChange(false);
      onTopicCreated?.(promoted);
      onSelectConversation?.(promoted.id);
    } catch (err) {
      setDraft((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) }));
    }
  };

  return (
    <section className="wechat-msg-list" aria-label="话题频道" data-comm-topics-list="">
      {topics.length === 0 ? <div className="roster-empty">暂无话题，点击右上角 + 新建 # 话题</div> : topics.map((topic) => {
        const selected = topic.id === selectedConversationId;
        const title = topic.title || topic.topic_slug || '未命名话题';
        return (
          <div key={topic.id} className={`wechat-msg-row${selected ? ' is-selected' : ''}`} data-comm-topic-id={topic.id}>
            <button type="button" className="wechat-msg-btn" onClick={() => onSelectConversation?.(topic.id)} aria-current={selected ? 'true' : undefined}>
              <CommAvatar kind="topic" seed={topic.topic_slug || topic.title || topic.id} label={title} size="md" />
              <span className="wechat-msg-body">
                <span className="wechat-msg-top"><span className="wechat-msg-title truncate">{title}</span></span>
                <span className="wechat-msg-bottom"><span className="wechat-msg-preview truncate">{stripMarkdownPreview(topic.last_message_preview) || (topic.topic_slug ? `#${topic.topic_slug}` : '按事项协作讨论')}</span></span>
              </span>
            </button>
            <button type="button" className="wechat-row-more-btn" aria-label={`${title} 成员管理`} title="成员管理" onClick={() => onManageParticipants(topic)}>
              <Users size={13} strokeWidth={1.75} />
            </button>
          </div>
        );
      })}

      <Dialog.Root open={createDialogOpen} onOpenChange={onCreateDialogOpenChange}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">新建话题</Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
            </div>
            <form onSubmit={(e) => void handleSubmit(e)} onKeyDown={guardFormImeEnter}>
              <div className="roster-dialog-body">
                {draft.error ? <div className="roster-dialog-error" role="alert">{draft.error}</div> : null}
                <div className="roster-dialog-field"><label htmlFor="topic-space" className="roster-dialog-label">所属空间</label><Select id="topic-space" ariaLabel="所属空间" value={draft.spaceId} onChange={(spaceId) => setDraft((p) => ({ ...p, spaceId }))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} placeholder="选择空间" disabled={draft.phase === 'submitting'} required /></div>
                <div className="roster-dialog-field"><label htmlFor="topic-title" className="roster-dialog-label">话题名称</label><input id="topic-title" type="text" className="roster-dialog-input" value={draft.title} onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))} onKeyDown={stopImeKey} placeholder="例如：架构评审、发布协调" disabled={draft.phase === 'submitting'} autoFocus required /></div>
                <div className="roster-dialog-field"><label htmlFor="topic-slug" className="roster-dialog-label">频道标识（可选）</label><input id="topic-slug" type="text" className="roster-dialog-input" value={draft.slug} onChange={(e) => setDraft((p) => ({ ...p, slug: e.target.value }))} onKeyDown={stopImeKey} placeholder="留空自动生成，如 release-ops" disabled={draft.phase === 'submitting'} /></div>
              </div>
              <div className="roster-dialog-footer">
                <Dialog.Close className="roster-dialog-btn" disabled={draft.phase === 'submitting'}>取消</Dialog.Close>
                <button type="submit" className="roster-dialog-btn is-primary" disabled={draft.phase === 'submitting' || !draft.spaceId || !draft.title.trim()}>{draft.phase === 'submitting' ? '创建中…' : '创建话题'}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
