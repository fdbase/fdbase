import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '../primitives';
import { ArrowRight, Check, Copy, RefreshCw, X } from 'lucide-react';
import { humanizeApiError } from '../api/client';
import { checkUpdates, listUpdateJobs } from '../api/endpoints';
import type { SystemVersionInfo } from '../api/system';
import type {
  UpdateCheckResponse,
  UpdateJobStatus,
  UpdateJobSummary,
} from '../api/types';
import announcementsData from './announcements.json';
import './whats-new-sheet.css';

export interface AnnouncementEntry {
  version: string;
  date: string;
  title: string;
  important: boolean;
  highlights: string[];
}

export const WHATS_NEW_SEEN_VERSION_KEY = 'fdbase.whatsNewSeenVersion';

const ANNOUNCEMENTS: AnnouncementEntry[] = Array.isArray(
  announcementsData.announcements,
)
  ? (announcementsData.announcements as AnnouncementEntry[])
  : [];

// eslint-disable-next-line react-refresh/only-export-components -- Pure announcement visibility helper exported alongside WhatsNewSheet.
export function shouldAutoShowAnnouncement(
  seenVersion: string | null,
): boolean {
  const latest = ANNOUNCEMENTS[0];
  if (!latest || !latest.important) {
    return false;
  }
  return seenVersion !== latest.version;
}

