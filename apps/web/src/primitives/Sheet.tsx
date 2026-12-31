import type { ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import './primitives.css';

export type SheetSide = 'right' | 'left' | 'bottom';

export interface SheetProps {
  side?: SheetSide;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Sheet({
  side = 'right',
  open,
  onOpenChange,
  title,
  description,
  children,
  className,
}: SheetProps) {
  const popupClass = className
    ? `tone-sheet-popup tone-sheet-popup--${side} ${className}`
    : `tone-sheet-popup tone-sheet-popup--${side}`;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="tone-sheet-backdrop" />
        <Dialog.Popup className={popupClass}>
          <div className="tone-sheet-header">
            <div className="tone-sheet-heading">
              <Dialog.Title className="tone-sheet-title">{title}</Dialog.Title>
              {description ? (
                <Dialog.Description className="tone-sheet-desc">
                  {description}
                </Dialog.Description>
              ) : null}
            </div>
            <Dialog.Close className="tone-sheet-close" aria-label="关闭">
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>
          <div className="tone-sheet-body">{children}</div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
