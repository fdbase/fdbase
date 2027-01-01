import type { KeyboardEvent } from 'react';
import type {
  MeetingActionPriority,
  MeetingId,
  MeetingMinutesTemplate,
  MeetingProcessingStatus,
  MeetingStatus,
  MeetingTranscriptSegment,
} from '../../api/types';
import type { MeetingStatusFilter } from '../../hooks/useMeetings';

export const STATUS_FILTER_TABS: Array<{
  value: MeetingStatusFilter;
  label: string;
}> = [
  { value: 'all', label: '全部' },
  { value: 'scheduled', label: '计划中' },
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
];

export const MEETING_STATUS_OPTIONS = [
  { value: 'scheduled', label: '计划中' },
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'cancelled', label: '已取消' },
];

export const ACTION_STATUS_OPTIONS = [
  { value: 'open', label: '待处理' },
  { value: 'in_progress', label: '进行中' },
  { value: 'done', label: '已完成' },
  { value: 'cancelled', label: '已取消' },
];

export const ACTION_PRIORITY_OPTIONS = [
  { value: 'low', label: '低优先级' },
  { value: 'medium', label: '中优先级' },
  { value: 'high', label: '高优先级' },
];

export const MINUTES_TEMPLATE_OPTIONS: Array<{
  value: MeetingMinutesTemplate;
  label: string;
}> = [
  { value: 'general', label: '通用纪要' },
  { value: 'standup', label: '例会同步' },
  { value: 'review', label: '评审复盘' },
  { value: 'interview', label: '访谈记录' },
  { value: 'one_on_one', label: '1:1 沟通' },
];

export const SEGMENT_CHANNEL_OPTIONS = [
  { value: 'mic', label: '麦克风' },
  { value: 'system', label: '系统声' },
  { value: 'dual_lr', label: '双声道' },
  { value: 'mixed', label: '混音' },
];

export const PLAYBACK_RATE_OPTIONS = [
  { value: '0.75', label: '0.75x' },
  { value: '1', label: '1x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '2', label: '2x' },
];

export const STATUS_LABELS: Record<MeetingStatus, string> = {
  scheduled: '计划中',
  in_progress: '进行中',
  completed: '已完成',
  cancelled: '已取消',
};

export const PRIORITY_LABELS: Record<MeetingActionPriority, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

export const CHANNEL_LABELS: Record<string, string> = {
  mic: '麦克风',
  system: '系统声',
  dual_lr: '双声道',
  mixed: '混音',
};

export const PROCESSING_STATUS_LABELS: Record<MeetingProcessingStatus, string> =
  {
    idle: '未处理',
    processing: '处理中',
    completed: '已完成',
    failed: '失败',
  };

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function toLocalDateTimeInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '未设定时间';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未设定时间';
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClockSec(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '00:00';
  const whole = Math.floor(totalSeconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${pad2(minutes)}:${pad2(seconds)}`;
}

export function formatTimestampMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00';
  return formatClockSec(ms / 1000);
}

export function parseTimestampToMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parts = trimmed.split(':').map((p) => Number(p.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  if (parts.length === 1) {
    return Math.round(parts[0] * 1000);
  }
  if (parts.length === 2) {
    return Math.round((parts[0] * 60 + parts[1]) * 1000);
  }
  if (parts.length === 3) {
    return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  }
  return null;
}

export function splitCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function statusPillClass(status: MeetingStatus): string {
  if (status === 'in_progress') return 'meet-status-pill is-in-progress';
  if (status === 'completed') return 'meet-status-pill is-completed';
  if (status === 'cancelled') return 'meet-status-pill is-cancelled';
  return 'meet-status-pill';
}

export function getChannelLabel(channel: string): string {
  return CHANNEL_LABELS[channel] ?? channel;
}

export function formatSpeakerDisplayName(rawLabel: string): string {
  return rawLabel || '未命名发言人';
}

export function computeNextSegmentSeq(
  segments: readonly Pick<MeetingTranscriptSegment, 'seq'>[],
): number {
  return segments.reduce((maxSeq, seg) => Math.max(maxSeq, seg.seq), 0) + 1;
}

/**
 * Finds the transcript segment currently active for the given playback time (ms).
 */
export function findActiveSegmentId(
  segments: readonly MeetingTranscriptSegment[],
  currentTimeMs: number,
): string | null {
  if (segments.length === 0 || currentTimeMs < 0) return null;
  for (const seg of segments) {
    const end = seg.end_ms > seg.start_ms ? seg.end_ms : seg.start_ms + 1000;
    if (currentTimeMs >= seg.start_ms && currentTimeMs < end) {
      return seg.id;
    }
  }
  return null;
}

const SPACE_MEETING_PATH_RE =
  /^\/spaces\/([^/]+)\/meetings(?:\/([^/]+))?\/?$/;

export interface RouteMeetingMatch {
  spaceSegment: string;
  meetingId: MeetingId | null;
}

export function matchRouteMeetingLink(
  pathname: string,
): RouteMeetingMatch | null {
  const match = SPACE_MEETING_PATH_RE.exec(pathname);
  if (!match?.[1]) return null;
  const decode = (val: string) => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };
  return {
    spaceSegment: decode(match[1]),
    meetingId: match[2] ? (decode(match[2]) as MeetingId) : null,
  };
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined'
  );
}

export function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'audio/webm';
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const mime of candidates) {
    if (
      typeof MediaRecorder.isTypeSupported === 'function' &&
      MediaRecorder.isTypeSupported(mime)
    ) {
      return mime;
    }
  }
  return '';
}

export function buildRecordingFilename(mimeType: string): string {
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const ext = mimeType.includes('mp4')
    ? 'm4a'
    : mimeType.includes('ogg')
      ? 'ogg'
      : 'webm';
  return `meeting-recording-${stamp}.${ext}`;
}
