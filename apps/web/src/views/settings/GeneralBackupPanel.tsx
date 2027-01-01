import {
  CloudUpload,
  DatabaseBackup,
  FolderInput,
  ShieldCheck,
} from 'lucide-react';
import type { BackupRestoreMode } from '../../api/types';
import type { useSettingsBackupUpdater } from '../../hooks/useSettingsBackupUpdater';
import { guardFormImeEnter } from '../../lib/ime';
import { BaseSwitch } from '../../primitives';
import { ConfirmDialog } from './ConfirmDialog';
import { formatDateTime } from './settingsFormat';
import {
  HiddenTechDetail,
  SettingsOptionCards,
  SettingsRowIcon,
  type SettingsOptionCardItem,
} from './SettingsVisualControls';

const BACKUP_RESTORE_MODE_OPTIONS: ReadonlyArray<
  SettingsOptionCardItem<BackupRestoreMode>
> = [
  {
    value: 'verify_only',
    title: '仅校验摘要',
    icon: <ShieldCheck size={15} strokeWidth={1.75} />,
  },
  {
    value: 'restore',
    title: '解包恢复至目录',
    icon: <FolderInput size={15} strokeWidth={1.75} />,
  },
];

type BackupUpdaterState = ReturnType<typeof useSettingsBackupUpdater>;

export interface GeneralBackupPanelProps {
  isAdmin: boolean;
  ops: BackupUpdaterState;
}

export function GeneralBackupPanel({ isAdmin, ops }: GeneralBackupPanelProps) {
  const patchCreate = (patch: Partial<typeof ops.createForm>) =>
    ops.setCreateForm((prev) => ({ ...prev, ...patch }));
  const patchRestore = (patch: Partial<typeof ops.restoreForm>) =>
    ops.setRestoreForm((prev) => ({ ...prev, ...patch }));
  const patchSync = (patch: Partial<typeof ops.syncForm>) =>
    ops.setSyncForm((prev) => ({ ...prev, ...patch }));

  return (
    <>
      {/* P2-2: Encrypted PG17 + Blobs Backup, Verify/Restore & Remote Sync */}
      <h3 className="settings-section-title">加密备份与恢复</h3>
      <div className="settings-card">
        {/* 1. Create Encrypted Backup */}
        <form
          className="settings-row-stack"
          data-settings-anchor="backup-create"
          onSubmit={(e) => void ops.handleCreateBackup(e)}
          onKeyDown={guardFormImeEnter}
        >
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <DatabaseBackup size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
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
                onChange={(e) => patchCreate({ passphrase: e.target.value })}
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
                onChange={(e) => patchCreate({ sourceInstance: e.target.value })}
                placeholder="例如：fdbase-local"
              />
            </div>
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含数据库快照</span>
            <BaseSwitch
              checked={ops.createForm.includePgDump}
              onCheckedChange={(checked) => patchCreate({ includePgDump: checked })}
              ariaLabel="包含数据库快照"
            />
          </div>
          <div className="settings-inline-switch">
            <span className="settings-row-sub">包含对象存储附件</span>
            <BaseSwitch
              checked={ops.createForm.includeBlobs}
              onCheckedChange={(checked) => patchCreate({ includeBlobs: checked })}
              ariaLabel="包含对象存储附件"
            />
          </div>
          {ops.backupReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span className="settings-meta-row">
                <span>
                  已生成：<code>{ops.backupReceipt.backup_filename}</code>（
                  {ops.backupReceipt.manifest.blob_count} 个对象附件）
                </span>
                <HiddenTechDetail
                  label="校验指纹"
                  value={ops.backupReceipt.archive_sha256}
                />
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
          data-settings-anchor="backup-restore"
          onSubmit={ops.handleSubmitVerifyOrRestore}
          onKeyDown={guardFormImeEnter}
        >
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <ShieldCheck size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
            <span className="settings-row-title">备份完整性校验 / 解包恢复</span>
          </div>
          <div className="settings-field">
            <span className="settings-label">执行模式</span>
            <SettingsOptionCards
              id="restore-mode"
              ariaLabel="备份校验或恢复模式"
              value={ops.restoreForm.mode}
              disabled={!isAdmin || ops.restoreBusy}
              onChange={(val) => patchRestore({ mode: val })}
              options={BACKUP_RESTORE_MODE_OPTIONS}
              columns={2}
            />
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
                onChange={(e) => patchRestore({ backupFilename: e.target.value })}
                placeholder="例如：fdbase-backup-2026.fdbak"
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
                onChange={(e) => patchRestore({ passphrase: e.target.value })}
                placeholder="输入创建备份时的加密口令"
                autoComplete="off"
              />
            </div>
            <div className="settings-field is-full">
              <label className="settings-label" htmlFor="restore-subdir">
                恢复子目录（可选）
              </label>
              <input
                id="restore-subdir"
                className="settings-input"
                value={ops.restoreForm.restoreSubdir}
                disabled={!isAdmin || ops.restoreBusy}
                onChange={(e) => patchRestore({ restoreSubdir: e.target.value })}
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
          data-settings-anchor="backup-sync"
          onSubmit={(e) => void ops.handleSyncRemote(e)}
          onKeyDown={guardFormImeEnter}
        >
          <div className="settings-row-title-wrap">
            <SettingsRowIcon>
              <CloudUpload size={15} strokeWidth={1.75} />
            </SettingsRowIcon>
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
                onChange={(e) => patchSync({ backupFilename: e.target.value })}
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
                onChange={(e) => patchSync({ remoteUrl: e.target.value })}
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
                onChange={(e) => patchSync({ remoteBearerToken: e.target.value })}
                placeholder="输入目标实例签发的 Scoped API Token"
                autoComplete="new-password"
              />
            </div>
          </div>
          {ops.syncReceipt ? (
            <div className="settings-test-result is-ok" role="status">
              <span className="settings-meta-row">
                <span>远端同步成功（HTTP {ops.syncReceipt.status_code}）</span>
                <HiddenTechDetail
                  label="校验指纹"
                  value={ops.syncReceipt.archive_sha256}
                />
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
