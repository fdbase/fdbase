import { useEffect } from 'react';
import { X } from 'lucide-react';
import { useAppActions, useAppRealtime } from '../state/app-store';
import './update-ui.css';

const AUTO_DISMISS_MS = 8000;

export interface UpdaterLiveToastProps {
  onOpenUpdaterSettings?: () => void;
  showSettingsAction?: boolean;
}

/**
 * Quiet, non-intrusive floating status toast for live ADR-0010 `updater.*`
 * lifecycle events received over `/api/v1/events/stream`.
 * Mounted in the app shell and subscribed narrowly to `useAppRealtime` so
 * unrelated workspace components never re-render on SSE ticks.
 */
export function UpdaterLiveToast({
  onOpenUpdaterSettings,
  showSettingsAction = true,
}: UpdaterLiveToastProps) {
  const { updaterNotice } = useAppRealtime();
  const { dismissUpdaterNotice } = useAppActions();

  useEffect(() => {
    if (!updaterNotice) return;
    const timer = window.setTimeout(() => {
      dismissUpdaterNotice();
    }, AUTO_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [dismissUpdaterNotice, updaterNotice]);

  if (!updaterNotice) {
    return null;
  }

  const isAlert =
    updaterNotice.tone === 'danger' || updaterNotice.tone === 'warning';
  const dotClass =
    updaterNotice.tone === 'danger'
      ? ' is-danger'
      : updaterNotice.tone === 'warning'
        ? ' is-warning'
        : '';

  return (
    <aside
      className="updater-live-toast"
      role={isAlert ? 'alert' : 'status'}
      aria-live={isAlert ? 'assertive' : 'polite'}
      data-updater-event={updaterNotice.eventType}
    >
      <span
        className={`updater-live-toast-dot${dotClass}`}
        aria-hidden="true"
      />
      <div className="updater-live-toast-body">
        <p className="updater-live-toast-title">{updaterNotice.title}</p>
        {updaterNotice.detail ? (
          <p className="updater-live-toast-detail">{updaterNotice.detail}</p>
        ) : null}
      </div>
      <div className="updater-live-toast-actions">
        {showSettingsAction && onOpenUpdaterSettings ? (
          <button
            type="button"
            className="updater-live-toast-link"
            onClick={() => {
              dismissUpdaterNotice();
              onOpenUpdaterSettings();
            }}
          >
            查看
          </button>
        ) : null}
        <button
          type="button"
          className="update-needed-dismiss"
          onClick={dismissUpdaterNotice}
          aria-label="关闭更新通知"
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      </div>
    </aside>
  );
}
