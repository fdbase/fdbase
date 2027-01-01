import { Box, Cpu, Download, RefreshCw, ShieldCheck } from 'lucide-react';
import type { UpdateMode, UpdatePhase } from '../../api/types';
import type { useSettingsBackupUpdater } from '../../hooks/useSettingsBackupUpdater';
import { guardFormImeEnter } from '../../lib/ime';
import { ConfirmDialog } from './ConfirmDialog';
import { formatDateTime } from './settingsFormat';
import {
  SettingsAdvancedDetails,
  SettingsOptionCards,
  SettingsRowIcon,
  type SettingsOptionCardItem,
} from './SettingsVisualControls';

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

const UPDATE_MODE_OPTIONS: ReadonlyArray<SettingsOptionCardItem<UpdateMode>> = [
  {
    value: 'binary',
    title: '原生二进制',
    icon: <Cpu size={15} strokeWidth={1.75} />,
  },
  {
    value: 'docker',
    title: '容器镜像',
    icon: <Box size={15} strokeWidth={1.75} />,
  },
];

type BackupUpdaterState = ReturnType<typeof useSettingsBackupUpdater>;

export interface GeneralUpdaterPanelProps {
  isAdmin: boolean;
  ops: BackupUpdaterState;
}

export function GeneralUpdaterPanel({ isAdmin, ops }: GeneralUpdaterPanelProps) {
  const patchVerify = (patch: Partial<typeof ops.verifyForm>) =>
    ops.setVerifyForm((prev) => ({ ...prev, ...patch }));
  const patchApply = (patch: Partial<typeof ops.applyForm>) =>
    ops.setApplyForm((prev) => ({ ...prev, ...patch }));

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
        <div className="settings-row-stack">
          <div className="settings-row-top">
            <div className="settings-row-title-wrap">
              <SettingsRowIcon>
                <RefreshCw size={15} strokeWidth={1.75} />
              </SettingsRowIcon>
              <div className="settings-row-info">
                <div className="settings-badges">
                  <span className="settings-row-title">更新状态机实时进度</span>
                  <span
                    className={`settings-pill${
                      ops.progress?.phase === 'completed'
                        ? ' is-ok'
                        : ops.progress?.phase === 'failed' ||
                            ops.progress?.phase === 'rolled_back'
                          ? ' is-danger'
                          : ops.progress && ops.progress.phase !== 'idle'
                            ? ' is-warn'
                            : ''
                    }`}
                  >
                    {ops.progress
                      ? (UPDATE_PHASE_LABELS[ops.progress.phase] ??
                        ops.progress.phase)
                      : '空闲待命'}
                  </span>
                  {ops.progress?.target_version ? (
                    <span className="settings-mono-badge tabular-nums">
                      → v{ops.progress.target_version}
                    </span>
                  ) : null}
                </div>
                {ops.progress ? (
                  <span className="settings-row-sub tabular-nums">
                    进度 {ops.progress.progress_percent}% · 更新于{' '}
                    {formatDateTime(ops.progress.updated_at)}
                  </span>
                ) : null}
              </div>
            </div>
            <span className="settings-mono-badge tabular-nums">
              {ops.progress?.progress_percent ?? 0}%
            </span>
          </div>
          <div
            className="settings-progress-track"
            role="progressbar"
            aria-valuenow={ops.progress?.progress_percent ?? 0}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="增量更新进度"
          >
            <div
              className="settings-progress-fill"
              style={{
                width: `${Math.min(100, Math.max(0, ops.progress?.progress_percent ?? 0))}%`,
              }}
            />
          </div>
          {ops.releases.length > 0 ? (
            <div className="settings-badges">
              <span className="settings-row-sub">已发现签名版本：</span>
              {ops.releases.slice(0, 4).map((rel) => (
                <button
                  key={`${rel.version}-${rel.channel}`}
                  type="button"
                  className="settings-action-btn"
                  disabled={!isAdmin}
                  onClick={() => ops.selectReleaseForApply(rel)}
                >
                  <Download size={12} strokeWidth={1.75} />
                  v{rel.version} ({rel.channel})
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Collapsible Ed25519 Manifest Signature Verification */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleVerifyManifest(e)}
          onKeyDown={guardFormImeEnter}
        >
          <SettingsAdvancedDetails
            summary="高级选项"
            badge={
              <>
                <span className="settings-pill">Ed25519 发布清单验签</span>
                {ops.verifyResult ? (
                  <span
                    className={`settings-pill${
                      ops.verifyResult.verified ? ' is-ok' : ' is-danger'
                    }`}
                  >
                    {ops.verifyResult.verified
                      ? `验签通过 · v${ops.verifyResult.manifest.version}`
                      : '验签失败'}
                  </span>
                ) : null}
              </>
            }
          >
            <div className="settings-form-grid">
              <div className="settings-field">
                <label
                  className="settings-label"
                  htmlFor="updater-manifest-b64"
                >
                  清单原文 (Base64)
                </label>
                <input
                  id="updater-manifest-b64"
                  className="settings-input"
                  value={ops.verifyForm.manifestRawB64}
                  disabled={!isAdmin || ops.verifyBusy}
                  onChange={(e) => patchVerify({ manifestRawB64: e.target.value })}
                  placeholder="粘贴 release.json 的 Base64 编码"
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="updater-sig-b64">
                  Ed25519 分离签名 (Base64)
                </label>
                <input
                  id="updater-sig-b64"
                  className="settings-input"
                  value={ops.verifyForm.detachedSignatureB64}
                  disabled={!isAdmin || ops.verifyBusy}
                  onChange={(e) => patchVerify({ detachedSignatureB64: e.target.value })}
                  placeholder="粘贴 release.json.sig 的 Base64 签名"
                />
              </div>
            </div>
            {isAdmin ? (
              <div className="settings-row-actions">
                <button
                  type="submit"
                  className="settings-action-btn"
                  disabled={ops.verifyBusy}
                >
                  <ShieldCheck size={13} strokeWidth={1.75} />
                  {ops.verifyBusy ? '验签中…' : '校验 Ed25519 签名'}
                </button>
              </div>
            ) : null}
          </SettingsAdvancedDetails>
        </form>

        {/* One-Click Apply Update */}
        <form
          className="settings-row-stack"
          onSubmit={ops.requestApplyUpdate}
          onKeyDown={guardFormImeEnter}
        >
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <Download size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <div className="settings-badges">
              <span className="settings-row-title">一键原子升级与自动回滚</span>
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
                    : `已应用 v${ops.applyResult.outcome.target_version}`}
                </span>
              ) : null}
            </div>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-target-version">
                目标版本
              </label>
              <input
                id="apply-target-version"
                className="settings-input"
                value={ops.applyForm.targetVersion}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) => patchApply({ targetVersion: e.target.value })}
                placeholder="例如：0.9.0"
              />
            </div>
            <div className="settings-field">
              <span className="settings-label">更新模式</span>
              <SettingsOptionCards
                id="apply-mode-select"
                ariaLabel="更新模式"
                value={ops.applyForm.mode}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(val) => patchApply({ mode: val })}
                options={UPDATE_MODE_OPTIONS}
                columns={2}
              />
            </div>
          </div>
          <SettingsAdvancedDetails summary="高级选项">
            <div className="settings-form-grid">
              <div className="settings-field is-full">
                <label className="settings-label" htmlFor="apply-artifact-url">
                  增量安装包地址
                </label>
                <input
                  id="apply-artifact-url"
                  className="settings-input"
                  value={ops.applyForm.artifactUrl}
                  disabled={!isAdmin || ops.applyBusy}
                  onChange={(e) => patchApply({ artifactUrl: e.target.value })}
                  placeholder="点击上方签名版本自动填充，或手动输入安装包地址"
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="apply-sha256">
                  预期 SHA-256
                </label>
                <input
                  id="apply-sha256"
                  className="settings-input"
                  value={ops.applyForm.expectedSha256}
                  disabled={!isAdmin || ops.applyBusy}
                  onChange={(e) => patchApply({ expectedSha256: e.target.value })}
                  placeholder="64 位十六进制摘要"
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="apply-signature">
                  Ed25519 签名 (Base64)
                </label>
                <input
                  id="apply-signature"
                  className="settings-input"
                  value={ops.applyForm.signatureB64}
                  disabled={!isAdmin || ops.applyBusy}
                  onChange={(e) => patchApply({ signatureB64: e.target.value })}
                  placeholder="对应安装包的 Ed25519 签名"
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="apply-binary-path">
                  目标二进制路径
                </label>
                <input
                  id="apply-binary-path"
                  className="settings-input"
                  value={ops.applyForm.targetBinaryPath}
                  disabled={!isAdmin || ops.applyBusy}
                  onChange={(e) => patchApply({ targetBinaryPath: e.target.value })}
                  placeholder="例如：/usr/local/bin/fdbase-server"
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="apply-healthz-url">
                  探活地址（可选）
                </label>
                <input
                  id="apply-healthz-url"
                  className="settings-input"
                  value={ops.applyForm.healthzUrl}
                  disabled={!isAdmin || ops.applyBusy}
                  onChange={(e) => patchApply({ healthzUrl: e.target.value })}
                  placeholder="留空则跳过 HTTP 健康探活"
                />
              </div>
            </div>
          </SettingsAdvancedDetails>
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
                disabled={ops.applyBusy}
              >
                <Download size={13} strokeWidth={1.75} />
                {ops.applyBusy ? '升级执行中…' : '一键执行安全升级'}
              </button>
            </div>
          ) : null}
        </form>
      </div>

      {/* Confirm Apply Update Dialog */}
      <ConfirmDialog
        open={ops.confirmApplyOpen}
        title="确认执行安全增量升级"
        description={`即将把当前实例升级至 v${ops.applyForm.targetVersion}。升级前将自动备份旧二进制并在探活失败时执行自动回滚，是否继续？`}
        confirmLabel="确认升级"
        busy={ops.applyBusy}
        onConfirm={() => void ops.handleConfirmApplyUpdate()}
        onOpenChange={ops.setConfirmApplyOpen}
      />
    </>
  );
}
