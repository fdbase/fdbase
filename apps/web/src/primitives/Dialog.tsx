import type { ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import './primitives.css';

export { Dialog };

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
}: ModalDialogProps) {
  const popupClass = className
    ? `tone-dialog-popup ${className}`
    : 'tone-dialog-popup';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="tone-dialog-backdrop" />
        <Dialog.Popup className={popupClass}>
          <div className="tone-dialog-header">
            <Dialog.Title className="tone-dialog-title">{title}</Dialog.Title>
            <Dialog.Close className="tone-dialog-close" aria-label="关闭">
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>
          {description ? (
            <Dialog.Description className="tone-dialog-desc">
              {description}
            </Dialog.Description>
          ) : null}
          <div className="tone-dialog-body">{children}</div>
          {footer ? <div className="tone-dialog-footer">{footer}</div> : null}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
