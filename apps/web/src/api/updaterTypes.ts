import type { UpdateMode } from '@fdbase/api-client';

export type UpdateChannel = 'stable' | 'beta';

export type UpdateCheckStatus =
  | 'up_to_date'
  | 'available'
  | 'unconfigured'
  | 'check_failed';

export type UpdateDeploymentMode = 'binary' | 'docker';

/** Result of checking the configured update channel for a newer release. */
export interface UpdateCheckResponse {
  current_version: string;
  latest_version?: string | null;
  update_available: boolean;
  notes_md: string;
  channel: string;
  published_at?: string | null;
  status?: UpdateCheckStatus;
  checked_at?: string | null;
  source_url?: string | null;
  message?: string | null;
  deployment_mode?: UpdateDeploymentMode;
}

/** Request payload for `POST /api/v1/updater/apply`. */
export interface ApplyUpdateRequest {
  target_version: string;
  artifact_url?: string | null;
  expected_sha256?: string | null;
  signature_b64?: string | null;
  public_key_override?: string | null;
  target_binary_path?: string | null;
  healthz_url?: string | null;
  health_timeout_secs?: number | null;
  mode?: UpdateMode | null;
}
