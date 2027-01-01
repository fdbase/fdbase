import {
  CloudUpload,
  Cpu,
  DatabaseBackup,
  Download,
  FolderKanban,
  Puzzle,
  RefreshCw,
  ScrollText,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import type {
  ApprovalId,
  BackupRestoreMode,
  ConversationId,
  UpdateMode,
  UpdatePhase,
} from '../api/types';
import {
  useSettings,
  useSettingsGeneral,
  type LiveSettingsSection,
} from '../hooks/useSettings';
import { useSettingsBackupUpdater } from '../hooks/useSettingsBackupUpdater';
import { BaseSwitch, Select } from '../primitives';
import { WhatsNewSheet } from '../shell/WhatsNewSheet';
import { ApprovalsView } from './ApprovalsView';
import { AuditLogsSection } from './settings/AuditLogsSection';
import { ConfirmDialog } from './settings/ConfirmDialog';
import { CorePluginsSection } from './settings/CorePluginsSection';
import { GeneralSystemPanel } from './settings/GeneralSystemPanel';
import { MembersSection } from './settings/MembersSection';
import { ProvidersSection } from './settings/ProvidersSection';
import { SecurityTokensSection } from './settings/SecuritySection';
import { SpacesSection } from './settings/SpacesSection';
import { formatDateTime } from './settings/settingsFormat';
import './settings/provider-align.css';
import './settings-view.css';

/* ==========================================================================
   SettingsView — Declarative Settings Sections backed by useSettings Hooks
   ========================================================================== */

export type { LiveSettingsSection };

export interface LiveSettingsViewProps {
  section?: LiveSettingsSection;
  initialSection?: LiveSettingsSection;
  onSectionChange?: (section: LiveSettingsSection) => void;
  onOpenWhatsNew?: () => void;
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
}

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

/* ==========================================================================
   Section 5: General & Updates
   ========================================================================== */

function GeneralUpdatesSection({
  isAdmin,
  onOpenWhatsNew,
}: {
  isAdmin: boolean;
  onOpenWhatsNew: () => void;
}) {
  const general = useSettingsGeneral(isAdmin);
  const { phase, feedback, handleCheckUpdates } = general;

  const ops = useSettingsBackupUpdater(isAdmin, () => {
    void handleCheckUpdates();
  });

  const isChecking = phase === 'checking';

  return (
    <>
      <div className="live-settings-header">
        <div>
          <h2 className="settings-heading">常规与更新</h2>
        </div>
        <div className="live-settings-header-actions">
          <button
            type="button"
            className="settings-action-btn"
            onClick={() => void handleCheckUpdates()}
            disabled={isChecking}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            {isChecking ? '检查中…' : '检查更新'}
          </button>
          <button
            type="button"
            className="settings-action-btn"
            onClick={onOpenWhatsNew}
          >
            查看版本详情
          </button>
        </div>
      </div>

      {!isAdmin ? (
        <div className="settings-notice">
          当前账号仅可调整本地主题偏好；站点名称与更新源由组织管理员维护。
        </div>
      ) : null}

      {feedback.kind === 'error' ? (
        <div className="settings-notice is-error" role="alert">
          {feedback.message}
        </div>
      ) : null}

      {feedback.kind === 'notice' ? (
        <div className="settings-notice is-success" role="status">
          {feedback.message}
        </div>
      ) : null}

      <GeneralSystemPanel isAdmin={isAdmin} general={general} />

      {/* P2-2: Auto-Incremental Updater (Ed25519 Signature Verification + Live Progress + One-Click Apply) */}
      <div className="settings-sub-header">
        <h3 className="settings-section-title">
          增量更新与验签
        </h3>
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

      <div className="settings-card">
        <div className="settings-row-stack">
          <div className="settings-row-top">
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

        {/* Ed25519 Manifest Signature Verification */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleVerifyManifest(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <ShieldCheck size={14} strokeWidth={1.75} />
            <span className="settings-row-title">Ed25519 发布清单验签</span>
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
          </div>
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
                onChange={(e) =>
                  ops.setVerifyForm((prev) => ({
                    ...prev,
                    manifestRawB64: e.target.value,
                  }))
                }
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
                onChange={(e) =>
                  ops.setVerifyForm((prev) => ({
                    ...prev,
                    detachedSignatureB64: e.target.value,
                  }))
                }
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
        </form>

        {/* One-Click Apply Update */}
        <form
          className="settings-row-stack"
          onSubmit={ops.requestApplyUpdate}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <Download size={14} strokeWidth={1.75} />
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
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    targetVersion: e.target.value,
                  }))
                }
                placeholder="例如：0.9.0"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="apply-mode-select">
                更新模式
              </label>
              <Select
                id="apply-mode-select"
                ariaLabel="更新模式"
                value={ops.applyForm.mode}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(val) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    mode: val as UpdateMode,
                  }))
                }
                options={[
                  { value: 'binary', label: '原生二进制' },
                  { value: 'docker', label: '容器镜像' },
                ]}
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="apply-artifact-url">
                增量安装包地址
              </label>
              <input
                id="apply-artifact-url"
                className="settings-input"
                value={ops.applyForm.artifactUrl}
                disabled={!isAdmin || ops.applyBusy}
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    artifactUrl: e.target.value,
                  }))
                }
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
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    expectedSha256: e.target.value,
                  }))
                }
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
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    signatureB64: e.target.value,
                  }))
                }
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
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    targetBinaryPath: e.target.value,
                  }))
                }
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
                onChange={(e) =>
                  ops.setApplyForm((prev) => ({
                    ...prev,
                    healthzUrl: e.target.value,
                  }))
                }
                placeholder="留空则跳过 HTTP 健康探活"
              />
            </div>
          </div>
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

      {/* P2-2: Encrypted PG17 + Blobs Backup, Verify/Restore & Remote Sync */}
      <h3 className="settings-section-title">
        加密备份与恢复
      </h3>
      <div className="settings-card">
        {/* 1. Create Encrypted Backup */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleCreateBackup(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <DatabaseBackup size={14} strokeWidth={1.75} />
            <span className="settings-row-title">生成加密备份</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="backup-passphrase">
                加密口令（至少 12 位）
              </label>
              <input
                id="backup-passphrase"
                type="password"
                className="settings-input"
                value={ops.createForm.passphrase}
                disabled={!isAdmin || ops.backupBusy}
                onChange={(e) =>
                  ops.setCreateForm((prev) => ({
                    ...prev,
                    passphrase: e.target.value,
                  }))
                }
                placeholder="输入高强度加密口令"
                autoComplete="new-password"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="backup-instance">
                来源实例标识
              </label>
              <input
                id="backup-instance"
                className="settings-input"
                value={ops.createForm.sourceInstance}
                disabled={!isAdmin || ops.backupBusy}
                onChange={(e) =>
                  ops.setCreateForm((prev) => ({
                    ...prev,
                    sourceInstance: e.target.value,
                  }))
                }
                placeholder="例如：fdbase-local"
              />
            </div>
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含数据库快照</span>
            <BaseSwitch
              checked={ops.createForm.includePgDump}
              onCheckedChange={(checked) =>
                ops.setCreateForm((prev) => ({
                  ...prev,
                  includePgDump: checked,
                }))
              }
              ariaLabel="包含数据库快照"
            />
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含对象存储附件</span>
            <BaseSwitch
              checked={ops.createForm.includeBlobs}
              onCheckedChange={(checked) =>
                ops.setCreateForm((prev) => ({
                  ...prev,
                  includeBlobs: checked,
                }))
              }
              ariaLabel="包含对象存储附件"
            />
          </div>
          {ops.backupReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                已生成：<code>{ops.backupReceipt.backup_filename}</code>（
                {ops.backupReceipt.manifest.blob_count} 个对象附件，摘要：{' '}
                <code>{ops.backupReceipt.archive_sha256.slice(0, 16)}…</code>）
              </span>
              <span className="tabular-nums">
                {(ops.backupReceipt.archive_size_bytes / 1024).toFixed(1)} KB
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn is-primary"
                disabled={ops.backupBusy}
              >
                <DatabaseBackup size={13} strokeWidth={1.75} />
                {ops.backupBusy ? '正在打包加密…' : '立即生成加密备份'}
              </button>
            </div>
          ) : null}
        </form>

        {/* 2. Verify or Restore Backup */}
        <form
          className="settings-row-stack"
          onSubmit={ops.handleSubmitVerifyOrRestore}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <ShieldCheck size={14} strokeWidth={1.75} />
            <span className="settings-row-title">备份完整性校验 / 解包恢复</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-filename">
                备份文件名
              </label>
              <input
                id="restore-filename"
                className="settings-input"
                value={ops.restoreForm.backupFilename}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    backupFilename: e.target.value,
                  }))
                }
                placeholder="例如：fdbase-backup-2026.fdbak"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-mode">
                执行模式
              </label>
              <Select
                id="restore-mode"
                ariaLabel="备份校验或恢复模式"
                value={ops.restoreForm.mode}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(val) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    mode: val as BackupRestoreMode,
                  }))
                }
                options={[
                  { value: 'verify_only', label: '仅校验摘要' },
                  { value: 'restore', label: '解包恢复至目录' },
                ]}
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-passphrase">
                解密口令
              </label>
              <input
                id="restore-passphrase"
                type="password"
                className="settings-input"
                value={ops.restoreForm.passphrase}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    passphrase: e.target.value,
                  }))
                }
                placeholder="输入创建备份时的加密口令"
                autoComplete="off"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="restore-subdir">
                恢复子目录（可选）
              </label>
              <input
                id="restore-subdir"
                className="settings-input"
                value={ops.restoreForm.restoreSubdir}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) =>
                  ops.setRestoreForm((prev) => ({
                    ...prev,
                    restoreSubdir: e.target.value,
                  }))
                }
                placeholder="留空使用默认隔离演练目录"
              />
            </div>
          </div>
          {ops.restoreReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                {ops.restoreReceipt.mode === 'verify_only'
                  ? `校验通过：数据库快照${ops.restoreReceipt.manifest.pg_dump_included ? '已包含' : '未包含'}，对象附件 ${ops.restoreReceipt.manifest.blob_count} 个`
                  : `已恢复 ${ops.restoreReceipt.restore_receipt?.restored_blobs ?? 0} 个对象附件`}
              </span>
              <span className="tabular-nums">
                v{ops.restoreReceipt.manifest.fdbase_version}
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.restoreBusy}
              >
                {ops.restoreBusy
                  ? '执行中…'
                  : ops.restoreForm.mode === 'verify_only'
                    ? '校验备份完整性'
                    : '解包恢复备份'}
              </button>
            </div>
          ) : null}
        </form>

        {/* 3. Sync Encrypted Backup to Remote FDBase Instance */}
        <form
          className="settings-row-stack"
          onSubmit={(e) => void ops.handleSyncRemote(e)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.keyCode === 229)) {
              e.preventDefault();
            }
          }}
        >
          <div className="settings-badges">
            <CloudUpload size={14} strokeWidth={1.75} />
            <span className="settings-row-title">同步加密备份至远端实例</span>
          </div>
          <div className="settings-form-grid">
            <div className="settings-field">
              <label className="settings-label" htmlFor="sync-filename">
                待同步备份文件
              </label>
              <input
                id="sync-filename"
                className="settings-input"
                value={ops.syncForm.backupFilename}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    backupFilename: e.target.value,
                  }))
                }
                placeholder="填写本地加密备份文件名"
              />
            </div>
            <div className="settings-field">
              <label className="settings-label" htmlFor="sync-remote-url">
                远端实例同步地址
              </label>
              <input
                id="sync-remote-url"
                type="url"
                className="settings-input"
                value={ops.syncForm.remoteUrl}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    remoteUrl: e.target.value,
                  }))
                }
                placeholder="输入远端 FDBase 接收端点 URL"
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="sync-bearer-token">
                远端 Bearer Token
              </label>
              <input
                id="sync-bearer-token"
                type="password"
                className="settings-input"
                value={ops.syncForm.remoteBearerToken}
                disabled={!isAdmin || ops.syncBusy}
                onChange={(e) =>
                  ops.setSyncForm((prev) => ({
                    ...prev,
                    remoteBearerToken: e.target.value,
                  }))
                }
                placeholder="输入目标实例签发的 Scoped API Token"
                autoComplete="new-password"
              />
            </div>
          </div>
          {ops.syncReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span>
                远端同步成功（HTTP {ops.syncReceipt.status_code} · SHA-256:{' '}
                <code>{ops.syncReceipt.archive_sha256.slice(0, 16)}…</code>）
              </span>
              <span className="tabular-nums">
                {formatDateTime(ops.syncReceipt.synced_at)}
              </span>
            </div>
          ) : null}
          {isAdmin ? (
            <div className="settings-row-actions">
              <button
                type="submit"
                className="settings-action-btn"
                disabled={ops.syncBusy}
              >
                <CloudUpload size={13} strokeWidth={1.75} />
                {ops.syncBusy ? '推送中…' : '推送加密备份到远端'}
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

      {/* Confirm Restore Backup Dialog */}
      <ConfirmDialog
        open={ops.confirmRestoreOpen}
        title="确认解包恢复加密备份"
        description={`即将使用口令解密并恢复备份「${ops.restoreForm.backupFilename}」至恢复目录，是否继续？`}
        confirmLabel="确认恢复"
        busy={ops.restoreBusy}
        onConfirm={() => void ops.runVerifyOrRestore()}
        onOpenChange={ops.setConfirmRestoreOpen}
      />
    </>
  );
}

