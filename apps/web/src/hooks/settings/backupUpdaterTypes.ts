import type {
  ApplyUpdateRequest,
  BackupRestoreMode,
  UpdateMode,
} from '../../api/types';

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

export function buildApplyUpdatePayload(
  form: ApplyUpdateFormState,
): ApplyUpdateRequest {
  const payload: ApplyUpdateRequest = {
    target_version: form.targetVersion.trim(),
    mode: form.mode,
  };
  if (form.artifactUrl.trim()) payload.artifact_url = form.artifactUrl.trim();
  if (form.expectedSha256.trim()) payload.expected_sha256 = form.expectedSha256.trim();
  if (form.signatureB64.trim()) payload.signature_b64 = form.signatureB64.trim();
  if (form.publicKeyOverride.trim()) payload.public_key_override = form.publicKeyOverride.trim();
  if (form.targetBinaryPath.trim()) payload.target_binary_path = form.targetBinaryPath.trim();
  if (form.healthzUrl.trim()) payload.healthz_url = form.healthzUrl.trim();
  return payload;
}
