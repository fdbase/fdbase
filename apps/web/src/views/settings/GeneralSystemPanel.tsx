import type { UpdateJobStatus } from '../../api/types';
import type { useSettingsGeneral } from '../../hooks/useSettings';
import { guardFormImeEnter } from '../../lib/ime';
import { Select } from '../../primitives';
import type { ThemePreference } from '../../state/app-store';
import { formatDateTime } from './settingsFormat';

const UPDATE_JOB_LABELS: Record<UpdateJobStatus, string> = {
  pending: '等待中',
  backing_up: '备份中',
  applying: '升级中',
  verifying: '探活中',
  succeeded: '已成功',
  rolled_back: '已回滚',
  failed: '失败',
};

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
    theme,
    setTheme,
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

  return (
    <>
      {/* Local Theme Preference */}
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">当前设备主题</span>
          </div>
          <div
            className="settings-segmented"
            role="group"
            aria-label="当前设备主题"
          >
            {(['system', 'light', 'dark'] as ThemePreference[]).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`settings-seg-btn${theme === mode ? ' is-active' : ''}`}
                onClick={() => setTheme(mode)}
              >
                {mode === 'system' ? '系统' : mode === 'light' ? '浅色' : '深色'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* System Settings Form */}
      <h3 className="settings-section-title">站点与更新通道配置</h3>
      <form
        className="settings-card"
        onSubmit={(e) => void handleSaveSettings(e)}
        onKeyDown={guardFormImeEnter}
      >
        <div className="settings-row-stack">
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="settings-site-name">
                站点名称
              </label>
              <input
                id="settings-site-name"
                className="settings-input"
                value={form.siteName}
                onChange={(e) => updateFormField('siteName', e.target.value)}
                disabled={!isAdmin || isLoading}
                placeholder="FDBase"
              />
            </div>
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-default-theme"
              >
                组织默认主题
              </label>
              <Select
                id="settings-default-theme"
                ariaLabel="组织默认主题"
                value={form.defaultTheme}
                onChange={(val) => updateFormField('defaultTheme', val)}
                disabled={!isAdmin || isLoading}
                options={[
                  { value: 'system', label: '跟随系统' },
                  { value: 'light', label: '浅色' },
                  { value: 'dark', label: '深色' },
                ]}
              />
            </div>
            <div className="settings-field">
              <label
                className="settings-label"
                htmlFor="settings-update-channel"
              >
                更新通道
              </label>
              <Select
                id="settings-update-channel"
                ariaLabel="更新通道"
                value={form.updateChannel}
                onChange={(val) => updateFormField('updateChannel', val)}
                disabled={!isAdmin || isLoading}
                options={[
                  { value: 'stable', label: 'stable（稳定版）' },
                  { value: 'beta', label: 'beta（预览版）' },
                  { value: 'nightly', label: 'nightly（每日构建）' },
                ]}
              />
            </div>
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
                placeholder="留空使用默认发布清单地址（release.json）"
              />
            </div>
          </div>

          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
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
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">当前运行版本</span>
            <span className="settings-row-sub">
              {effectiveCheck?.update_available && effectiveCheck.latest_version
                ? `检测到新版本 ${effectiveCheck.latest_version}（通道：${effectiveCheck.channel}）`
                : `通道：${effectiveCheck?.channel ?? form.updateChannel} · 已是最新`}
            </span>
          </div>
          <div className="settings-badges">
            <span className="settings-mono-badge tabular-nums">
              {currentVersion}
            </span>
            {effectiveCheck?.update_available &&
            effectiveCheck.latest_version ? (
              <span className="settings-pill is-ok tabular-nums">
                可升至 {effectiveCheck.latest_version}
              </span>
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
