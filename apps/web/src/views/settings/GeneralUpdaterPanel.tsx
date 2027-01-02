import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Box,
  Check,
  Copy,
  Download,
  Radio,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import type { UpdateCheckResponse, UpdatePhase } from '../../api/types';
import { copyTextToClipboard } from '../../hooks/settings/types';
import type { useSettingsBackupUpdater } from '../../hooks/useSettingsBackupUpdater';
import { ConfirmDialog } from './ConfirmDialog';
import { GeneralUpdaterAdvancedDisclosure } from './GeneralUpdaterAdvancedDisclosure';
import { formatDateTime, formatRelativeDateTime } from './settingsFormat';
import { SettingsRowIcon } from './SettingsVisualControls';
import {
  DOCKER_UPGRADE_COMMAND,
  formatVersionTag,
  localizeUpdaterMessage,
  parseReleaseNotes,
  resolveUpdateCheckStatus,
  resolveUpdateDeploymentMode,
} from './updaterHelpers';

const UPDATE_PHASE_LABELS: Record<UpdatePhase, string> = {
  idle: '空闲待命',
  checking: '检查清单中',
  downloading: '下载增量包',
  verifying: '校验签名与哈希',
  staged: '已就绪待切换',
  applying: '原子替换升级中',
  health_probing: '健康探活中',
  completed: '升级已完成',
  rolled_back: '已自动回滚',
  failed: '升级失败',
};

type BackupUpdaterState = ReturnType<typeof useSettingsBackupUpdater>;

export interface GeneralUpdaterPanelProps {
  isAdmin: boolean;
  ops: BackupUpdaterState;
  updateCheck?: UpdateCheckResponse | null;
  currentVersion?: string;
}

