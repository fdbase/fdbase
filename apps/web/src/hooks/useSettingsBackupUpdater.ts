import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { humanizeApiError } from '../api/client';
import {
  applyUpdate,
  createEncryptedBackup,
  getUpdateProgress,
  listUpdateReleases,
  syncBackupToRemote,
  verifyOrRestoreBackup,
  verifyUpdateManifest,
} from '../api/endpoints';
import type {
  ApplyUpdateResponse,
  BackupRestoreMode,
  CreateEncryptedBackupResponse,
  RemoteSyncReceipt,
  SignedReleaseManifest,
  UpdateMode,
  UpdateProgressSnapshot,
  VerifyManifestResponse,
  VerifyOrRestoreBackupResponse,
} from '../api/types';

export interface ManifestVerifyFormState {
  manifestRawB64: string;
  detachedSignatureB64: string;
  publicKeyOverride: string;
  requireExpiresAt: boolean;
}

export interface ApplyUpdateFormState {
  targetVersion: string;
  artifactUrl: string;
  expectedSha256: string;
  signatureB64: string;
  publicKeyOverride: string;
  targetBinaryPath: string;
  healthzUrl: string;
  mode: UpdateMode;
}

export interface CreateBackupFormState {
  passphrase: string;
  sourceInstance: string;
  filename: string;
  includePgDump: boolean;
  includeBlobs: boolean;
}

export interface RestoreBackupFormState {
  passphrase: string;
  backupFilename: string;
  mode: BackupRestoreMode;
  restoreSubdir: string;
}

export interface RemoteSyncFormState {
  backupFilename: string;
  remoteUrl: string;
  remoteBearerToken: string;
}

export type BackupUpdaterFeedback =
  | { kind: 'none' }
  | { kind: 'notice'; message: string }
  | { kind: 'error'; message: string };

type OpsPhase =
  | 'idle'
  | 'loading_progress'
  | 'verifying_manifest'
  | 'applying_update'
  | 'creating_backup'
  | 'restoring_backup'
  | 'syncing_remote';

type OpsConfirmDialog = 'none' | 'apply_update' | 'restore_backup';

