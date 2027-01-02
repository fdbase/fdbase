import type {
  UpdateChannel,
  UpdateCheckResponse,
  UpdateCheckStatus,
  UpdateDeploymentMode,
} from '../../api/types';

export const DOCKER_UPGRADE_COMMAND =
  'docker compose pull && docker compose up -d';

export const UPDATE_CHANNEL_LABELS: Readonly<Record<UpdateChannel, string>> = {
  stable: '稳定版',
  beta: '预览版',
};

export type ResolvedUpdateStatus = UpdateCheckStatus | 'unchecked';

export function normalizeUpdateChannel(
  channel: string | null | undefined,
): UpdateChannel {
  return channel?.trim().toLowerCase() === 'beta' ? 'beta' : 'stable';
}

export function formatChannelLabel(
  channel: string | null | undefined,
): string {
  const normalized = normalizeUpdateChannel(channel);
  return UPDATE_CHANNEL_LABELS[normalized];
}

export function formatVersionTag(
  version: string | null | undefined,
): string {
  const trimmed = version?.trim();
  if (!trimmed) return '—';
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

export function resolveUpdateDeploymentMode(
  check: UpdateCheckResponse | null | undefined,
): UpdateDeploymentMode {
  return check?.deployment_mode === 'docker' ? 'docker' : 'binary';
}

/**
 * Resolves the honest updater check state.
 * Never reports `'up_to_date'` when unconfigured, failed, or missing a verified
 * `latest_version`.
 */
export function resolveUpdateCheckStatus(
  check: UpdateCheckResponse | null | undefined,
): ResolvedUpdateStatus {
  if (!check) return 'unchecked';
  if (check.status === 'unconfigured') return 'unconfigured';
  if (check.status === 'check_failed') return 'check_failed';
  if (check.status === 'available' || check.update_available) {
    return 'available';
  }
  const hasLatest = Boolean(check.latest_version?.trim());
  if (check.status === 'up_to_date') {
    return hasLatest ? 'up_to_date' : 'unconfigured';
  }
  return hasLatest ? 'up_to_date' : 'unconfigured';
}

export function localizeUpdaterMessage(
  message: string | null | undefined,
): string | null {
  const trimmed = message?.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'no update manifest url configured') {
    return '尚未配置更新清单地址';
  }
  return trimmed;
}

export type ParsedReleaseNotes =
  | { kind: 'bullets'; items: string[] }
  | { kind: 'text'; text: string };

export function parseReleaseNotes(
  notesMd: string | null | undefined,
): ParsedReleaseNotes | null {
  const trimmed = notesMd?.trim();
  if (!trimmed) return null;
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const bulletLines = lines.filter((line) => /^[-*•]\s+/.test(line));
  if (bulletLines.length === lines.length && bulletLines.length > 0) {
    return {
      kind: 'bullets',
      items: bulletLines.map((line) => line.replace(/^[-*•]\s+/, '')),
    };
  }
  return { kind: 'text', text: trimmed };
}
