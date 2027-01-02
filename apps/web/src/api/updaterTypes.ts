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

/**
 * ADR-0010 §2.2 canonical read-only updater lifecycle event names emitted over
 * `/api/v1/events/stream` and subscribable by `WorkflowTriggerKind = 'event'`.
 */
export const UPDATER_LIFECYCLE_EVENT_TYPES = [
  'updater.available',
  'updater.downloading',
  'updater.verified',
  'updater.completed',
  'updater.rolled_back',
  'updater.failed',
] as const;

export type UpdaterLifecycleEventType =
  (typeof UPDATER_LIFECYCLE_EVENT_TYPES)[number];

export interface UpdaterAvailableEvent {
  type: 'updater.available';
  rev?: number;
  target: 'server' | 'desktop' | string;
  channel: string;
  current_version: string;
  latest_version: string;
  published_at?: string | null;
  notes_summary?: string | null;
}

export interface UpdaterDownloadingEvent {
  type: 'updater.downloading';
  rev?: number;
  job_id: string;
  target_version: string;
  source_url?: string | null;
  size_bytes?: number | null;
}

export interface UpdaterVerifiedEvent {
  type: 'updater.verified';
  rev?: number;
  job_id: string;
  target_version: string;
  verified_sha256: string;
}

export interface UpdaterCompletedEvent {
  type: 'updater.completed';
  rev?: number;
  job_id: string;
  from_version: string;
  to_version: string;
  duration_ms?: number | null;
}

export interface UpdaterRolledBackEvent {
  type: 'updater.rolled_back';
  rev?: number;
  job_id: string;
  /** Failed candidate version rolled back from. */
  from_version: string;
  /** Restored active version rolled back to. */
  to_version: string;
  reason?: string | null;
  backup_ref?: string | null;
}

export interface UpdaterFailedEvent {
  type: 'updater.failed';
  rev?: number;
  job_id?: string | null;
  phase: string;
  error_code: string;
  sanitized_message: string;
}

export type UpdaterLifecycleEvent =
  | UpdaterAvailableEvent
  | UpdaterDownloadingEvent
  | UpdaterVerifiedEvent
  | UpdaterCompletedEvent
  | UpdaterRolledBackEvent
  | UpdaterFailedEvent;

const UPDATER_EVENT_TYPE_SET: ReadonlySet<string> = new Set(
  UPDATER_LIFECYCLE_EVENT_TYPES,
);

export function isUpdaterLifecycleEvent(
  event: { type?: string } | null | undefined,
): event is UpdaterLifecycleEvent {
  return Boolean(event && typeof event.type === 'string' && UPDATER_EVENT_TYPE_SET.has(event.type));
}
