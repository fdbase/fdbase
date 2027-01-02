import {
  FlaskConical,
  Globe,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type { UpdateJobStatus } from '../../api/types';
import type { useSettingsGeneral } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { formatDateTime, formatRelativeDateTime } from './settingsFormat';
import {
  SettingsAdvancedDetails,
  SettingsOptionCards,
  SettingsRowIcon,
  type SettingsOptionCardItem,
} from './SettingsVisualControls';
import {
  formatChannelLabel,
  formatVersionTag,
  localizeUpdaterMessage,
  normalizeUpdateChannel,
  resolveUpdateCheckStatus,
} from './updaterHelpers';

const UPDATE_JOB_LABELS: Record<UpdateJobStatus, string> = {
  pending: '等待中',
  backing_up: '备份中',
  applying: '升级中',
  verifying: '探活中',
  succeeded: '已成功',
  rolled_back: '已回滚',
  failed: '失败',
};

const UPDATE_CHANNEL_OPTIONS: ReadonlyArray<SettingsOptionCardItem<string>> = [
  {
    value: 'stable',
    title: '稳定版',
    icon: <ShieldCheck size={15} strokeWidth={1.75} />,
  },
  {
    value: 'beta',
    title: '预览版',
    icon: <FlaskConical size={15} strokeWidth={1.75} />,
  },
];

type GeneralSettingsState = ReturnType<typeof useSettingsGeneral>;

export interface GeneralSystemPanelProps {
  isAdmin: boolean;
  general: GeneralSettingsState;
}

export function GeneralSystemPanel({
  isAdmin,
  general,
}: GeneralSystemPanelProps) {
  const {
    settings,
    form,
    jobs,
    phase,
    effectiveCheck,
    currentVersion,
    updateFormField,
    handleSaveSettings,
  } = general;

  const isLoading = phase === 'loading';
  const isSaving = phase === 'saving';
  const checkStatus = resolveUpdateCheckStatus(effectiveCheck);
  const channelLabel = formatChannelLabel(
    effectiveCheck?.channel ?? form.updateChannel,
  );
  const checkedAtRelative = effectiveCheck?.checked_at
    ? formatRelativeDateTime(effectiveCheck.checked_at)
    : null;
  const publishedAtRelative = effectiveCheck?.published_at
    ? formatRelativeDateTime(effectiveCheck.published_at)
    : null;
  const diagnosticReason = localizeUpdaterMessage(effectiveCheck?.message);

  const versionSubtext = (() => {
    const parts: string[] = [`通道：${channelLabel}`];
    if (checkStatus === 'available' && effectiveCheck?.latest_version) {
      parts.push(`发现新版本 ${formatVersionTag(effectiveCheck.latest_version)}`);
      if (publishedAtRelative) parts.push(`发布于 ${publishedAtRelative}`);
    } else if (checkStatus === 'up_to_date') {
      parts.push('已是最新');
    } else if (checkStatus === 'unconfigured') {
      parts.push(diagnosticReason ? `未配置更新源（${diagnosticReason}）` : '未配置更新源');
    } else if (checkStatus === 'check_failed') {
      parts.push(diagnosticReason ? `检查失败：${diagnosticReason}` : '检查失败');
    } else {
      parts.push('尚未检查更新');
    }
    if (checkedAtRelative) {
      parts.push(`检查于 ${checkedAtRelative}`);
    }
    return parts.join(' · ');
  })();

  return (
    <>
      {/* System Settings Form */}
      <h3 className="settings-section-title">站点与更新通道配置</h3>
      <form
        className="settings-card"
        data-settings-anchor="general-site"
        onSubmit={(e) => void handleSaveSettings(e)}
        onKeyDown={guardFormImeEnter}
      >
        <div className="settings-row">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Globe size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <label className="settings-row-title" htmlFor="settings-site-name">
              站点名称
            </label>
          </div>
          <div className="settings-control-col">
            <input
              id="settings-site-name"
              className="settings-input"
              value={form.siteName}
              onChange={(e) => updateFormField('siteName', e.target.value)}
              disabled={!isAdmin || isLoading}
              placeholder="FDBase"
            />
          </div>
        </div>

        <div className="settings-row-stack">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Sparkles size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">更新通道</span>
          </div>
          <SettingsOptionCards
            id="settings-update-channel"
            ariaLabel="更新通道"
            value={normalizeUpdateChannel(form.updateChannel)}
            options={UPDATE_CHANNEL_OPTIONS}
            onChange={(val) => updateFormField('updateChannel', val)}
            disabled={!isAdmin || isLoading}
            columns={2}
          />
        </div>

        <div className="settings-row-stack">
          <SettingsAdvancedDetails summary="高级选项">
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-manifest-url"
              >
                更新清单 URL（可选）
              </label>
              <input
                id="settings-manifest-url"
                className="settings-input"
                value={form.manifestUrl}
                onChange={(e) => updateFormField('manifestUrl', e.target.value)}
                disabled={!isAdmin || isLoading}
                placeholder="留空使用默认发布清单地址"
              />
            </div>
          </SettingsAdvancedDetails>

          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={isSaving || isLoading || !settings}
              >
                {isSaving ? '保存中…' : '保存系统配置'}
              </button>
            </div>
          ) : null}
        </div>
      </form>

      {/* Version Status */}
      <h3 className="settings-section-title">运行版本与升级历史</h3>
      <div className="settings-card" data-settings-anchor="general-version">
        <div className="settings-row">
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <RefreshCw size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <div className="settings-row-info">
              <span className="settings-row-title">当前运行版本</span>
              <span
                className="settings-row-sub tabular-nums"
                title={
                  effectiveCheck?.checked_at
                    ? `上次检查时间：${formatDateTime(effectiveCheck.checked_at)}`
                    : undefined
                }
              >
                {versionSubtext}
              </span>
            </div>
          </div>
          <div className="settings-badges">
            <span className="settings-mono-badge tabular-nums">
              {formatVersionTag(currentVersion)}
            </span>
            {effectiveCheck?.deployment_mode ? (
              <span className="settings-pill">
                {effectiveCheck.deployment_mode === 'docker'
                  ? '容器部署'
                  : '二进制部署'}
              </span>
            ) : null}
            {checkStatus === 'available' && effectiveCheck?.latest_version ? (
              <span className="settings-pill is-ok tabular-nums">
                发现新版本 {formatVersionTag(effectiveCheck.latest_version)}
              </span>
            ) : null}
            {checkStatus === 'up_to_date' ? (
              <span className="settings-pill is-ok">已是最新</span>
            ) : null}
            {checkStatus === 'unconfigured' ? (
              <span className="settings-pill">未配置更新源</span>
            ) : null}
            {checkStatus === 'check_failed' ? (
              <span className="settings-pill is-danger">检查失败</span>
            ) : null}
          </div>
        </div>

        {jobs.length === 0 ? (
          <div className="settings-row">
            <span className="settings-row-sub">暂无升级任务记录。</span>
          </div>
        ) : (
          <div className="settings-table-wrap">
            <table className="settings-table">
              <thead>
                <tr>
                  <th>版本变更</th>
                  <th>通道模式</th>
                  <th>状态</th>
                  <th>开始时间</th>
                  <th>结束时间</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td className="tabular-nums">
                      <span className="settings-mono-badge">
                        {job.from_version} → {job.to_version}
                      </span>
                    </td>
                    <td>{job.mode}</td>
                    <td>
                      <span
                        className={`settings-pill${
                          job.status === 'succeeded'
                            ? ' is-ok'
                            : job.status === 'failed' ||
                                job.status === 'rolled_back'
                              ? ' is-danger'
                              : ' is-warn'
                        }`}
                      >
                        {UPDATE_JOB_LABELS[job.status] ?? job.status}
                      </span>
                    </td>
                    <td className="tabular-nums">
                      {formatDateTime(job.started_at)}
                    </td>
                    <td className="tabular-nums">
                      {formatDateTime(job.finished_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
