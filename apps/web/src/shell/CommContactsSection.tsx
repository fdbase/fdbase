import { useCallback, useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { listBots } from '../api/bots';
import type { BotSummary } from '../api/botsTypes';
import { humanizeApiError } from '../api/client';
import { createCommIdentity, listCommIdentities, type CommIdentityKind, type CommIdentityView } from '../api/comm';
import type { ConversationId, SpaceId } from '../api/types';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Select } from '../primitives';
import { CommAvatar, CommChannelGlyph } from './CommAvatar';
import type { UnifiedContactItem } from './commContactsTypes';

const stopImeKey = (e: KeyboardEvent<HTMLInputElement>) => {
  if ((e.nativeEvent.isComposing || e.keyCode === 229) && (e.key === 'Enter' || e.key === 'Escape')) e.stopPropagation();
};

const KINDS: { value: CommIdentityKind; label: string }[] = [
  { value: 'internal', label: '内部同事' }, { value: 'external', label: '外部联系人' }, { value: 'agent', label: 'AI 助手' },
];

type ContactDraft = { name: string; idKind: CommIdentityKind; bio: string; phase: 'idle' | 'submitting'; error: string | null };
const EMPTY_DRAFT: ContactDraft = { name: '', idKind: 'internal', bio: '', phase: 'idle', error: null };

export interface CommContactsSectionProps {
  readonly spaceId: SpaceId | null;
  readonly searchQuery: string;
  readonly selectedContactId: string | null;
  readonly supervisorConversationId: ConversationId | null;
  readonly botsEnabled?: boolean;
  readonly refreshSeq: number;
  readonly createDialogOpen: boolean;
  readonly onCreateDialogOpenChange: (open: boolean) => void;
  readonly onSelectContact: (contact: UnifiedContactItem) => void;
  readonly onIdentitiesLoaded?: (identities: CommIdentityView[]) => void;
}

