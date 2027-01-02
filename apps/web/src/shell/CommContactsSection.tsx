import { useCallback, useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Plus, X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import { createCommIdentity, listCommIdentities, type CommIdentityKind, type CommIdentityView } from '../api/comm';
import type { SpaceId } from '../api/types';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Select } from '../primitives';
import { CommAvatar, CommChannelGlyph } from './CommAvatar';

const stopImeKey = (e: KeyboardEvent<HTMLInputElement>) => {
  if ((e.nativeEvent.isComposing || e.keyCode === 229) && (e.key === 'Enter' || e.key === 'Escape')) e.stopPropagation();
};

const KINDS: { value: CommIdentityKind; label: string }[] = [
  { value: 'internal', label: '内部同事' }, { value: 'external', label: '外部联系人' }, { value: 'agent', label: 'AI 助手' },
];

type ContactDlg = { kind: 'closed' } | { kind: 'create'; name: string; idKind: CommIdentityKind; bio: string; phase: 'idle' | 'submitting'; error: string | null };

export interface CommContactsSectionProps {
  readonly spaceId: SpaceId | null;
  readonly searchQuery: string;
  readonly selectedIdentityId: string | null;
  readonly refreshSeq: number;
  readonly onSelectIdentity: (identity: CommIdentityView) => void;
  readonly onIdentitiesLoaded?: (identities: CommIdentityView[]) => void;
}

