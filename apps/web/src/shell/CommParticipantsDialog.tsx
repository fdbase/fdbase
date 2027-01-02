import { useCallback, useEffect, useMemo, useState } from 'react';
import { Trash2, UserPlus, X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import {
  addConversationParticipant, listCommIdentities, listConversationParticipants,
  removeConversationParticipant, type CommIdentityView, type ConversationParticipantView, type ParticipantRole,
} from '../api/comm';
import type { ConversationSummary } from '../api/types';
import { Dialog, Select } from '../primitives';
import { CommAvatar } from './CommAvatar';

const ROLES: { value: ParticipantRole; label: string }[] = [
  { value: 'member', label: '成员' }, { value: 'admin', label: '管理员' }, { value: 'agent', label: 'AI 协作者' },
];

export function CommParticipantsDialog({
  conversation, onClose,
}: { readonly conversation: ConversationSummary | null; readonly onClose: () => void }) {
  const [participants, setParticipants] = useState<ConversationParticipantView[]>([]);
  const [identities, setIdentities] = useState<CommIdentityView[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [role, setRole] = useState<ParticipantRole>('member');
  const [phase, setPhase] = useState<'idle' | 'loading' | 'mutating'>('idle');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (c: ConversationSummary) => {
    setPhase('loading'); setError(null);
    try {
      const [parts, ids] = await Promise.all([listConversationParticipants(c.id), listCommIdentities(c.space_id)]);
      setParticipants(parts); setIdentities(ids);
    } catch (err) { setError(humanizeApiError(err)); } finally { setPhase('idle'); }
  }, []);

  useEffect(() => {
    if (!conversation) return;
    setSelectedId(''); setRole('member');
    void load(conversation);
  }, [conversation, load]);

  const available = useMemo(() => {
    const existing = new Set(participants.map((p) => p.identity_id));
    return identities.filter((i) => !existing.has(i.id));
  }, [identities, participants]);

  const handleAdd = async () => {
    if (!conversation || !selectedId || phase === 'mutating') return;
    const chosen = identities.find((i) => i.id === selectedId);
    setPhase('mutating'); setError(null);
    try {
      const added = await addConversationParticipant(conversation.id, {
        identity_id: selectedId, member_role: chosen?.kind === 'agent' ? 'agent' : role,
      });
      setParticipants((p) => [...p, added]); setSelectedId('');
    } catch (err) { setError(humanizeApiError(err)); } finally { setPhase('idle'); }
  };

  const handleRemove = async (identityId: string) => {
    if (!conversation || phase === 'mutating') return;
    setPhase('mutating'); setError(null);
    try {
      await removeConversationParticipant(conversation.id, identityId);
      setParticipants((p) => p.filter((x) => x.identity_id !== identityId));
    } catch (err) { setError(humanizeApiError(err)); } finally { setPhase('idle'); }
  };

  return (
    <Dialog.Root open={Boolean(conversation)} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="roster-dialog-backdrop" />
        <Dialog.Popup className="roster-dialog-popup">
          <div className="roster-dialog-header">
            <Dialog.Title className="roster-dialog-title">成员管理 · {conversation?.title || '话题'}</Dialog.Title>
            <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
          </div>
          <div className="roster-dialog-body">
            {error ? <div className="roster-dialog-error" role="alert">{error}</div> : null}
            <div className="comm-inline-row">
              <Select ariaLabel="选择联系人" value={selectedId} onChange={setSelectedId} options={available.map((i) => ({ value: i.id, label: i.display_name }))} placeholder={available.length > 0 ? '选择联系人' : '暂无可添加联系人'} disabled={phase !== 'idle' || available.length === 0} />
              <Select ariaLabel="成员角色" value={role} onChange={(v) => setRole(v as ParticipantRole)} options={ROLES} disabled={phase !== 'idle'} />
              <button type="button" className="roster-dialog-btn is-primary" disabled={phase !== 'idle' || !selectedId} onClick={() => void handleAdd()}>
                <UserPlus size={13} strokeWidth={1.75} aria-hidden="true" /><span>添加</span>
              </button>
            </div>
            {phase === 'loading' ? <div className="roster-empty">正在加载成员…</div> : participants.length === 0 ? <div className="roster-empty">暂无成员</div> : (
              <div className="comm-participant-list">
                {participants.map((m) => (
                  <div key={m.identity_id} className="comm-participant-row">
                    <span className="comm-participant-main">
                      <CommAvatar kind={m.identity_kind === 'agent' ? 'agent' : 'human'} seed={m.display_name || m.identity_id} label={m.display_name} avatarUrl={m.avatar_url} size="sm" />
                      <span className="comm-participant-text">
                        <span className="comm-participant-name truncate">{m.display_name}</span>
                        <span className="comm-participant-role">{m.member_role}</span>
                      </span>
                    </span>
                    <button type="button" className="comm-icon-btn is-danger" aria-label={`移除 ${m.display_name}`} disabled={phase !== 'idle'} onClick={() => void handleRemove(m.identity_id)}>
                      <Trash2 size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="roster-dialog-footer"><Dialog.Close className="roster-dialog-btn">完成</Dialog.Close></div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