export function CommContactsSection({
  spaceId, searchQuery, selectedContactId, supervisorConversationId, botsEnabled = true,
  refreshSeq, createDialogOpen, onCreateDialogOpenChange, onSelectContact, onIdentitiesLoaded,
}: CommContactsSectionProps) {
  const [identities, setIdentities] = useState<CommIdentityView[]>([]);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [loadPhase, setLoadPhase] = useState<'idle' | 'loading' | 'error'>('idle');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cState, setCState] = useState<ContactDraft>(EMPTY_DRAFT);

  const fetchList = useCallback(async (signal?: AbortSignal) => {
    if (!spaceId) { setIdentities([]); setBots([]); return; }
    setLoadPhase('loading'); setLoadError(null);
    try {
      const [rows, botRows] = await Promise.all([
        listCommIdentities(spaceId, { q: searchQuery.trim() || null }, signal),
        botsEnabled ? listBots(spaceId, signal).catch(() => [] as BotSummary[]) : Promise.resolve([] as BotSummary[]),
      ]);
      if (signal?.aborted) return;
      setIdentities(rows); setBots(botRows); onIdentitiesLoaded?.(rows); setLoadPhase('idle');
    } catch (err) {
      if (signal?.aborted) return;
      setLoadError(humanizeApiError(err)); setLoadPhase('error');
    }
  }, [botsEnabled, onIdentitiesLoaded, searchQuery, spaceId]);

  useEffect(() => {
    const c = new AbortController();
    void fetchList(c.signal);
    return () => c.abort();
  }, [fetchList, refreshSeq]);

  useEffect(() => { if (createDialogOpen) setCState(EMPTY_DRAFT); }, [createDialogOpen]);

  const contacts = useMemo<UnifiedContactItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const list: UnifiedContactItem[] = [];
    const linkedBotIds = new Set(identities.map((i) => i.bot_id).filter(Boolean));
    const hasSup = identities.some((i) => i.kind === 'agent' && i.display_name.startsWith('总管'));
    if (spaceId && !hasSup) {
      const sup: UnifiedContactItem = { kind: 'supervisor', id: 'supervisor', displayName: '总管', bio: '跨模块任务调度与日常协作助手', conversationId: supervisorConversationId };
      if (!q || `${sup.displayName} ${sup.bio}`.toLowerCase().includes(q)) list.push(sup);
    }
    for (const bot of bots) {
      if (bot.enabled === false || linkedBotIds.has(bot.id)) continue;
      const bio = bot.description?.trim() || `@${bot.handle}`;
      if (!q || `${bot.display_name} ${bio} ${bot.handle}`.toLowerCase().includes(q)) {
        list.push({ kind: 'bot', id: `bot:${bot.id}`, displayName: bot.display_name, bio, bot });
      }
    }
    for (const id of identities) {
      const ext = (id.channel_bindings ?? []).filter((b) => b.protocol !== 'native');
      const bio = id.bio?.trim() || ext[0]?.external_handle || '';
      if (!q || `${id.display_name} ${bio} ${ext.map((b) => b.external_handle).join(' ')}`.toLowerCase().includes(q)) {
        list.push({ kind: 'identity', id: id.id, displayName: id.display_name, bio, identity: id });
      }
    }
    return list;
  }, [bots, identities, searchQuery, spaceId, supervisorConversationId]);

  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!spaceId || cState.phase === 'submitting' || !cState.name.trim()) return;
    setCState((p) => ({ ...p, phase: 'submitting', error: null }));
    try {
      const created = await createCommIdentity(spaceId, { display_name: cState.name.trim(), kind: cState.idKind, bio: cState.bio.trim() || null });
      onCreateDialogOpenChange(false);
      const next = [...identities, created];
      setIdentities(next); onIdentitiesLoaded?.(next);
      onSelectContact({ kind: 'identity', id: created.id, displayName: created.display_name, bio: created.bio?.trim() || '', identity: created });
    } catch (err) {
      setCState((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) }));
    }
  };

  return (
    <section className="wechat-msg-list" aria-label="联系人列表" data-comm-contacts-list="">
      {!spaceId ? <div className="roster-empty">请先选择工作空间</div> : loadPhase === 'loading' && contacts.length === 0 ? <div className="roster-empty">正在加载联系人…</div> : loadPhase === 'error' ? <div className="roster-empty" role="alert">{loadError || '加载联系人失败'}</div> : contacts.length === 0 ? <div className="roster-empty">暂无联系人，点击右上角 + 添加</div> : contacts.map((contact) => {
        const selected = contact.id === selectedContactId;
        const isAgent = contact.kind === 'supervisor' || contact.kind === 'bot' || contact.identity.kind === 'agent';
        const ext = contact.kind === 'identity' ? (contact.identity.channel_bindings ?? []).filter((b) => b.protocol !== 'native') : [];
        return (
          <div key={contact.id} className={`wechat-msg-row${selected ? ' is-selected' : ''}`} data-comm-identity-id={contact.id} data-comm-contact-kind={contact.kind}>
            <button type="button" className="wechat-msg-btn" onClick={() => onSelectContact(contact)} aria-current={selected ? 'true' : undefined}>
              <CommAvatar kind={isAgent ? 'agent' : 'human'} seed={contact.displayName || contact.id} label={contact.displayName} avatarUrl={contact.kind === 'identity' ? contact.identity.avatar_url : null} size="md" />
              <span className="wechat-msg-body">
                <span className="wechat-msg-top">
                  <span className="wechat-msg-title truncate">{contact.displayName}</span>
                  {ext.length > 0 ? (
                    <span className="comm-contact-channels">
                      {ext.slice(0, 3).map((b) => <CommChannelGlyph key={b.id} protocol={b.protocol} adapterId={b.adapter_id} label={b.display_label || b.external_handle} />)}
                    </span>
                  ) : null}
                </span>
                <span className="wechat-msg-bottom"><span className="wechat-msg-preview truncate">{contact.bio || '查看名片'}</span></span>
              </span>
            </button>
          </div>
        );
      })}

      <Dialog.Root open={createDialogOpen} onOpenChange={onCreateDialogOpenChange}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">添加联系人</Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
            </div>
            <form onSubmit={(e) => void handleCreate(e)} onKeyDown={guardFormImeEnter}>
              <div className="roster-dialog-body">
                {cState.error ? <div className="roster-dialog-error" role="alert">{cState.error}</div> : null}
                <div className="roster-dialog-field"><label htmlFor="comm-contact-name" className="roster-dialog-label">显示名称</label><input id="comm-contact-name" type="text" className="roster-dialog-input" value={cState.name} onChange={(e) => setCState((p) => ({ ...p, name: e.target.value }))} onKeyDown={stopImeKey} placeholder="同事姓名、客户或助手名" disabled={cState.phase === 'submitting'} autoFocus required /></div>
                <div className="roster-dialog-field"><label htmlFor="comm-contact-kind" className="roster-dialog-label">身份类型</label><Select id="comm-contact-kind" ariaLabel="身份类型" value={cState.idKind} onChange={(v) => setCState((p) => ({ ...p, idKind: v as CommIdentityKind }))} options={KINDS} disabled={cState.phase === 'submitting'} /></div>
                <div className="roster-dialog-field"><label htmlFor="comm-contact-bio" className="roster-dialog-label">简介（可选）</label><input id="comm-contact-bio" type="text" className="roster-dialog-input" value={cState.bio} onChange={(e) => setCState((p) => ({ ...p, bio: e.target.value }))} onKeyDown={stopImeKey} placeholder="团队角色或联系备注" disabled={cState.phase === 'submitting'} /></div>
              </div>
              <div className="roster-dialog-footer">
                <Dialog.Close className="roster-dialog-btn" disabled={cState.phase === 'submitting'}>取消</Dialog.Close>
                <button type="submit" className="roster-dialog-btn is-primary" disabled={cState.phase === 'submitting' || !cState.name.trim()}>{cState.phase === 'submitting' ? '创建中…' : '创建'}</button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </section>
  );
}
