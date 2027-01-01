import {
  useEffect,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import { ensureCutTextInstalled } from '../lib/cut-text';
import {
  isImeComposingKeyEvent,
  shouldIgnoreDialogEscape,
  type ImeKeyEventLike,
} from '../lib/ime';
import './primitives.css';

function ImeSafeDialogRoot<Payload = unknown>({
  onOpenChange,
  ...props
}: ComponentProps<typeof BaseDialog.Root<Payload>>) {
  const handleOpenChange: ComponentProps<
    typeof BaseDialog.Root<Payload>
  >['onOpenChange'] = (nextOpen, eventDetails) => {
    if (
      !nextOpen &&
      eventDetails?.reason === 'escape-key' &&
      isImeComposingKeyEvent(eventDetails.event as ImeKeyEventLike)
    ) {
      eventDetails.cancel();
      return;
    }
    onOpenChange?.(nextOpen, eventDetails);
  };

  return <BaseDialog.Root {...props} onOpenChange={handleOpenChange} />;
}

function ImeSafeDialogPopup({
  onKeyDown,
  ...props
}: ComponentProps<typeof BaseDialog.Popup>) {
  const handleKeyDown: ComponentProps<typeof BaseDialog.Popup>['onKeyDown'] = (
    event,
  ) => {
    if (shouldIgnoreDialogEscape(event)) {
      event.preventBaseUIHandler();
      event.stopPropagation();
    }
    onKeyDown?.(event);
  };

  return <BaseDialog.Popup {...props} onKeyDown={handleKeyDown} />;
}

// eslint-disable-next-line react-refresh/only-export-components -- Compound Dialog namespace re-export
export const Dialog = {
  ...BaseDialog,
  Root: ImeSafeDialogRoot,
  Popup: ImeSafeDialogPopup,
};

let openDialogCount = 0;

function syncOverlayOpenClass(delta: 1 | -1): void {
  if (typeof document === 'undefined') return;
  openDialogCount = Math.max(0, openDialogCount + delta);
  document.documentElement.classList.toggle('overlay-open', openDialogCount > 0);
}

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Elastic fit-content width (340px–440px) with `contain: inline-size` on non-button children. Default true. */
  fit?: boolean;
  className?: string;
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  fit = true,
  className,
}: ModalDialogProps) {
  useEffect(() => {
    ensureCutTextInstalled();
  }, []);

  useEffect(() => {
    if (!open) return;
    syncOverlayOpenClass(1);
    return () => {
      syncOverlayOpenClass(-1);
    };
  }, [open]);

  const popupClass = [
    'tone-dialog-popup',
    fit ? 'tone-dialog-popup--fit' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => onOpenChange(nextOpen)}>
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
