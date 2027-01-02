import type {
  UpdateCheckResponse,
  UpdatePhase,
  UpdateProgressSnapshot,
  UpdaterLifecycleEvent,
  UpdaterLifecycleEventType,
} from '../api/types';
import type { BackupUpdaterFeedback } from '../hooks/settings/backupUpdaterTypes';
import { formatVersionTag } from '../views/settings/updaterHelpers';

export type UpdaterNoticeTone = 'info' | 'success' | 'warning' | 'danger';

export interface UpdaterLiveNotice {
  id: number;
  eventType: UpdaterLifecycleEventType;
  tone: UpdaterNoticeTone;
  title: string;
  detail?: string;
  receivedAt: string;
  event: UpdaterLifecycleEvent;
}

type UpdaterEventListener = (event: UpdaterLifecycleEvent) => void;

const listeners = new Set<UpdaterEventListener>();

/**
 * Lightweight in-process bus forwarding SSE `updater.*` events from
 * `useAppSystemEvents` to mounted Settings hooks (`useSettingsBackupUpdater`,
 * `useSettingsGeneral`) without coupling them to global store mocks.
 */
export function emitUpdaterLifecycleEvent(event: UpdaterLifecycleEvent): void {
  for (const listener of listeners) {
    listener(event);
  }
}