export function GeneralUpdaterPanel({
  isAdmin,
  ops,
  updateCheck,
  currentVersion,
}: GeneralUpdaterPanelProps) {
  const [dockerCmdCopied, setDockerCmdCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const checkStatus = resolveUpdateCheckStatus(updateCheck);
  const deploymentMode = resolveUpdateDeploymentMode(updateCheck);
  const latestVersion = updateCheck?.latest_version?.trim() || null;
  const parsedNotes =
    checkStatus === 'available'
      ? parseReleaseNotes(updateCheck?.notes_md)
      : null;
  const checkedAtText = updateCheck?.checked_at
    ? formatRelativeDateTime(updateCheck.checked_at)
    : null;
  const publishedAtText = updateCheck?.published_at
    ? formatRelativeDateTime(updateCheck.published_at)
    : null;
  const diagnosticReason = localizeUpdaterMessage(updateCheck?.message);

  const activeProgress =
    ops.progress && ops.progress.phase !== 'idle' ? ops.progress : null;

  const handleCopyDockerCommand = async () => {
    const ok = await copyTextToClipboard(DOCKER_UPGRADE_COMMAND);
    if (!ok) return;
    setDockerCmdCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setDockerCmdCopied(false);
      copyTimerRef.current = null;
    }, 1800);
  };

  const renderStatusHeadline = () => {
    if (checkStatus === 'available' && latestVersion) {
      return `发现新版本 ${formatVersionTag(latestVersion)}`;
    }
    if (checkStatus === 'up_to_date') return '当前已是最新版本';
    if (checkStatus === 'unconfigured') return '未配置更新源';
    if (checkStatus === 'check_failed') return '检查更新失败';
    return '软件更新';
  };

  const renderStatusSubline = () => {
    if (checkStatus === 'available') {
      const parts: string[] = [];
      if (publishedAtText) parts.push(`发布于 ${publishedAtText}`);
      if (checkedAtText) parts.push(`检查于 ${checkedAtText}`);
      return parts.length > 0
        ? parts.join(' · ')
        : '已验证签名发布包，可直接升级。';
    }
    if (checkStatus === 'up_to_date') {
      const ver = formatVersionTag(
        updateCheck?.current_version ?? currentVersion,
      );
      return checkedAtText
        ? `当前版本 ${ver} · 上次检查：${checkedAtText}`
        : `当前版本 ${ver} 已核验为最新。`;
    }
    if (checkStatus === 'unconfigured') {
      return (
        diagnosticReason ??
        '尚未配置更新清单地址，可在上方「高级选项」中填写发布清单 URL。'
      );
    }
    if (checkStatus === 'check_failed') {
      const reason =
        diagnosticReason ?? '无法连接到更新源，请检查网络或清单配置后重试。';
      return checkedAtText ? `${reason} · ${checkedAtText}` : reason;
    }
    return '点击页面右上角「检查更新」获取最新版本状态。';
  };

  return (
    <>
      <div className="settings-sub-header">
        <h3 className="settings-section-title">增量更新与验签</h3>
        <button
          type="button"
          className="settings-action-btn"
          disabled={ops.progressLoading}
          onClick={() => void ops.loadUpdaterSnapshot()}
        >
          <RefreshCw size={13} strokeWidth={1.75} />
          {ops.progressLoading ? '刷新进度中…' : '刷新更新进度'}
        </button>
      </div>

      {ops.feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {ops.feedback.message}
        </div>
      ) : null}
      {ops.feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {ops.feedback.message}
        </div>
      ) : null}

      <div className="settings-card" data-settings-anchor="general-updater">
        {/* Default minimal & one-click status section */}
        <div className="settings-row-stack">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                {checkStatus === 'check_failed' ? (
                  <AlertCircle size={15} strokeWidth={1.75} />
                ) : deploymentMode === 'docker' ? (
                  <Box size={15} strokeWidth={1.75} />
                ) : checkStatus === 'available' ? (
                  <Download size={15} strokeWidth={1.75} />
                ) : (
                  <ShieldCheck size={15} strokeWidth={1.75} />
                )}
              </SettingsRowIcon>
              <div className="settings-row-info">
                <div className="settings-badges">
                  <span className="settings-row-title">
                    {renderStatusHeadline()}
                  </span>
                  {checkStatus === 'up_to_date' ? (
                    <span className="settings-pill is-ok">已是最新</span>
                  ) : null}
                  {checkStatus === 'available' && latestVersion ? (
                    <span className="settings-pill is-ok tabular-nums">
                      可升级
                    </span>
                  ) : null}
                  {checkStatus === 'unconfigured' ? (
                    <span className="settings-pill">未配置更新源</span>
                  ) : null}
                  {checkStatus === 'check_failed' ? (
                    <span className="settings-pill is-danger">检查失败</span>
                  ) : null}
                  {ops.applyResult ? (
                    <span
                      className={`settings-pill${
                        ops.applyResult.outcome.rollback_performed
                          ? ' is-danger'
                          : ' is-ok'
                      }`}
                    >
                      {ops.applyResult.outcome.rollback_performed
                        ? '已触发回滚'
                        : `已应用 ${formatVersionTag(ops.applyResult.outcome.target_version)}`}
                    </span>
                  ) : null}
                </div>
                <span
                  className="settings-row-sub tabular-nums"
                  title={
                    updateCheck?.published_at
                      ? `发布时间：${formatDateTime(updateCheck.published_at)}`
                      : updateCheck?.checked_at
                        ? `检查时间：${formatDateTime(updateCheck.checked_at)}`
                        : undefined
                  }
                >
                  {renderStatusSubline()}
                </span>
              </div>
            </div>

            {checkStatus === 'available' &&
            latestVersion &&
            deploymentMode === 'binary' &&
            isAdmin ? (
              <button
                type="button"
                className="settings-action-btn is-primary"
                disabled={ops.applyBusy}
                onClick={() => ops.requestOneClickUpgrade(latestVersion)}
              >
                <Download size={13} strokeWidth={1.75} />
                {ops.applyBusy
                  ? '升级执行中…'
                  : `一键升级至 ${formatVersionTag(latestVersion)}`}
              </button>
            ) : null}
          </div>

          {parsedNotes ? (
            <div className="settings-updater-notes">
              <span className="settings-updater-notes-label">更新说明</span>
              {parsedNotes.kind === 'bullets' ? (
                <ul className="settings-updater-notes-list">
                  {parsedNotes.items.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p className="settings-updater-notes-text">
                  {parsedNotes.text}
                </p>
              )}
            </div>
          ) : null}

          {deploymentMode === 'docker' ? (
            <div
              className="settings-updater-docker"
              data-updater-mode="docker"
            >
              <span className="settings-row-sub">
                当前运行在 Docker 容器模式，请在宿主机执行以下命令更新镜像：
              </span>
              <div className="settings-command-box">
                <code className="settings-command-code selectable">
                  {DOCKER_UPGRADE_COMMAND}
                </code>
                <button
                  type="button"
                  className="settings-action-btn"
                  onClick={() => void handleCopyDockerCommand()}
                  aria-label={
                    dockerCmdCopied
                      ? '已复制 Docker 更新命令'
                      : '复制 Docker 更新命令'
                  }
                >
                  {dockerCmdCopied ? (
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
          ) : null}

          {/* Progress bar shown ONLY when active or completed/failed/rolled_back */}
          {activeProgress ? (
            <div className="settings-updater-progress">
              <div className="settings-row-top">
                <div className="settings-badges">
                  <span
                    className={`settings-pill${
                      activeProgress.phase === 'completed'
                        ? ' is-ok'
                        : activeProgress.phase === 'failed' ||
                            activeProgress.phase === 'rolled_back'
                          ? ' is-danger'
                          : ' is-warn'
                    }`}
                  >
                    {UPDATE_PHASE_LABELS[activeProgress.phase] ??
                      activeProgress.phase}
                  </span>
                  {activeProgress.target_version ? (
                    <span className="settings-mono-badge tabular-nums">
                      → {formatVersionTag(activeProgress.target_version)}
                    </span>
                  ) : null}
                  <span className="settings-row-sub tabular-nums">
                    更新于 {formatRelativeDateTime(activeProgress.updated_at)}
                  </span>
                </div>
                <span className="settings-mono-badge tabular-nums">
                  {activeProgress.progress_percent}%
                </span>
              </div>
              <div
                className="settings-progress-track"
                role="progressbar"
                aria-valuenow={activeProgress.progress_percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="增量更新进度"
              >
                <div
                  className="settings-progress-fill"
                  style={{
                    width: `${Math.min(100, Math.max(0, activeProgress.progress_percent))}%`,
                  }}
                />
              </div>
            </div>
          ) : null}

          <p className="settings-updater-automation-hint">
            <Radio
              size={12}
              strokeWidth={1.75}
              className="settings-updater-automation-icon"
              aria-hidden="true"
            />
            <span>
              运维自动化：可在工作流中订阅{' '}
              <code className="settings-updater-event-code">updater.available</code>
              {' / '}
              <code className="settings-updater-event-code">updater.completed</code>
              {' / '}
              <code className="settings-updater-event-code">updater.rolled_back</code>{' '}
              实现通知与审批自动化。
            </span>
          </p>
        </div>

        <GeneralUpdaterAdvancedDisclosure isAdmin={isAdmin} ops={ops} />
      </div>

      {/* Confirm Apply Update Dialog */}
      <ConfirmDialog
        open={ops.confirmApplyOpen}
        title="确认执行安全增量升级"
        description={`即将把当前实例升级至 ${formatVersionTag(ops.applyForm.targetVersion)}。升级前将自动备份旧二进制并在探活失败时执行自动回滚，是否继续？`}
        confirmLabel="确认升级"
        busy={ops.applyBusy}
        onConfirm={() => void ops.handleConfirmApplyUpdate()}
        onOpenChange={ops.setConfirmApplyOpen}
      />
    </>
  );
}
