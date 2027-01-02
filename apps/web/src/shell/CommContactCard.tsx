import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { GitMerge, MessageSquare, Plus, Save, Trash2, X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import {
  addChannelBinding, addConversationParticipant, deleteChannelBinding,
  mergeCommIdentities, updateCommIdentity, type CommIdentityView, type CommProtocol,
} from '../api/comm';
import { createConversation } from '../api/endpoints';
import type { ConversationSummary } from '../api/types';
import { guardFormImeEnter } from '../lib/ime';
import { Select } from '../primitives';
import { CommAvatar, CommChannelGlyph } from './CommAvatar';

const stopImeKey = (e: KeyboardEvent<HTMLInputElement>) => {
  if ((e.nativeEvent.isComposing || e.keyCode === 229) && (e.key === 'Enter' || e.key === 'Escape')) e.stopPropagation();
};

const PROTOCOLS: { value: CommProtocol; label: string }[] = [
  { value: 'email', label: '邮件通道' }, { value: 'plugin_channel', label: '外部通道适配器' }, { value: 'native', label: '企业原生' },
];

export interface CommContactCardProps {
  readonly identity: CommIdentityView;
  readonly allIdentities: readonly CommIdentityView[];
  readonly onClose: () => void;
  readonly onIdentityUpdated: (updated: CommIdentityView) => void;
  readonly onIdentityMerged: (merged: CommIdentityView, removedId: string) => void;
  readonly onStartDirectMessage: (conv: ConversationSummary) => void;
}

export function CommContactCard({
  identity, allIdentities, onClose, onIdentityUpdated, onIdentityMerged, onStartDirectMessage,
}: CommContactCardProps) {
  const [phase, setPhase] = useState<'idle' | 'saving' | 'messaging' | 'merging' | 'binding'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [protocol, setProtocol] = useState<CommProtocol>('email');
  const [adapterId, setAdapterId] = useState('imap');
  const [handle, setHandle] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState('');
  const [aiProfileDraft, setAiProfileDraft] = useState(() => JSON.stringify(identity.ai_profile_json ?? {}, null, 2));

  useEffect(() => {
    setError(null); setNotice(null); setMergeSourceId(''); setHandle('');
    setAiProfileDraft(JSON.stringify(identity.ai_profile_json ?? {}, null, 2));
  }, [identity.id, identity.ai_profile_json]);

  const mergeCandidates = useMemo(() => allIdentities.filter((i) => i.id !== identity.id), [allIdentities, identity.id]);

  const runAction = async (next: 'saving' | 'messaging' | 'merging' | 'binding', fn: () => Promise<void>) => {
    if (phase !== 'idle') return;
    setPhase(next); setError(null); setNotice(null);
    try { await fn(); } catch (err) { setError(humanizeApiError(err)); } finally { setPhase('idle'); }
  };

  const handleQuickMessage = () => void runAction('messaging', async () => {
    const created = await createConversation({ space_id: identity.space_id, title: identity.display_name, agent_name: identity.kind === 'agent' ? identity.display_name : null });
    await addConversationParticipant(created.id, { identity_id: identity.id, member_role: identity.kind === 'agent' ? 'agent' : 'member' }).catch(() => {});
    onStartDirectMessage(created);
  });

  const handleAddBinding = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!handle.trim()) return;
    void runAction('binding', async () => {
      const b = await addChannelBinding(identity.space_id, identity.id, { protocol, adapter_id: protocol === 'native' ? 'native' : adapterId.trim() || protocol, external_handle: handle.trim() });
      setHandle(''); setNotice('渠道绑定已添加');
      onIdentityUpdated({ ...identity, channel_bindings: [...(identity.channel_bindings ?? []), b] });
    });
  };

  const handleDeleteBinding = (bindingId: string) => void runAction('binding', async () => {
    await deleteChannelBinding(identity.space_id, identity.id, bindingId);
    onIdentityUpdated({ ...identity, channel_bindings: (identity.channel_bindings ?? []).filter((b) => b.id !== bindingId) });
  });

  const handleSaveAiProfile = () => {
    let parsed: unknown;
    try { parsed = JSON.parse(aiProfileDraft.trim() || '{}'); } catch { setError('ai_profile_json 格式无效，请输入合法 JSON'); return; }
    void runAction('saving', async () => {
      const updated = await updateCommIdentity(identity.space_id, identity.id, { ai_profile_json: parsed });
      setNotice('AI 画像配置已保存'); onIdentityUpdated(updated);
    });
  };

  const handleMerge = () => {
    if (!mergeSourceId) return;
    const removed = mergeSourceId;
    void runAction('merging', async () => {
      const merged = await mergeCommIdentities(identity.space_id, identity.id, removed);
      setMergeSourceId(''); setNotice('联系人已合并'); onIdentityMerged(merged, removed);
    });
  };

  const bindings = identity.channel_bindings ?? [];

  return (
    <aside className="comm-contact-card" aria-label="联系人全息名片" data-comm-contact-card={identity.id}>
      <div className="comm-contact-card-header">
        <h2 className="comm-contact-card-heading">联系人名片</h2>
        <button type="button" className="comm-icon-btn" aria-label="关闭名片" onClick={onClose}><X size={15} strokeWidth={1.75} /></button>
      </div>
      <div className="comm-contact-card-body">
        {error ? <div className="roster-dialog-error" role="alert">{error}</div> : null}
        {notice ? <div className="comm-inline-status" role="status">{notice}</div> : null}
        <div className="comm-contact-hero">
          <CommAvatar kind={identity.kind === 'agent' ? 'agent' : 'human'} seed={identity.display_name || identity.id} label={identity.display_name} avatarUrl={identity.avatar_url} size="lg" />
          <div className="comm-contact-hero-info">
            <h3 className="comm-contact-hero-name truncate">{identity.display_name}</h3>
            <p className="comm-contact-hero-bio">{identity.bio || '未填写个人简介'}</p>
          </div>
        </div>
        <button type="button" className="roster-dialog-btn is-primary" data-comm-send-dm="" disabled={phase !== 'idle'} onClick={handleQuickMessage}>
          <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{phase === 'messaging' ? '正在打开会话…' : '发消息'}</span>
        </button>

        <section className="comm-contact-section" aria-label="渠道绑定">
          <h4 className="comm-contact-section-title">渠道绑定</h4>
          {bindings.length === 0 ? <div className="comm-inline-status">暂未绑定外部通信通道</div> : (
            <div className="comm-binding-list">
              {bindings.map((b) => (
                <div key={b.id} className="comm-binding-row" data-comm-binding-id={b.id}>
                  <span className="comm-binding-main">
                    <CommChannelGlyph protocol={b.protocol} adapterId={b.adapter_id} label={b.display_label || b.external_handle} />
                    <span className="comm-binding-text">
                      <span className="comm-binding-handle truncate">{b.external_handle}</span>
                      <span className="comm-binding-sub truncate">{b.display_label || b.adapter_id}</span>
                    </span>
                  </span>
                  <button type="button" className="comm-icon-btn is-danger" aria-label={`解绑 ${b.external_handle}`} disabled={phase !== 'idle'} onClick={() => handleDeleteBinding(b.id)}>
                    <Trash2 size={13} strokeWidth={1.75} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <form className="comm-inline-form" onSubmit={handleAddBinding} onKeyDown={guardFormImeEnter}>
            <div className="comm-inline-row">
              <Select ariaLabel="通道协议" value={protocol} onChange={(v) => setProtocol(v as CommProtocol)} options={PROTOCOLS} disabled={phase !== 'idle'} />
              {protocol !== 'native' ? <input type="text" className="roster-dialog-input" value={adapterId} onChange={(e) => setAdapterId(e.target.value)} onKeyDown={stopImeKey} placeholder="适配器标识" aria-label="适配器标识" disabled={phase !== 'idle'} /> : null}
            </div>
            <div className="comm-inline-row">
              <input type="text" className="roster-dialog-input" value={handle} onChange={(e) => setHandle(e.target.value)} onKeyDown={stopImeKey} placeholder="邮箱地址或外部句柄" aria-label="外部句柄" disabled={phase !== 'idle'} />
              <button type="submit" className="roster-dialog-btn" disabled={phase !== 'idle' || !handle.trim()}><Plus size={13} strokeWidth={1.75} aria-hidden="true" /><span>绑定</span></button>
            </div>
          </form>
        </section>

        <section className="comm-contact-section" aria-label="AI 协作画像">
          <h4 className="comm-contact-section-title">AI 画像配置（ai_profile_json）</h4>
          <textarea className="comm-json-textarea" aria-label="AI 画像配置 JSON" value={aiProfileDraft} onChange={(e) => setAiProfileDraft(e.target.value)} disabled={phase !== 'idle'} />
          <button type="button" className="roster-dialog-btn" data-comm-save-profile="" disabled={phase !== 'idle'} onClick={handleSaveAiProfile}>
            <Save size={13} strokeWidth={1.75} aria-hidden="true" /><span>{phase === 'saving' ? '保存中…' : '保存画像'}</span>
          </button>
        </section>

        {mergeCandidates.length > 0 ? (
          <section className="comm-contact-section" aria-label="合并重复联系人">
            <h4 className="comm-contact-section-title">合并联系人</h4>
            <div className="comm-inline-row">
              <Select ariaLabel="选择待合并联系人" value={mergeSourceId} onChange={setMergeSourceId} options={mergeCandidates.map((i) => ({ value: i.id, label: i.display_name }))} placeholder="选择并入此名片的联系人" disabled={phase !== 'idle'} />
              <button type="button" className="roster-dialog-btn" data-comm-merge-btn="" disabled={phase !== 'idle' || !mergeSourceId} onClick={handleMerge}>
                <GitMerge size={13} strokeWidth={1.75} aria-hidden="true" /><span>合并</span>
              </button>
            </div>
          </section>
        ) : null}
      </div>
    </aside>
  );
}
