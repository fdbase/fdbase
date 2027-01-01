import { ApiRequestError, apiFetch } from './client';

export type GitKbAuthKind = 'none' | 'pat' | 'ssh_key';
export type GitKbSyncDirection = 'pull' | 'push';
export type GitKbSyncStatus =
  | 'idle'
  | 'succeeded'
  | 'conflict'
  | 'failed'
  | 'pending_approval';

export interface GitKbRepoConfigSummary {
  id: string;
  org_id: string;
  space_id: string;
  remote_url: string;
  branch: string;
  path_prefix: string;
  auth_kind: GitKbAuthKind;
  has_credential: boolean;
  credential_fingerprint: string | null;
  allow_ssh: boolean;
  require_push_approval: boolean;
  auto_rag_sync?: boolean;
  last_synced_commit: string | null;
  last_sync_status: GitKbSyncStatus;
  last_sync_error: string | null;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface UpsertGitKbRepoRequest {
  space_id: string;
  remote_url: string;
  branch?: string;
  path_prefix?: string;
  auth_kind?: GitKbAuthKind;
  credential_secret?: string;
  clear_credential?: boolean;
  allow_ssh?: boolean;
  require_push_approval?: boolean;
  auto_rag_sync?: boolean;
}

export interface GitKbSyncRunSummary {
  id: string;
  repo_id: string;
  space_id: string;
  direction: GitKbSyncDirection;
  status: GitKbSyncStatus;
  commit_before: string | null;
  commit_after: string | null;
  files_added: number;
  files_updated: number;
  files_deleted: number;
  conflict_paths: string[];
  message: string | null;
  approval_id: string | null;
  triggered_by: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface GitKbRemoteCheckResponse {
  ok: boolean;
  remote_url: string;
  branch: string;
  remote_head: string | null;
  last_synced_commit: string | null;
  diverged: boolean;
  message: string;
}

export interface GitKbSyncResult {
  run: GitKbSyncRunSummary;
  config: GitKbRepoConfigSummary;
  approval_id: string | null;
  requires_approval: boolean;
  conflict_detected: boolean;
}

function buildQuery(entries: Array<[string, string | undefined]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined && value.trim().length > 0) {
      params.set(key, value);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export async function getGitKbConfig(
  spaceId: string,
  signal?: AbortSignal,
): Promise<GitKbRepoConfigSummary | null> {
  const qs = buildQuery([['space_id', spaceId]]);
  try {
    return await apiFetch<GitKbRepoConfigSummary>(`/api/v1/gitkb/config${qs}`, {
      method: 'GET',
      signal,
    });
  } catch (err) {
    if (
      err instanceof ApiRequestError &&
      err.status === 404 &&
      err.code !== 'plugin_disabled'
    ) {
      return null;
    }
    throw err;
  }
}

export function upsertGitKbConfig(
  req: UpsertGitKbRepoRequest,
  signal?: AbortSignal,
): Promise<GitKbRepoConfigSummary> {
  return apiFetch<GitKbRepoConfigSummary>('/api/v1/gitkb/config', {
    method: 'PUT',
    body: JSON.stringify(req),
    signal,
  });
}

export function deleteGitKbConfig(
  spaceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const qs = buildQuery([['space_id', spaceId]]);
  return apiFetch<void>(`/api/v1/gitkb/config${qs}`, {
    method: 'DELETE',
    signal,
  });
}

export function listGitKbRuns(
  spaceId: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<GitKbSyncRunSummary[]> {
  const qs = buildQuery([
    ['space_id', spaceId],
    ['limit', limit !== undefined ? String(limit) : undefined],
  ]);
  return apiFetch<GitKbSyncRunSummary[]>(`/api/v1/gitkb/runs${qs}`, {
    method: 'GET',
    signal,
  });
}

export function checkGitKbRemote(
  spaceId: string,
  signal?: AbortSignal,
): Promise<GitKbRemoteCheckResponse> {
  return apiFetch<GitKbRemoteCheckResponse>('/api/v1/gitkb/check', {
    method: 'POST',
    body: JSON.stringify({ space_id: spaceId }),
    signal,
  });
}

export function pullGitKb(
  spaceId: string,
  dryRun?: boolean,
  signal?: AbortSignal,
): Promise<GitKbSyncResult> {
  const payload =
    dryRun !== undefined
      ? { space_id: spaceId, dry_run: dryRun }
      : { space_id: spaceId };
  return apiFetch<GitKbSyncResult>('/api/v1/gitkb/pull', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

export function pushGitKb(
  spaceId: string,
  commitMessage?: string,
  dryRun?: boolean,
  signal?: AbortSignal,
): Promise<GitKbSyncResult> {
  const payload: {
    space_id: string;
    commit_message?: string;
    dry_run?: boolean;
  } = { space_id: spaceId };
  if (commitMessage !== undefined && commitMessage.trim().length > 0) {
    payload.commit_message = commitMessage.trim();
  }
  if (dryRun !== undefined) {
    payload.dry_run = dryRun;
  }
  return apiFetch<GitKbSyncResult>('/api/v1/gitkb/push', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}