export function subscribeUpdaterLifecycleEvents(
  listener: UpdaterEventListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function formatDurationShort(durationMs: number | null | undefined): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(1)} 秒`;
}

export function formatUpdaterLifecycleNotice(
  event: UpdaterLifecycleEvent,
  id: number,
  receivedAt: string = new Date().toISOString(),
): UpdaterLiveNotice {
  switch (event.type) {
    case 'updater.available': {
      const latest = formatVersionTag(event.latest_version);
      const summary = event.notes_summary?.trim();
      return {
        id,
        eventType: event.type,
        tone: 'info',
        title: `发现新版本 ${latest}`,
        detail: summary || `当前 ${formatVersionTag(event.current_version)} 可升级至 ${latest}`,
        receivedAt,
        event,
      };
    }
    case 'updater.downloading': {
      const target = formatVersionTag(event.target_version);
      return {
        id,
        eventType: event.type,
        tone: 'info',
        title: `正在下载更新包 ${target}`,
        detail: '后台正在拉取签名发布制品，完成后自动校验完整性。',
        receivedAt,
        event,
      };
    }
    case 'updater.verified': {
      const target = formatVersionTag(event.target_version);
      return {
        id,
        eventType: event.type,
        tone: 'info',
        title: `更新包 ${target} 验签通过`,
        detail: 'SHA-256 与 Ed25519 签名校验均已通过。',
        receivedAt,
        event,
      };
    }
    case 'updater.completed': {
      const from = formatVersionTag(event.from_version);
      const to = formatVersionTag(event.to_version);
      const dur = formatDurationShort(event.duration_ms);
      return {
        id,
        eventType: event.type,
        tone: 'success',
        title: `系统升级已完成（${to}）`,
        detail: dur
          ? `已从 ${from} 平滑升级至 ${to}，耗时 ${dur}，健康探活已通过。`
          : `已从 ${from} 平滑升级至 ${to}，健康探活已通过。`,
        receivedAt,
        event,
      };
    }
    case 'updater.rolled_back': {
      // Server emits `from_version` = failed candidate, `to_version` = restored active version.
      const failedCandidate = formatVersionTag(event.from_version);
      const restoredActive = formatVersionTag(event.to_version);
      const reason = event.reason?.trim();
      return {
        id,
        eventType: event.type,
        tone: 'warning',
        title: `升级失败已自动回滚至 ${restoredActive}`,
        detail: reason
          ? `升级至 ${failedCandidate} 异常（${reason}），已恢复至 ${restoredActive}。`
          : `升级至 ${failedCandidate} 异常，已自动回滚至 ${restoredActive}。`,
        receivedAt,
        event,
      };
    }
    case 'updater.failed': {
      const msg = event.sanitized_message?.trim() || '请前往设置查看诊断详情。';
      return {
        id,
        eventType: event.type,
        tone: 'danger',
        title:
          event.phase === 'checking'
            ? '检查更新失败'
            : '更新执行异常',
        detail: msg,
        receivedAt,
        event,
      };
    }
  }
}

export function applyUpdaterEventToCheck(
  prev: UpdateCheckResponse | null,
  event: UpdaterLifecycleEvent,
  fallbackCurrentVersion?: string,
  nowIso: string = new Date().toISOString(),
): UpdateCheckResponse | null {
  switch (event.type) {
    case 'updater.available':
      return {
        current_version:
          event.current_version ||
          prev?.current_version ||
          fallbackCurrentVersion ||
          '1.0.0',
        latest_version: event.latest_version,
        update_available: true,
        status: 'available',
        notes_md: prev?.notes_md || event.notes_summary || '',
        channel: event.channel || prev?.channel || 'stable',
        published_at: event.published_at ?? prev?.published_at ?? null,
        checked_at: nowIso,
        source_url: prev?.source_url ?? null,
        message: null,
        deployment_mode: prev?.deployment_mode,
      };
    case 'updater.completed':
      return {
        current_version: event.to_version,
        latest_version: event.to_version,
        update_available: false,
        status: 'up_to_date',
        notes_md: '',
        channel: prev?.channel ?? 'stable',
        published_at: prev?.published_at ?? null,
        checked_at: nowIso,
        source_url: prev?.source_url ?? null,
        message: null,
        deployment_mode: prev?.deployment_mode,
      };
    case 'updater.failed':
      if (event.phase !== 'checking') {
        return prev;
      }
      return {
        current_version:
          prev?.current_version ?? fallbackCurrentVersion ?? '1.0.0',
        latest_version: null,
        update_available: false,
        status: 'check_failed',
        notes_md: '',
        channel: prev?.channel ?? 'stable',
        published_at: null,
        checked_at: nowIso,
        source_url: prev?.source_url ?? null,
        message: event.sanitized_message,
        deployment_mode: prev?.deployment_mode,
      };
    case 'updater.downloading':
    case 'updater.verified':
    case 'updater.rolled_back':
      return prev;
  }
}

function mapFailedPhase(phase: string): UpdatePhase {
  if (phase === 'rolled_back') return 'rolled_back';
  return 'failed';
}

export function applyUpdaterEventToProgress(
  prev: UpdateProgressSnapshot | null,
  event: UpdaterLifecycleEvent,
  fallbackCurrentVersion?: string,
  nowIso: string = new Date().toISOString(),
): UpdateProgressSnapshot | null {
  const currentVersion =
    prev?.current_version ?? fallbackCurrentVersion ?? '0.1.0';

  switch (event.type) {
    case 'updater.available':
      return prev;
    case 'updater.downloading':
      return {
        phase: 'downloading',
        current_version: currentVersion,
        target_version: event.target_version,
        downloaded_bytes: prev?.phase === 'downloading' ? prev.downloaded_bytes : 0,
        total_bytes: event.size_bytes ?? prev?.total_bytes ?? null,
        progress_percent:
          prev?.phase === 'downloading' ? Math.max(prev.progress_percent, 15) : 15,
        rollback_performed: false,
        updated_at: nowIso,
      };
    case 'updater.verified':
      return {
        phase: 'verifying',
        current_version: currentVersion,
        target_version: event.target_version,
        downloaded_bytes: prev?.downloaded_bytes ?? 0,
        total_bytes: prev?.total_bytes ?? null,
        progress_percent: Math.max(prev?.progress_percent ?? 0, 75),
        rollback_performed: false,
        updated_at: nowIso,
      };
    case 'updater.completed':
      return {
        phase: 'completed',
        current_version: event.to_version,
        target_version: event.to_version,
        downloaded_bytes: prev?.downloaded_bytes ?? 0,
        total_bytes: prev?.total_bytes ?? null,
        progress_percent: 100,
        rollback_performed: false,
        updated_at: nowIso,
      };
    case 'updater.rolled_back':
      return {
        phase: 'rolled_back',
        current_version: event.to_version,
        target_version: event.from_version,
        downloaded_bytes: prev?.downloaded_bytes ?? 0,
        total_bytes: prev?.total_bytes ?? null,
        progress_percent: 100,
        rollback_performed: true,
        updated_at: nowIso,
      };
    case 'updater.failed':
      if (event.phase === 'checking') {
        return prev;
      }
      return {
        phase: mapFailedPhase(event.phase),
        current_version: currentVersion,
        target_version: prev?.target_version ?? null,
        downloaded_bytes: prev?.downloaded_bytes ?? 0,
        total_bytes: prev?.total_bytes ?? null,
        progress_percent: prev?.progress_percent ?? 0,
        rollback_performed: false,
        updated_at: nowIso,
      };
  }
}

export function formatUpdaterFeedbackFromEvent(
  event: UpdaterLifecycleEvent,
): BackupUpdaterFeedback | null {
  switch (event.type) {
    case 'updater.available':
      return {
        kind: 'notice',
        message: `检测到新版本 ${formatVersionTag(event.latest_version)} 可用。`,
      };
    case 'updater.downloading':
      return {
        kind: 'notice',
        message: `正在后台下载 ${formatVersionTag(event.target_version)} 更新包…`,
      };
    case 'updater.verified':
      return {
        kind: 'notice',
        message: `更新包 ${formatVersionTag(event.target_version)} 签名与 SHA-256 校验通过。`,
      };
    case 'updater.completed':
      return {
        kind: 'notice',
        message: `系统已升级至 ${formatVersionTag(event.to_version)} 并通过健康探活。`,
      };
    case 'updater.rolled_back':
      return {
        kind: 'error',
        message: event.reason?.trim()
          ? `升级至 ${formatVersionTag(event.from_version)} 失败并已自动回滚至 ${formatVersionTag(event.to_version)}：${event.reason.trim()}`
          : `升级至 ${formatVersionTag(event.from_version)} 失败，已自动回滚至 ${formatVersionTag(event.to_version)}。`,
      };
    case 'updater.failed':
      return {
        kind: 'error',
        message: event.sanitized_message?.trim()
          ? `更新异常（${event.error_code}）：${event.sanitized_message.trim()}`
          : `更新异常（${event.error_code}）。`,
      };
  }
}
