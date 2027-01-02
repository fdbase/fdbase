import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import { createConversation, updateConversation } from '../api/endpoints';
import type { ConversationSummary, SpaceId, SpaceSummary } from '../api/types';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Select } from '../primitives';

const stopImeKey = (e: KeyboardEvent<HTMLInputElement>) => {
  if ((e.nativeEvent.isComposing || e.keyCode === 229) && (e.key === 'Enter' || e.key === 'Escape')) e.stopPropagation();
};

type GroupDraft = { spaceId: SpaceId; title: string; phase: 'idle' | 'submitting'; error: string | null };

export interface CommGroupDialogProps {
  readonly open: boolean;
  readonly spaces: readonly SpaceSummary[];
  readonly defaultSpaceId: SpaceId;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (conv: ConversationSummary) => void;
}

export function CommGroupDialog({ open, spaces, defaultSpaceId, onOpenChange, onCreated }: CommGroupDialogProps) {
  const [draft, setDraft] = useState<GroupDraft>({ spaceId: defaultSpaceId, title: '', phase: 'idle', error: null });

  useEffect(() => {
    if (open) setDraft({ spaceId: defaultSpaceId, title: '', phase: 'idle', error: null });
  }, [defaultSpaceId, open]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (draft.phase === 'submitting') return;
    const title = draft.title.trim();
    if (!draft.spaceId || !title) return;
    setDraft((p) => ({ ...p, phase: 'submitting', error: null }));
    try {
      const created = await createConversation({ space_id: draft.spaceId, title });
      const promoted = await updateConversation(created.id, { space_kind: 'group' });
      onOpenChange(false);
      onCreated(promoted);
    } catch (err) {
      setDraft((p) => ({ ...p, phase: 'idle', error: humanizeApiError(err) }));
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="roster-dialog-backdrop" />
        <Dialog.Popup className="roster-dialog-popup">
          <div className="roster-dialog-header">
            <Dialog.Title className="roster-dialog-title">发起群聊</Dialog.Title>
            <Dialog.Close className="roster-dialog-close" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
          </div>
          <form onSubmit={(e) => void handleSubmit(e)} onKeyDown={guardFormImeEnter}>
            <div className="roster-dialog-body">
              {draft.error ? <div className="roster-dialog-error" role="alert">{draft.error}</div> : null}
              <div className="roster-dialog-field"><label htmlFor="group-space" className="roster-dialog-label">所属空间</label><Select id="group-space" ariaLabel="所属空间" value={draft.spaceId} onChange={(spaceId) => setDraft((p) => ({ ...p, spaceId }))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} placeholder="选择空间" disabled={draft.phase === 'submitting'} required /></div>
              <div className="roster-dialog-field"><label htmlFor="group-title" className="roster-dialog-label">群聊名称</label><input id="group-title" type="text" className="roster-dialog-input" value={draft.title} onChange={(e) => setDraft((p) => ({ ...p, title: e.target.value }))} onKeyDown={stopImeKey} placeholder="例如：产品发布协作群" disabled={draft.phase === 'submitting'} autoFocus required /></div>
            </div>
            <div className="roster-dialog-footer">
              <Dialog.Close className="roster-dialog-btn" disabled={draft.phase === 'submitting'}>取消</Dialog.Close>
              <button type="submit" className="roster-dialog-btn is-primary" disabled={draft.phase === 'submitting' || !draft.spaceId || !draft.title.trim()}>{draft.phase === 'submitting' ? '创建中…' : '创建并添加成员'}</button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
