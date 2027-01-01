import { useSettingsBackupUpdater } from '../../hooks/useSettingsBackupUpdater';
import { GeneralBackupPanel } from './GeneralBackupPanel';
import { SettingsPageHeader } from './SettingsPageHeader';

export function BackupSection({ isAdmin }: { isAdmin: boolean }) {
  const ops = useSettingsBackupUpdater(isAdmin);

  return (
    <>
      <SettingsPageHeader title="数据备份" description="生成加密数据快照、校验完整性恢复或同步至远端实例。" />
      {!isAdmin ? (
        <div className="settings-notice">当前账号为只读权限，仅组织管理员可执行加密备份、恢复与远端同步。</div>
      ) : null}
      {ops.feedback.kind === 'error' ? <div className="settings-notice is-error" role="alert">{ops.feedback.message}</div> : null}
      {ops.feedback.kind === 'notice' ? <div className="settings-notice is-success" role="status">{ops.feedback.message}</div> : null}
      <GeneralBackupPanel isAdmin={isAdmin} ops={ops} />
    </>
  );
}
