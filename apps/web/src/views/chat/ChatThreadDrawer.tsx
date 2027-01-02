import { useCallback, useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Lock, Send, X } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { getConversationThread, postConversationThreadMessage, type MessageVisibility } from '../../api/comm';
import type { ConversationId, MessageView } from '../../api/types';
import { CommAvatar, CommChannelGlyph } from '../../shell/CommAvatar';
import { formatMessageTime } from './types';
import '../../shell/comm-hub.css';

export interface ChatThreadDrawerProps {
  readonly conversationId: ConversationId;
  readonly rootMessage: MessageView | null;
  readonly onClose: () => void;
}

export function ChatThreadDrawer({ conversationId, rootMessage, onClose }: ChatThreadDrawerProps) {
  const [root, setRoot] = useState<MessageView | null>(rootMessage);
  const [replies, setReplies] = useState<MessageView[]>([]);
  const [phase, setPhase] = useState<'idle' | 'loading' | 'sending'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [visibility, setVisibility] = useState<MessageVisibility>('public');

  const loadThread = useCallback(async (convId: ConversationId, rootMsg: MessageView, signal?: AbortSignal) => {
    setRoot(rootMsg); setPhase('loading'); setError(null);
    try {
      const res = await getConversationThread(convId, rootMsg.id, { limit: 100 }, signal);
      if (signal?.aborted) return;
      setRoot(res.root_message); setReplies(res.replies);
    } catch (err) {
      if (signal?.aborted) return;
      setReplies([]); setError(humanizeApiError(err));
    } finally { if (!signal?.aborted) setPhase('idle'); }
  }, []);

  useEffect(() => {
    if (!rootMessage) { setRoot(null); setReplies([]); setDraft(''); setError(null); return; }
    const c = new AbortController();
    setVisibility(rootMessage.protocol && rootMessage.protocol !== 'native' ? 'internal_only' : 'public');
    void loadThread(conversationId, rootMessage, c.signal);
    return () => c.abort();
  }, [conversationId, loadThread, rootMessage]);

  const submitReply = async () => {
    if (!rootMessage || phase === 'sending' || !draft.trim()) return;
    setPhase('sending'); setError(null);
    try {
      const res = await postConversationThreadMessage(conversationId, rootMessage.id, { content: draft.trim(), visibility });
      setReplies((p) => [...p, res.message]); setDraft('');
    } catch (err) { setError(humanizeApiError(err)); } finally { setPhase('idle'); }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void submitReply(); }
  };

  if (!rootMessage) return null;
  const displayRoot = root ?? rootMessage;
  const isInternalDraft = visibility === 'internal_only';

  const renderEntry = (msg: MessageView, isRoot: boolean) => {
    const isAgent = msg.role === 'assistant';
    return (
      <article key={msg.id} className={`thread-entry${isRoot ? ' is-root' : ''}`} data-thread-message-id={msg.id} data-thread-visibility={msg.visibility ?? 'public'}>
        <div className="thread-entry-meta">
          <CommAvatar kind={isAgent ? 'agent' : 'human'} seed={msg.author_name || msg.id} label={msg.author_name || (isAgent ? '助手' : '成员')} size="sm" thinking={msg.status === 'streaming'} />
          <span className="thread-entry-author truncate">{msg.author_name || (isAgent ? '助手' : '我')}</span>
          <span className="thread-entry-time tabular-nums">{formatMessageTime(msg.created_at)}</span>
          <CommChannelGlyph protocol={msg.protocol} adapterId={msg.adapter_id} />
        </div>
        <div className={`thread-entry-bubble${msg.visibility === 'internal_only' ? ' is-internal-only' : ''}`}>
          <p className="thread-entry-text">{msg.content}</p>
        </div>
      </article>
    );
  };

  return (
    <aside className="thread-drawer" aria-label="子话题讨论" data-thread-drawer={rootMessage.id}>
      <div className="thread-drawer-header">
        <div className="thread-drawer-title-row">
          <h2 className="thread-drawer-title">子话题</h2>
          <span className="thread-drawer-count tabular-nums">{replies.length} 条回复</span>
        </div>
        <button type="button" className="thread-drawer-close" aria-label="关闭子话题" onClick={onClose}><X size={15} strokeWidth={1.75} /></button>
      </div>
      <div className="thread-drawer-scroll">
        {renderEntry(displayRoot, true)}
        <div className="thread-drawer-divider" />
        {error ? <div className="roster-dialog-error" role="alert">{error}</div> : null}
        {phase === 'loading' && replies.length === 0 ? <div className="thread-drawer-hint" role="status">正在加载讨论…</div> : replies.length === 0 ? <div className="thread-drawer-hint">暂无回复，可选择对外可见或仅内部可见旁白</div> : <div className="thread-reply-list">{replies.map((r) => renderEntry(r, false))}</div>}
      </div>
      <form className="thread-composer-form" onSubmit={(e: FormEvent) => { e.preventDefault(); void submitReply(); }}>
        <div className="thread-visibility-switch" role="group" aria-label="回复可见范围">
          <button type="button" className={`thread-vis-btn${!isInternalDraft ? ' is-active' : ''}`} aria-pressed={!isInternalDraft} data-thread-vis="public" onClick={() => setVisibility('public')}>对外可见</button>
          <button type="button" className={`thread-vis-btn${isInternalDraft ? ' is-active' : ''}`} aria-pressed={isInternalDraft} data-thread-vis="internal_only" onClick={() => setVisibility('internal_only')}>
            <Lock size={11} strokeWidth={1.75} aria-hidden="true" /><span>仅内部可见</span>
          </button>
        </div>
        <div className={`thread-composer-box${isInternalDraft ? ' is-internal-only' : ''}`} data-composer-visibility={visibility}>
          <textarea className="thread-composer-input" rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={handleKeyDown} placeholder={isInternalDraft ? '仅内部同事与助手可见（虚线边界防误发）…' : '回复此消息…'} aria-label="子话题回复内容" disabled={phase === 'sending'} />
          <button type="submit" className="thread-composer-send" aria-label="发送回复" disabled={phase === 'sending' || !draft.trim()}><Send size={14} strokeWidth={1.75} /></button>
        </div>
      </form>
    </aside>
  );
}
