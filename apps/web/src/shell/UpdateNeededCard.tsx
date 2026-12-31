import { ArrowRight, X } from 'lucide-react';
import type { UpdateCheckResponse } from '../api/types';
import './update-ui.css';

export interface UpdateNeededCardProps {
  updateCheck?: UpdateCheckResponse | null;
  required?: boolean;
  onOpenWhatsNew: () => void;
  onDismiss?: () => void;
}

export function UpdateNeededCard({
  updateCheck,
  required = false,
  onOpenWhatsNew,
  onDismiss,
}: UpdateNeededCardProps) {
  if (!updateCheck?.update_available) {
    return null;
  }

  const currentVersion = updateCheck.current_version;
  const latestVersion = updateCheck.latest_version ?? '最新版';

  return (
    <section
      className={`update-needed-card${required ? ' is-required' : ''}`}
      aria-label={required ? '需要升级系统版本' : '发现可用更新'}
    >
      <div className="update-needed-header">
        <div className="update-needed-title-row">
          <span
            className={`update-needed-dot${required ? ' is-required' : ''}`}
            aria-hidden="true"
          />
          <h3 className="update-needed-title">
            {required ? '需要更新实例' : '有新版本可用'}
          </h3>
        </div>
        {!required && onDismiss ? (
          <button
            type="button"
            className="update-needed-dismiss"
            onClick={onDismiss}
            aria-label="暂时隐藏更新提示"
          >
            <X size={14} strokeWidth={1.75} />
          </button>
        ) : null}
      </div>

      <div className="update-needed-meta">
        <span className="update-needed-delta tabular-nums">
          <span className="update-needed-version">{currentVersion}</span>
          <ArrowRight size={12} strokeWidth={1.75} aria-hidden="true" />
          <span className="update-needed-version">{latestVersion}</span>
        </span>
        <button
          type="button"
          className="update-needed-btn"
          onClick={onOpenWhatsNew}
        >
          查看更新
        </button>
      </div>
    </section>
  );
}
