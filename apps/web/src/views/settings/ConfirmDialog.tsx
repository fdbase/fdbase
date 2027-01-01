import { X } from 'lucide-react';
import { Dialog } from '../../primitives';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  busy = false,
  onConfirm,
  onOpenChange,
}: ConfirmDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="settings-dialog-backdrop" />
        <Dialog.Popup className="settings-dialog-popup is-compact">
          <div className="settings-dialog-header">
            <Dialog.Title className="settings-dialog-title">{title}</Dialog.Title>
            <Dialog.Close className="sheet-close-btn" aria-label="关闭">
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>
          <div className="settings-dialog-body">
            <Dialog.Description className="settings-dialog-desc">
              {description}
            </Dialog.Description>
          </div>
          <div className="settings-dialog-footer">
            <Dialog.Close className="settings-action-btn" disabled={busy}>
              取消
            </Dialog.Close>
            <button
              type="button"
              className="settings-action-btn is-danger"
              onClick={onConfirm}
              disabled={busy}
            >
              {busy ? '处理中…' : confirmLabel}
            </button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
