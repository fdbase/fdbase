import type { FormEvent, KeyboardEvent } from 'react';
import { X } from 'lucide-react';
import type { SpaceSummary } from '../api/types';
import type { SplitCardDialogState } from '../hooks/useSplitCard';
import { guardFormImeEnter } from '../lib/ime';
import { Dialog, Select } from '../primitives';

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export interface SplitCardDialogsProps {
  readonly dialog: SplitCardDialogState;
  readonly spaces: readonly SpaceSummary[];
  readonly setNewOpen: (open: boolean) => void;
  readonly closeDialog: () => void;
  readonly updateCreateField: (
    field: 'spaceId' | 'title' | 'agentName',
    value: string,
  ) => void;
  readonly updateRenameTitle: (value: string) => void;
  readonly handleCreateConversation: (
    event: FormEvent<HTMLFormElement>,
  ) => Promise<void>;
  readonly handleRenameSubmit: (
    event: FormEvent<HTMLFormElement>,
  ) => Promise<void>;
  readonly handleDeleteConfirm: () => Promise<void>;
}

export function SplitCardDialogs({
  dialog,
  spaces,
  setNewOpen,
  closeDialog,
  updateCreateField,
  updateRenameTitle,
  handleCreateConversation,
  handleRenameSubmit,
  handleDeleteConfirm,
}: SplitCardDialogsProps) {
  const createDialog = dialog.kind === 'create' ? dialog : null;
  const renameDialog = dialog.kind === 'rename' ? dialog : null;
  const deleteDialog = dialog.kind === 'delete' ? dialog : null;

  const handleDialogInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      isImeComposing(event) &&
      (event.key === 'Enter' || event.key === 'Escape')
    ) {
      event.stopPropagation();
    }
  };

  return (
    <>
      <Dialog.Root open={Boolean(createDialog)} onOpenChange={setNewOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                新建对话
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            <form
              onSubmit={(e) => void handleCreateConversation(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="roster-dialog-body">
                {createDialog?.error ? (
                  <div className="roster-dialog-error" role="alert">
                    {createDialog.error}
                  </div>
                ) : null}

                <div className="roster-dialog-field">
                  <label
                    htmlFor="new-conv-space"
                    className="roster-dialog-label"
                  >
                    所属空间
                  </label>
                  <Select
                    id="new-conv-space"
                    ariaLabel="所属空间"
                    value={createDialog?.spaceId ?? ''}
                    onChange={(nextSpaceId) =>
                      updateCreateField('spaceId', nextSpaceId)
                    }
                    options={spaces.map((space) => ({
                      value: space.id,
                      label: space.name,
                    }))}
                    placeholder="选择空间"
                    disabled={
                      createDialog?.phase === 'submitting' ||
                      spaces.length === 0
                    }
                    required
                  />
                </div>

                <div className="roster-dialog-field">
                  <label
                    htmlFor="new-conv-title"
                    className="roster-dialog-label"
                  >
                    对话标题
                  </label>
                  <input
                    id="new-conv-title"
                    type="text"
                    className="roster-dialog-input"
                    value={createDialog?.title ?? ''}
                    onChange={(e) => updateCreateField('title', e.target.value)}
                    onKeyDown={handleDialogInputKeyDown}
                    placeholder="例如：生产发布预检、需求拆解（可选）"
                    disabled={createDialog?.phase === 'submitting'}
                    autoFocus
                  />
                </div>

                <div className="roster-dialog-field">
                  <label
                    htmlFor="new-conv-agent"
                    className="roster-dialog-label"
                  >
                    助手名称（可选）
                  </label>
                  <input
                    id="new-conv-agent"
                    type="text"
                    className="roster-dialog-input"
                    value={createDialog?.agentName ?? ''}
                    onChange={(e) =>
                      updateCreateField('agentName', e.target.value)
                    }
                    onKeyDown={handleDialogInputKeyDown}
                    placeholder="默认：FDBase 助手"
                    disabled={createDialog?.phase === 'submitting'}
                  />
                </div>
              </div>

              <div className="roster-dialog-footer">
                <Dialog.Close
                  className="roster-dialog-btn"
                  disabled={createDialog?.phase === 'submitting'}
                >
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="roster-dialog-btn is-primary"
                  disabled={
                    createDialog?.phase === 'submitting' ||
                    !createDialog?.spaceId
                  }
                >
                  {createDialog?.phase === 'submitting'
                    ? '创建中…'
                    : '创建并进入'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={Boolean(renameDialog)}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                重命名对话
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            <form
              onSubmit={(e) => void handleRenameSubmit(e)}
              onKeyDown={guardFormImeEnter}
            >
              <div className="roster-dialog-body">
                {renameDialog?.error ? (
                  <div className="roster-dialog-error" role="alert">
                    {renameDialog.error}
                  </div>
                ) : null}

                <div className="roster-dialog-field">
                  <label
                    htmlFor="rename-conv-title"
                    className="roster-dialog-label"
                  >
                    新标题
                  </label>
                  <input
                    id="rename-conv-title"
                    type="text"
                    className="roster-dialog-input"
                    value={renameDialog?.title ?? ''}
                    onChange={(e) => updateRenameTitle(e.target.value)}
                    onKeyDown={handleDialogInputKeyDown}
                    disabled={renameDialog?.phase === 'submitting'}
                    autoFocus
                    required
                  />
                </div>
              </div>

              <div className="roster-dialog-footer">
                <Dialog.Close
                  className="roster-dialog-btn"
                  disabled={renameDialog?.phase === 'submitting'}
                >
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="roster-dialog-btn is-primary"
                  disabled={
                    renameDialog?.phase === 'submitting' ||
                    !renameDialog?.title.trim()
                  }
                >
                  {renameDialog?.phase === 'submitting' ? '保存中…' : '保存'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      <Dialog.Root
        open={Boolean(deleteDialog)}
        onOpenChange={(open) => {
          if (!open) closeDialog();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除对话
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            <div className="roster-dialog-body">
              {deleteDialog?.error ? (
                <div className="roster-dialog-error" role="alert">
                  {deleteDialog.error}
                </div>
              ) : null}
              <Dialog.Description className="roster-dialog-desc">
                确定删除对话「{deleteDialog?.target.title || '未命名对话'}」吗？该会话的历史消息将一并移除且无法恢复。
              </Dialog.Description>
            </div>

            <div className="roster-dialog-footer">
              <Dialog.Close
                className="roster-dialog-btn"
                disabled={deleteDialog?.phase === 'submitting'}
              >
                取消
              </Dialog.Close>
              <button
                type="button"
                className="roster-dialog-btn is-danger"
                onClick={() => void handleDeleteConfirm()}
                disabled={deleteDialog?.phase === 'submitting'}
              >
                {deleteDialog?.phase === 'submitting' ? '删除中…' : '确认删除'}
              </button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
