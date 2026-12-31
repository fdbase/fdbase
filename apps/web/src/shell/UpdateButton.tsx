import { ArrowUpCircle } from 'lucide-react';
import type { UpdateCheckResponse } from '../api/types';
import { ActionTooltip } from '../primitives/BasePrimitives';
import './update-ui.css';

export interface UpdateButtonProps {
  updateCheck?: UpdateCheckResponse | null;
  onOpenWhatsNew: () => void;
  className?: string;
}

export function UpdateButton({
  updateCheck,
  onOpenWhatsNew,
  className,
}: UpdateButtonProps) {
  if (!updateCheck?.update_available) {
    return null;
  }

  const label = updateCheck.latest_version
    ? `发现新版本 ${updateCheck.latest_version}`
    : '发现可用更新';

  return (
    <ActionTooltip label={label} side="right">
      <button
        type="button"
        className={`update-rail-btn${className ? ` ${className}` : ''}`}
        onClick={onOpenWhatsNew}
        aria-label={label}
      >
        <ArrowUpCircle size={18} strokeWidth={1.75} />
        <span className="nav-rail-dot" aria-hidden="true">
          <span className="notification-dot unread" />
        </span>
      </button>
    </ActionTooltip>
  );
}