export function useSettingsBackupUpdater(
  isAdmin: boolean,
  onAfterApply?: () => void,
) {
  const [opsPhase, setOpsPhase] = useState<OpsPhase>('idle');
  const [confirmDialog, setConfirmDialog] = useState<OpsConfirmDialog>('none');

  const [progress, setProgress] = useState<UpdateProgressSnapshot | null>(null);
  const [releases, setReleases] = useState<SignedReleaseManifest[]>([]);

  const [verifyForm, setVerifyForm] = useState<ManifestVerifyFormState>({
    manifestRawB64: '',
    detachedSignatureB64: '',
    publicKeyOverride: '',
    requireExpiresAt: true,
  });
  const [verifyResult, setVerifyResult] =
    useState<VerifyManifestResponse | null>(null);

  const [applyForm, setApplyForm] = useState<ApplyUpdateFormState>({
    targetVersion: '',
    artifactUrl: '',
    expectedSha256: '',
    signatureB64: '',
    publicKeyOverride: '',
    targetBinaryPath: '',
    healthzUrl: '',
    mode: 'binary',
  });
  const [applyResult, setApplyResult] = useState<ApplyUpdateResponse | null>(
    null,
  );

  const [createForm, setCreateForm] = useState<CreateBackupFormState>({
    passphrase: '',
    sourceInstance: 'fdbase-local',
    filename: '',
    includePgDump: true,
    includeBlobs: true,
  });
  const [backupReceipt, setBackupReceipt] =
    useState<CreateEncryptedBackupResponse | null>(null);

  const [restoreForm, setRestoreForm] = useState<RestoreBackupFormState>({
    passphrase: '',
    backupFilename: '',
    mode: 'verify_only',
    restoreSubdir: '',
  });
  const [restoreReceipt, setRestoreReceipt] =
    useState<VerifyOrRestoreBackupResponse | null>(null);

  const [syncForm, setSyncForm] = useState<RemoteSyncFormState>({
    backupFilename: '',
    remoteUrl: '',
    remoteBearerToken: '',
  });
  const [syncReceipt, setSyncReceipt] = useState<RemoteSyncReceipt | null>(
    null,
  );

  const [feedback, setFeedback] = useState<BackupUpdaterFeedback>({
    kind: 'none',
  });

  const progressLoading = opsPhase === 'loading_progress';
  const verifyBusy = opsPhase === 'verifying_manifest';
  const applyBusy = opsPhase === 'applying_update';
  const backupBusy = opsPhase === 'creating_backup';
  const restoreBusy = opsPhase === 'restoring_backup';
  const syncBusy = opsPhase === 'syncing_remote';
  const confirmApplyOpen = confirmDialog === 'apply_update';
  const confirmRestoreOpen = confirmDialog === 'restore_backup';

  const setConfirmApplyOpen = (open: boolean) => {
    setConfirmDialog(open ? 'apply_update' : 'none');
  };

  const setConfirmRestoreOpen = (open: boolean) => {
    setConfirmDialog(open ? 'restore_backup' : 'none');
  };

  const loadUpdaterSnapshot = useCallback(async (signal?: AbortSignal) => {
    setOpsPhase('loading_progress');
    try {
      const [prog, rels] = await Promise.all([
        getUpdateProgress(signal).catch(() => null),
        listUpdateReleases(10, signal).catch(() => []),
      ]);
      if (signal?.aborted) return;
      if (prog) setProgress(prog);
      setReleases(rels);
    } finally {
      if (!signal?.aborted) {
        setOpsPhase('idle');
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadUpdaterSnapshot(controller.signal);
    return () => controller.abort();
  }, [loadUpdaterSnapshot]);

  const selectReleaseForApply = (release: SignedReleaseManifest) => {
    const firstArtifact = release.artifacts[0];
    setApplyForm((prev) => ({
      ...prev,
      targetVersion: release.version,
      artifactUrl: firstArtifact?.url ?? prev.artifactUrl,
      expectedSha256: firstArtifact?.sha256 ?? prev.expectedSha256,
      signatureB64: firstArtifact?.signature_b64 ?? prev.signatureB64,
    }));
    setFeedback({
      kind: 'notice',
      message: `已填充发布版本 v${release.version} 的增量包参数，请核对目标二进制路径后执行升级。`,
    });
  };

  const handleVerifyManifest = async (event: FormEvent) => {
    event.preventDefault();
    if (!isAdmin || verifyBusy) return;
    if (
      !verifyForm.manifestRawB64.trim() ||
      !verifyForm.detachedSignatureB64.trim()
    ) {
      setFeedback({
        kind: 'error',
        message: '请填写 Base64 编码的清单原文与 Ed25519 分离签名。',
      });
      return;
    }

    setOpsPhase('verifying_manifest');
    setFeedback({ kind: 'none' });
    try {
      const res = await verifyUpdateManifest({
        manifest_raw_b64: verifyForm.manifestRawB64.trim(),
        detached_signature_b64: verifyForm.detachedSignatureB64.trim(),
        public_key_override: verifyForm.publicKeyOverride.trim() || null,
        require_expires_at: verifyForm.requireExpiresAt,
      });
      setVerifyResult(res);
      setFeedback({
        kind: res.verified ? 'notice' : 'error',
        message: res.verified
          ? `Ed25519 签名校验通过：版本 ${res.manifest.version}（通道 ${res.manifest.channel}）。`
          : '清单 Ed25519 签名验证未通过，请拒绝安装。',
      });
    } catch (err) {
      setVerifyResult(null);
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setOpsPhase('idle');
    }
  };

  const requestApplyUpdate = (event: FormEvent) => {
    event.preventDefault();
    if (!isAdmin || applyBusy) return;
    if (
      !applyForm.targetVersion.trim() ||
      !applyForm.artifactUrl.trim() ||
      !applyForm.expectedSha256.trim() ||
      !applyForm.signatureB64.trim() ||
      !applyForm.targetBinaryPath.trim()
    ) {
      setFeedback({
        kind: 'error',
        message: '请完整填写目标版本、安装包地址、SHA-256、Ed25519 签名与目标二进制路径。',
      });
      return;
    }
    setFeedback({ kind: 'none' });
    setConfirmDialog('apply_update');
  };

  const handleConfirmApplyUpdate = async () => {
    if (!isAdmin || applyBusy) return;
    setOpsPhase('applying_update');
    setFeedback({ kind: 'none' });
    try {
      const res = await applyUpdate({
        target_version: applyForm.targetVersion.trim(),
        artifact_url: applyForm.artifactUrl.trim(),
        expected_sha256: applyForm.expectedSha256.trim(),
        signature_b64: applyForm.signatureB64.trim(),
        public_key_override: applyForm.publicKeyOverride.trim() || null,
        target_binary_path: applyForm.targetBinaryPath.trim(),
        healthz_url: applyForm.healthzUrl.trim() || null,
        mode: applyForm.mode,
      });
      setApplyResult(res);
      setConfirmDialog('none');
      setFeedback({
        kind: res.outcome.rollback_performed ? 'error' : 'notice',
        message: res.outcome.message,
      });
      void loadUpdaterSnapshot();
      onAfterApply?.();
    } catch (err) {
      setConfirmDialog('none');
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setOpsPhase('idle');
    }
  };

  const handleCreateBackup = async (event: FormEvent) => {
    event.preventDefault();
    if (!isAdmin || backupBusy) return;
    if (createForm.passphrase.length < 12) {
      setFeedback({
        kind: 'error',
        message: '加密备份口令至少需要 12 位字符（Argon2id + AES-256-GCM）。',
      });
      return;
    }

    setOpsPhase('creating_backup');
    setFeedback({ kind: 'none' });
    try {
      const res = await createEncryptedBackup({
        passphrase: createForm.passphrase,
        source_instance: createForm.sourceInstance.trim() || null,
        filename: createForm.filename.trim() || null,
        include_pg_dump: createForm.includePgDump,
        include_blobs: createForm.includeBlobs,
      });
      setBackupReceipt(res);
      setRestoreForm((prev) => ({
        ...prev,
        backupFilename: res.backup_filename,
      }));
      setSyncForm((prev) => ({
        ...prev,
        backupFilename: res.backup_filename,
      }));
      setFeedback({
        kind: 'notice',
        message: `已生成加密备份「${res.backup_filename}」（${(
          res.archive_size_bytes / 1024
        ).toFixed(1)} KB）。`,
      });
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setOpsPhase('idle');
    }
  };

  const runVerifyOrRestore = async () => {
    if (!isAdmin || restoreBusy) return;
    setOpsPhase('restoring_backup');
    setFeedback({ kind: 'none' });
    try {
      const res = await verifyOrRestoreBackup({
        passphrase: restoreForm.passphrase,
        backup_filename: restoreForm.backupFilename.trim() || null,
        mode: restoreForm.mode,
        restore_subdir: restoreForm.restoreSubdir.trim() || null,
      });
      setRestoreReceipt(res);
      setConfirmDialog('none');
      setFeedback({
        kind: 'notice',
        message:
          res.mode === 'verify_only'
            ? `备份校验通过：包含 ${res.manifest.blob_count} 个 Blob，清单摘要已核验。`
            : `恢复演练完成：已解包 ${res.restore_receipt?.restored_blobs ?? 0} 个 Blob。`,
      });
    } catch (err) {
      setConfirmDialog('none');
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setOpsPhase('idle');
    }
  };

  const handleSubmitVerifyOrRestore = (event: FormEvent) => {
    event.preventDefault();
    if (!isAdmin || restoreBusy) return;
    if (
      !restoreForm.backupFilename.trim() ||
      restoreForm.passphrase.length < 1
    ) {
      setFeedback({
        kind: 'error',
        message: '请填写备份文件名与解密口令。',
      });
      return;
    }
    if (restoreForm.mode === 'restore') {
      setConfirmDialog('restore_backup');
      return;
    }
    void runVerifyOrRestore();
  };

  const handleSyncRemote = async (event: FormEvent) => {
    event.preventDefault();
    if (!isAdmin || syncBusy) return;
    if (
      !syncForm.backupFilename.trim() ||
      !syncForm.remoteUrl.trim() ||
      !syncForm.remoteBearerToken.trim()
    ) {
      setFeedback({
        kind: 'error',
        message: '请填写备份文件名、远端实例 URL 与 Bearer Token。',
      });
      return;
    }

    setOpsPhase('syncing_remote');
    setFeedback({ kind: 'none' });
    try {
      const receipt = await syncBackupToRemote({
        backup_filename: syncForm.backupFilename.trim(),
        remote_url: syncForm.remoteUrl.trim(),
        remote_bearer_token: syncForm.remoteBearerToken.trim(),
      });
      setSyncReceipt(receipt);
      setFeedback({
        kind: 'notice',
        message: `加密备份已同步至远端实例（HTTP ${receipt.status_code}）。`,
      });
    } catch (err) {
      setFeedback({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setOpsPhase('idle');
    }
  };

  return {
    progress,
    releases,
    progressLoading,
    verifyForm,
    setVerifyForm,
    verifyBusy,
    verifyResult,
    applyForm,
    setApplyForm,
    applyBusy,
    confirmApplyOpen,
    setConfirmApplyOpen,
    applyResult,
    createForm,
    setCreateForm,
    backupBusy,
    backupReceipt,
    restoreForm,
    setRestoreForm,
    restoreBusy,
    confirmRestoreOpen,
    setConfirmRestoreOpen,
    restoreReceipt,
    syncForm,
    setSyncForm,
    syncBusy,
    syncReceipt,
    feedback,
    loadUpdaterSnapshot,
    selectReleaseForApply,
    handleVerifyManifest,
    requestApplyUpdate,
    handleConfirmApplyUpdate,
    handleCreateBackup,
    handleSubmitVerifyOrRestore,
    runVerifyOrRestore,
    handleSyncRemote,
  };
}