/* ==========================================================================
   Main LiveSettingsView Component
   ========================================================================== */

const NAV_ITEMS: Array<{
  id: LiveSettingsSection;
  label: string;
  icon: typeof FolderKanban;
}> = [
  { id: 'spaces', label: '空间管理', icon: FolderKanban },
  { id: 'plugins', label: '核心插件', icon: Puzzle },
  { id: 'members', label: '成员管理', icon: Users },
  { id: 'security', label: '安全与令牌', icon: Shield },
  { id: 'providers', label: '模型网关', icon: Cpu },
  { id: 'approvals', label: '审批记录', icon: ShieldCheck },
  { id: 'audit', label: '审计日志', icon: ScrollText },
  { id: 'general', label: '常规与更新', icon: SlidersHorizontal },
];

export const SettingsView = LiveSettingsView;

export function LiveSettingsView({
  section,
  initialSection = 'spaces',
  onSectionChange,
  onOpenWhatsNew,
  selectedApprovalId,
  onSelectApproval,
  onJumpToConversation,
}: LiveSettingsViewProps = {}) {
  const {
    activeSection,
    isAdmin,
    currentUserId,
    updateCheck,
    refreshUpdates,
    localSheetOpen,
    handleSelectSection,
    handleOpenWhatsNew,
    handleWhatsNewOpenChange,
  } = useSettings({
    section,
    initialSection,
    onSectionChange,
    onOpenWhatsNew,
  });

  return (
    <div className="live-settings-shell">
      <nav className="live-settings-nav" aria-label="设置分组">
        <span className="live-settings-nav-label">系统设置</span>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const isActive = activeSection === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`live-settings-nav-btn${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => handleSelectSection(item.id)}
            >
              <Icon size={15} strokeWidth={1.75} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="live-settings-content">
        <div className="live-settings-inner">
          {activeSection === 'spaces' ? (
            <SpacesSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'plugins' ? (
            <CorePluginsSection
              isAdmin={isAdmin}
              currentUserId={currentUserId}
            />
          ) : null}
          {activeSection === 'members' ? (
            <MembersSection isAdmin={isAdmin} currentUserId={currentUserId} />
          ) : null}
          {activeSection === 'security' ? (
            <SecurityTokensSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'providers' ? (
            <ProvidersSection isAdmin={isAdmin} />
          ) : null}
          {activeSection === 'approvals' ? (
            <ApprovalsView
              selectedApprovalId={selectedApprovalId}
              onSelectApproval={onSelectApproval}
              onJumpToConversation={onJumpToConversation}
            />
          ) : null}
          {activeSection === 'audit' ? <AuditLogsSection /> : null}
          {activeSection === 'general' ? (
            <GeneralUpdatesSection
              isAdmin={isAdmin}
              onOpenWhatsNew={handleOpenWhatsNew}
            />
          ) : null}
        </div>
      </div>

      {!onOpenWhatsNew ? (
        <WhatsNewSheet
          open={localSheetOpen}
          onOpenChange={handleWhatsNewOpenChange}
          updateCheck={updateCheck}
          onRefreshCheck={refreshUpdates}
        />
      ) : null}
    </div>
  );
}