function markLatestAnnouncementSeen(): void {
  const latest = ANNOUNCEMENTS[0];
  if (!latest) return;
  try {
    window.localStorage.setItem(WHATS_NEW_SEEN_VERSION_KEY, latest.version);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export interface WhatsNewSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Legacy version info prop kept for backward compatibility with App.tsx. */
  versionInfo?: SystemVersionInfo;
  /** Live update check payload from AppProvider / checkUpdates(). */
  updateCheck?: UpdateCheckResponse | null;
  /** Optional callback to sync global update state after re-checking. */
  onRefreshCheck?: () => Promise<void> | void;
}

const JOB_STATUS_LABELS: Record<UpdateJobStatus, string> = {
  pending: '等待中',
  backing_up: '备份中',
  applying: '升级中',
  verifying: '探活中',
  succeeded: '已成功',
  rolled_back: '已回滚',
  failed: '失败',
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getJobStatusTone(status: UpdateJobStatus): string {
  if (status === 'succeeded') return ' is-succeeded';
  if (status === 'failed' || status === 'rolled_back') return ' is-failed';
  return ' is-active';
}

function renderNotes(notesMd: string | null | undefined) {
  const trimmed = notesMd?.trim();
  if (!trimmed) {
    const fallbackHighlights = ANNOUNCEMENTS[0]?.highlights ?? [];
    if (fallbackHighlights.length > 0) {
      return (
        <ul className="sheet-notes-list">
          {fallbackHighlights.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      );
    }
    return null;
  }

  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const bulletLines = lines.filter((line) => /^[-*•]\s+/.test(line));

  if (bulletLines.length === lines.length && bulletLines.length > 0) {
    return (
      <ul className="sheet-notes-list">
        {bulletLines.map((line, index) => (
          <li key={index}>{line.replace(/^[-*•]\s+/, '')}</li>
        ))}
      </ul>
    );
  }

  return <p className="sheet-notes-paragraph">{trimmed}</p>;
}

export function WhatsNewSheet({
  open,
  onOpenChange,
  versionInfo,
  updateCheck,
  onRefreshCheck,
}: WhatsNewSheetProps) {
  const [liveCheck, setLiveCheck] = useState<UpdateCheckResponse | null>(null);
  const [jobs, setJobs] = useState<UpdateJobSummary[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [checking, setChecking] = useState(false);
  const [feedback, setFeedback] = useState<{
    text: string;
    isError: boolean;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const effectiveCheck = liveCheck ?? updateCheck ?? null;
  const currentVersion =
    effectiveCheck?.current_version ?? versionInfo?.version ?? '0.1.0';
  const updateAvailable =
    effectiveCheck?.update_available ??
    Boolean(versionInfo?.updateAvailable);
  const latestVersion =
    effectiveCheck?.latest_version ?? versionInfo?.latestVersion ?? null;
  const channel = effectiveCheck?.channel ?? 'stable';
  const targetVersion = latestVersion ?? currentVersion;
  const upgradeCommand = `./deploy/scripts/upgrade-docker.sh ${targetVersion}`;

  const loadJobs = useCallback(async (signal?: AbortSignal) => {
    setLoadingJobs(true);
    try {
      const list = await listUpdateJobs(10, signal);
      setJobs(list);
    } catch {
      // Gracefully ignore when offline or unauthenticated in shell preview mode.
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    markLatestAnnouncementSeen();
    const controller = new AbortController();
    setFeedback(null);
    void loadJobs(controller.signal);
    return () => controller.abort();
  }, [open, loadJobs]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      markLatestAnnouncementSeen();
    }
    onOpenChange(nextOpen);
  };

  const handleRecheck = async () => {
    setChecking(true);
    setFeedback(null);
    try {
      const res = await checkUpdates();
      setLiveCheck(res);
      await onRefreshCheck?.();
      await loadJobs();
      setFeedback({
        text: res.update_available
          ? `检测到新版本 ${res.latest_version ?? ''}`
          : '已是当前通道最新版本。',
        isError: false,
      });
    } catch (err) {
      setFeedback({
        text: humanizeApiError(err),
        isError: true,
      });
    } finally {
      setChecking(false);
    }
  };

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(upgradeCommand);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setFeedback({
        text: '无法访问剪贴板，请手动复制上方命令。',
        isError: true,
      });
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="sheet-backdrop" />
        <Dialog.Popup className="whats-new-sheet">
          <div className="sheet-header">
            <Dialog.Title className="sheet-title">系统更新与版本说明</Dialog.Title>
            <Dialog.Close className="sheet-close-btn" aria-label="关闭">
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>

          <div className="sheet-body">
            <div className="sheet-version-banner">
              <div className="sheet-version-meta">
                <span className="sheet-version-label">
                  {updateAvailable ? '可升级版本' : '当前运行版本'}
                </span>
                <span className="sheet-version-sub">通道：{channel}</span>
              </div>
              <div className="sheet-version-delta tabular-nums">
                <span className="sheet-version-code">{currentVersion}</span>
                {updateAvailable && latestVersion ? (
                  <>
                    <ArrowRight size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span className="sheet-version-code">{latestVersion}</span>
                  </>
                ) : null}
              </div>
            </div>

            {feedback ? (
              <div
                className={`sheet-feedback${feedback.isError ? ' is-error' : ''}`}
                role="status"
              >
                {feedback.text}
              </div>
            ) : null}

            {ANNOUNCEMENTS.length > 0 ? (
              <div className="sheet-section">
                <h2 className="sheet-section-title">里程碑公告</h2>
                {ANNOUNCEMENTS.map((entry) => (
                  <div key={entry.version} className="sheet-notes-box">
                    <div className="sheet-version-meta">
                      <span className="sheet-version-label">
                        {entry.version} · {entry.title}
                      </span>
                      <span className="sheet-version-sub tabular-nums">
                        {entry.date}
                      </span>
                    </div>
                    <ul className="sheet-notes-list">
                      {entry.highlights.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : null}

            <div className="sheet-section">
              <h2 className="sheet-section-title">
                {updateAvailable && latestVersion
                  ? `版本 ${latestVersion} 变更摘要`
                  : '版本状态'}
              </h2>
              {updateAvailable ? (
                <div className="sheet-notes-box">
                  {renderNotes(effectiveCheck?.notes_md)}
                </div>
              ) : (
                <Dialog.Description className="sheet-rollback-box">
                  当前实例已是最新版本，无需执行升级操作。
                </Dialog.Description>
              )}
            </div>

            <div className="sheet-section">
              <h2 className="sheet-section-title">Docker 滚动升级命令</h2>
              <div className="sheet-command-box">
                <code className="sheet-command-code">{upgradeCommand}</code>
                <button
                  type="button"
                  className="sheet-copy-btn"
                  onClick={handleCopyCommand}
                  aria-label="复制升级命令"
                >
                  {copied ? (
                    <>
                      <Check size={12} strokeWidth={2} />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy size={12} strokeWidth={1.75} />
                      复制
                    </>
                  )}
                </button>
              </div>
            </div>

            <div className="sheet-section">
              <h2 className="sheet-section-title">近期升级记录</h2>
              {loadingJobs && jobs.length === 0 ? (
                <div className="sheet-empty-note">正在读取升级记录…</div>
              ) : jobs.length === 0 ? (
                <div className="sheet-empty-note">暂无升级执行记录。</div>
              ) : (
                <div className="sheet-jobs-list">
                  {jobs.map((job) => (
                    <div key={job.id} className="sheet-job-row">
                      <div className="sheet-job-info">
                        <span className="sheet-job-versions tabular-nums">
                          {job.from_version} → {job.to_version} · {job.mode}
                        </span>
                        <span className="sheet-job-time tabular-nums">
                          {formatDateTime(job.started_at)}
                          {job.error_message ? ` · ${job.error_message}` : ''}
                        </span>
                      </div>
                      <span
                        className={`sheet-job-status${getJobStatusTone(job.status)}`}
                      >
                        {JOB_STATUS_LABELS[job.status] ?? job.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="sheet-rollback-box">
              <strong>回滚保护机制</strong>：所有数据库迁移遵循 Expand-and-Contract
              原则。如新进程在 30 秒内未通过 <code>/healthz</code> 探活，更新器将自动恢复上一版本二进制并保留逻辑快照。
            </div>
          </div>

          <div className="sheet-footer">
            <button
              type="button"
              className="sheet-btn-secondary"
              onClick={handleRecheck}
              disabled={checking}
            >
              <RefreshCw size={14} strokeWidth={1.75} />
              {checking ? '检查中…' : '重新检查'}
            </button>
            <Dialog.Close className="sheet-btn-secondary">知道了</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
