import { useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Plus, Users, X } from 'lucide-react';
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

type TopicDlg = { kind: 'closed' } | { kind: 'create'; spaceId: SpaceId; title: string; slug: string; phase: 'idle' | 'submitting'; error: string | null };

export interface CommTopicsSectionProps {
  readonly spaces: readonly SpaceSummary[];
  readonly conversations: readonly ConversationSummary[];
  readonly filterSpaceId: SpaceId | null;
  readonly searchQuery: string;
  readonly selectedConversationId: ConversationId | null;
  readonly onSelectConversation?: (id: ConversationId) => void;
  readonly onTopicCreated?: (conv: ConversationSummary) => void;
  readonly onManageParticipants: (conv: ConversationSummary) => void;
}

export function CommTopicsSection({
  spaces, conversations, filterSpaceId, searchQuery, selectedConversationId,
  onSelectConversation, onTopicCreated, onManageParticipants,
}: CommTopicsSectionProps) {
  const [dlg, setDlg] = useState<TopicDlg>({ kind: 'closed' });
  const defaultSpaceId = filterSpaceId ?? spaces.find((s) => s.is_default)?.id ?? spaces[0]?.id ?? '';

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
    if (dlg.kind !== 'create' || dlg.phase === 'submitting') return;
    const title = dlg.title.trim();
    if (!dlg.spaceId || !title) return;
    setDlg((p) => (p.kind === 'create' ? { ...p, phase: 'submitting', error: null } : p));
    try {
      const created = await createConversation({ space_id: dlg.spaceId, title });
      const promoted = await updateConversation(created.id, { space_kind: 'topic', topic_slug: (dlg.slug.trim() || slugify(title)) || null });
      setDlg({ kind: 'closed' });
      onTopicCreated?.(promoted);
      onSelectConversation?.(promoted.id);
    } catch (err) {
      setDlg((p) => (p.kind === 'create' ? { ...p, phase: 'idle', error: humanizeApiError(err) } : p));
    }
  };

  const cState = dlg.kind === 'create' ? dlg : null;

  return (
    <section className="roster-group" aria-label="话题频道">
      <div className="comm-section-head">
        <span>频道</span>
        <button type="button" className="comm-section-action" data-comm-create-topic="" onClick={() => setDlg({ kind: 'create', spaceId: defaultSpaceId, title: '', slug: '', phase: 'idle', error: null })}>
          <Plus size={12} strokeWidth={1.85} aria-hidden="true" /><span>新建话题</span>
        </button>
      </div>

      {topics.length === 0 ? <div className="roster-empty">暂无话题，点击右上新建 # 频道</div> : topics.map((topic) => {
        const selected = topic.id === selectedConversationId;
        return (
          <div key={topic.id} className={`roster-item-wrap${selected ? ' is-selected' : ''}`} data-comm-topic-id={topic.id}>
            <button type="button" className="roster-item" onClick={() => onSelectConversation?.(topic.id)} aria-current={selected ? 'true' : undefined}>
              <CommAvatar kind="topic" seed={topic.topic_slug || topic.title || topic.id} label={topic.title} size="md" />
              <span className="roster-item-body">
                <span className="roster-item-top"><span className="roster-item-title">{topic.title || topic.topic_slug || '未命名话题'}</span></span>
                <span className="roster-item-summary">{stripMarkdownPreview(topic.last_message_preview) || (topic.topic_slug ? `#${topic.topic_slug}` : '按事项协作讨论')}</span>
              </span>
            </button>
            <button type="button" className="roster-item-more-btn" aria-label={`${topic.title || '话题'} 成员管理`} title="成员管理" onClick={() => onManageParticipants(topic)}>
              <Users size={13} strokeWidth={1.75} />
            </button>
          </div>
        );
      })}

      <Dialog.Root open={Boolean(cState)} onOpenChange={(o) => { if (!o) setDlg({ kind: 'closed' }); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">新建话题</Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
            </div>
            <form onSubmit={(e) => void handleSubmit(e)} onKeyDown={guardFormImeEnter}>
              <div className="roster-dialog-body">
                {cState?.error ? <div className="roster-dialog-error" role="alert">{cState.error}</div> : null}
                <div className="roster-dialog-field"><label htmlFor="topic-space" className="roster-dialog-label">所属空间</label><Select id="topic-space" ariaLabel="所属空间" value={cState?.spaceId ?? ''} onChange={(spaceId) => setDlg((p) => (p.kind === 'create' ? { ...p, spaceId } : p))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} placeholder="选择空间" disabled={cState?.phase === 'submitting'} required /></div>
                <div className="roster-dialog-field"><label htmlFor="topic-title" className="roster-dialog-label">话题名称</label><input id="topic-title" type="text" className="roster-dialog-input" value={cState?.title ?? ''} onChange={(e) => setDlg((p) => (p.kind === 'create' ? { ...p, title: e.target.value } : p))} onKeyDown={stopImeKey} placeholder="例如：架构评审、发布协调" disabled={cState?.phase === 'submitting'} autoFocus required /></div>
                <div className="roster-dialog-field"><label htmlFor="topic-slug" className="roster-dialog-label">频道标识（可选）</label><input id="topic-slug" type="text" className="roster-dialog-input" value={cState?.slug ?? ''} onChange={(e) => setDlg((p) => (p.kind === 'create' ? { ...p, slug: e.target.value } : p))} onKeyDown={stopImeKey} placeholder="留空自动生成，如 release-ops" disabled={cState?.phase === 'submitting'} /></div>
              </div>
              <div className="roster-dialog-footer">
                <Dialog.Close className="roster-dialog-btn" disabled={cState?.phase === 'submitting'}>取消</Dialog.Close>
                <button type="submit" className="roster-dialog-btn is-primary" disabled={cState?.phase === 'submitting' || !cState?.spaceId || !cState?.title.trim()}>{cState?.phase === 'submitting' ? '创建中…' : '创建话题'}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
