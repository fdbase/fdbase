import { X } from 'lucide-react';
import { Dialog } from '../../primitives';
import type { ProviderEditorAssist, ProvidersHook } from './useProviderEditorAssist';
import { ProviderEditorFields } from './ProviderEditorFields';

export function ProviderEditorDialog({ ps, assist }: { ps: ProvidersHook; assist: ProviderEditorAssist }) {
  const { editor, handleSaveProvider } = ps;
  const { handleDialogOpenChange, handleDialogKeyDown } = assist;
  const { phase } = ps;
  const isSaving = phase.status === 'saving';
  return (
    <>
      {/* Create / Edit Provider Dialog */}
      <Dialog.Root
        open={editor.mode !== 'closed'}
        onOpenChange={handleDialogOpenChange}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">
                {editor.editingProvider ? '编辑模型供应商' : '添加模型供应商'}
              </Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <form
              onSubmit={(e) => void handleSaveProvider(e)}
              onKeyDown={handleDialogKeyDown}
            >
              <ProviderEditorFields ps={ps} assist={assist} />
              <div className="settings-dialog-footer">
                <Dialog.Close className="settings-action-btn" disabled={isSaving}>
                  取消
                </Dialog.Close>
                <button
                  type="submit"
                  className="settings-action-btn is-primary"
                  disabled={isSaving}
                >
                  {isSaving
                    ? '保存中…'
                    : editor.editingProvider
                      ? '保存更改'
                      : '添加供应商'}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
