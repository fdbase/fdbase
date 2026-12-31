import { useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import type { MemoryAuthorKind, MemoryVersionView } from '../api/types';

export interface MemoryVersionsPanelProps {
  currentRev: number;
  versions: MemoryVersionView[] | undefined;
  loading: boolean;
  restoring: boolean;
  onRestore: (versionRev: number) => Promise<boolean>;
  onClose: () => void;
}

const AUTHOR_LABELS: Record<MemoryAuthorKind, string> = {
  user: '用户',
  agent_hitl: 'Agent 审批',
  dream: '后台整理',
  import: '导入',
  system: '系统',
};

function formatVersionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

export function MemoryVersionsPanel({
  currentRev,
  versions,
  loading,
  restoring,
  onRestore,
  onClose,
}: MemoryVersionsPanelProps) {
  const [confirmRev, setConfirmRev] = useState<number | null>(null);

  const handleConfirmRestore = async (versionRev: number) => {
    const ok = await onRestore(versionRev);
    if (ok) {
      setConfirmRev(null);
    }
  };

  return (
    <section
      className="mem-versions-panel"
      aria-label="记忆版本历史快照"
    >
      <div className="mem-versions-head">
        <span className="mem-versions-title">
          <History size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>版本历史</span>
          <span className="mem-versions-current tabular-nums">
            当前 v{currentRev}
          </span>
        </span>
        <button
          type="button"
          className="mem-banner-close tone-focus"
          aria-label="收起版本历史"
          onClick={onClose}
        >
          <X size={13} strokeWidth={1.8} />
        </button>
      </div>

      {loading && (!versions || versions.length === 0) ? (
        <div className="mem-versions-empty" role="status">
          正在加载版本历史…
        </div>
      ) : !versions || versions.length === 0 ? (
        <div className="mem-versions-empty">暂无历史版本快照。</div>
      ) : (
        <ul className="mem-versions-list">
          {versions.map((ver) => {
            const isConfirming = confirmRev === ver.version_rev;
            const isCurrent = ver.version_rev === currentRev;

            return (
              <li key={ver.id} className="mem-version-item">
                <div className="mem-version-meta">
                  <div className="mem-version-badges">
                    <span className="mem-rev-badge tabular-nums">
                      v{ver.version_rev}
                    </span>
                    <span className="mem-author-badge">
                      {AUTHOR_LABELS[ver.author_kind] ?? ver.author_kind}
                    </span>
                    <span
                      className={`mem-tier-badge${ver.tier === 'hot_index' ? ' is-hot' : ''}`}
                    >
                      {ver.tier === 'hot_index' ? '热层' : '冷层'}
                    </span>
                  </div>
                  <span className="mem-timestamp tabular-nums">
                    {formatVersionTime(ver.created_at)}
                  </span>
                </div>

                <p className="mem-version-content">{ver.content}</p>

                {ver.change_reason ? (
                  <p className="mem-version-reason">{ver.change_reason}</p>
                ) : null}

                <div className="mem-version-footer">
                  {isConfirming ? (
                    <div className="mem-version-confirm">
                      <span className="mem-version-confirm-prompt tabular-nums">
                        确认还原至 v{ver.version_rev}？
                      </span>
                      <button
                        type="button"
                        className="mem-ghost-btn tone-focus"
                        disabled={restoring}
                        onClick={() => setConfirmRev(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="mem-primary-btn tone-focus"
                        disabled={restoring}
                        onClick={() => void handleConfirmRestore(ver.version_rev)}
                      >
                        {restoring ? '还原中…' : '确认还原'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="mem-action-pill tone-focus"
                      disabled={restoring || isCurrent}
                      onClick={() => setConfirmRev(ver.version_rev)}
                    >
                      <RotateCcw size={12} strokeWidth={1.8} />
                      <span>{isCurrent ? '当前版本' : '还原'}</span>
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