export function CommContactsSection({
  spaceId, searchQuery, selectedIdentityId, refreshSeq, onSelectIdentity, onIdentitiesLoaded,
}: CommContactsSectionProps) {
  const [identities, setIdentities] = useState<CommIdentityView[]>([]);
  const [loadPhase, setLoadPhase] = useState<'idle' | 'loading' | 'error'>('idle');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dlg, setDlg] = useState<ContactDlg>({ kind: 'closed' });

  const fetchList = useCallback(async (signal?: AbortSignal) => {
    if (!spaceId) { setIdentities([]); return; }
    setLoadPhase('loading'); setLoadError(null);
    try {
      const rows = await listCommIdentities(spaceId, { q: searchQuery.trim() || null }, signal);
      if (signal?.aborted) return;
      setIdentities(rows); onIdentitiesLoaded?.(rows); setLoadPhase('idle');
    } catch (err) {
      if (signal?.aborted) return;
      setLoadError(humanizeApiError(err)); setLoadPhase('error');
    }
  }, [onIdentitiesLoaded, searchQuery, spaceId]);

  useEffect(() => {
    const c = new AbortController();
    void fetchList(c.signal);
    return () => c.abort();
  }, [fetchList, refreshSeq]);

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!spaceId || dlg.kind !== 'create' || dlg.phase === 'submitting' || !dlg.name.trim()) return;
    setDlg((p) => (p.kind === 'create' ? { ...p, phase: 'submitting', error: null } : p));
    try {
      const created = await createCommIdentity(spaceId, { display_name: dlg.name.trim(), kind: dlg.idKind, bio: dlg.bio.trim() || null });
      setDlg({ kind: 'closed' });
      const next = [...identities, created];
      setIdentities(next); onIdentitiesLoaded?.(next); onSelectIdentity(created);
    } catch (err) {
      setDlg((p) => (p.kind === 'create' ? { ...p, phase: 'idle', error: humanizeApiError(err) } : p));
    }
  };

  const cState = dlg.kind === 'create' ? dlg : null;

  return (
    <section className="roster-group" aria-label="联系人列表">
      <div className="comm-section-head">
        <span>通讯录</span>
        <button type="button" className="comm-section-action" data-comm-create-contact="" disabled={!spaceId} onClick={() => setDlg({ kind: 'create', name: '', idKind: 'internal', bio: '', phase: 'idle', error: null })}>
          <Plus size={12} strokeWidth={1.85} aria-hidden="true" /><span>新建联系人</span>
        </button>
      </div>

      {!spaceId ? <div className="roster-empty">请先选择工作空间</div> : loadPhase === 'loading' && identities.length === 0 ? <div className="roster-empty">正在加载联系人…</div> : loadPhase === 'error' ? <div className="roster-empty" role="alert">{loadError || '加载联系人失败'}</div> : identities.length === 0 ? <div className="roster-empty">暂无联系人，点击右上新建</div> : identities.map((id) => {
        const selected = id.id === selectedIdentityId;
        const ext = (id.channel_bindings ?? []).filter((b) => b.protocol !== 'native');
        return (
          <div key={id.id} className={`roster-item-wrap${selected ? ' is-selected' : ''}`} data-comm-identity-id={id.id}>
            <button type="button" className="roster-item" onClick={() => onSelectIdentity(id)} aria-current={selected ? 'true' : undefined}>
              <CommAvatar kind={id.kind === 'agent' ? 'agent' : 'human'} seed={id.display_name || id.id} label={id.display_name} avatarUrl={id.avatar_url} size="md" />
              <span className="roster-item-body">
                <span className="roster-item-top">
                  <span className="roster-item-title">{id.display_name}</span>
                  {ext.length > 0 ? (
                    <span className="comm-contact-channels">
                      {ext.slice(0, 3).map((b) => <CommChannelGlyph key={b.id} protocol={b.protocol} adapterId={b.adapter_id} label={b.display_label || b.external_handle} />)}
                    </span>
                  ) : null}
                </span>
                <span className="roster-item-summary">{id.bio || ext[0]?.external_handle || '点击查看全息名片'}</span>
              </span>
            </button>
          </div>
        );
      })}

      <Dialog.Root open={Boolean(cState)} onOpenChange={(o) => { if (!o) setDlg({ kind: 'closed' }); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">新建联系人</Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
            </div>
            <form onSubmit={(e) => void handleCreate(e)} onKeyDown={guardFormImeEnter}>
              <div className="roster-dialog-body">
                {cState?.error ? <div className="roster-dialog-error" role="alert">{cState.error}</div> : null}
                <div className="roster-dialog-field"><label htmlFor="comm-contact-name" className="roster-dialog-label">显示名称</label><input id="comm-contact-name" type="text" className="roster-dialog-input" value={cState?.name ?? ''} onChange={(e) => setDlg((p) => (p.kind === 'create' ? { ...p, name: e.target.value } : p))} onKeyDown={stopImeKey} placeholder="同事姓名、客户或助手名" disabled={cState?.phase === 'submitting'} autoFocus required /></div>
                <div className="roster-dialog-field"><label htmlFor="comm-contact-kind" className="roster-dialog-label">身份类型</label><Select id="comm-contact-kind" ariaLabel="身份类型" value={cState?.idKind ?? 'internal'} onChange={(v) => setDlg((p) => (p.kind === 'create' ? { ...p, idKind: v as CommIdentityKind } : p))} options={KINDS} disabled={cState?.phase === 'submitting'} /></div>
                <div className="roster-dialog-field"><label htmlFor="comm-contact-bio" className="roster-dialog-label">简介（可选）</label><input id="comm-contact-bio" type="text" className="roster-dialog-input" value={cState?.bio ?? ''} onChange={(e) => setDlg((p) => (p.kind === 'create' ? { ...p, bio: e.target.value } : p))} onKeyDown={stopImeKey} placeholder="团队角色或联系备注" disabled={cState?.phase === 'submitting'} /></div>
              </div>
              <div className="roster-dialog-footer">
                <Dialog.Close className="roster-dialog-btn" disabled={cState?.phase === 'submitting'}>取消</Dialog.Close>
                <button type="submit" className="roster-dialog-btn is-primary" disabled={cState?.phase === 'submitting' || !cState?.name.trim()}>{cState?.phase === 'submitting' ? '创建中…' : '创建'}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
