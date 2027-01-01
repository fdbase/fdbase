/* ── Audio Capture & Meetings V2 (`/api/v1/meetings`) ────────────────── */

export interface AudioDevice {
  id: string;
  name: string;
  kind: "mic" | "system_loopback" | "system" | "dual";
  isDefault?: boolean;
  sampleRate?: number;
  channels?: number;
}

export interface AudioStatus {
  recording: boolean;
  active?: boolean;
  paused?: boolean;
  mode?: "mic" | "system_and_mic" | null;
  consentMode?: "explicit_banner" | "announced" | "announced_notice" | "local_private" | null;
  enableCrossMeetingVoiceprint: false;
  durationSec: number;
  levelDb?: number;
  spoolPendingCount: number;
  sessionId?: string | null;
  serverId?: string | null;
  startedAtMs?: number | null;
  tapFallbackReason?: string | null;
  meetingId?: string | null;
  lastSpoolId?: string | null;
  tccPermissionSuspected?: boolean;
}

export interface AudioSpoolItem {
  id: string;
  serverId: string;
  title?: string;
  meetingId?: string | null;
  createdAt: string;
  sizeBytes: number;
  status: "pending" | "uploading" | "failed";
  error?: string | null;
}

export type MeetingStatus = "scheduled" | "in_progress" | "completed" | "cancelled";
export type MeetingConsentMode = "explicit_banner" | "announced_notice" | "local_private";
export type MeetingProcessingStatus = "idle" | "processing" | "completed" | "failed";
export type MeetingMinutesTemplate = "general" | "standup" | "review" | "interview" | "one_on_one";
export type MeetingActionPriority = "low" | "medium" | "high";
export type MeetingActionStatus = "open" | "in_progress" | "done" | "cancelled";
export type MeetingSegmentChannel = "mic" | "system" | "dual_lr" | "mixed";

export interface MeetingActionItemSummary {
  id: string;
  meeting_id: string;
  org_id?: string;
  space_id?: string;
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority: MeetingActionPriority;
  status: MeetingActionStatus;
  linked_uri?: string | null;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface MeetingTranscriptSegmentDto {
  id: string;
  meeting_id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  channel: MeetingSegmentChannel | string;
  speaker_label: string;
  text: string;
  confidence?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertTranscriptSegmentItem {
  seq: number;
  start_ms: number;
  end_ms: number;
  channel: MeetingSegmentChannel;
  speaker_label: string;
  text: string;
  confidence?: number | null;
}

export interface UpsertMeetingSegmentsRequest {
  segments: UpsertTranscriptSegmentItem[];
  replace?: boolean;
}

export interface MeetingSummary {
  id: string;
  org_id?: string;
  space_id: string;
  title: string;
  status: MeetingStatus;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string;
  participants?: string[];
  summary_md?: string;
  has_audio_blob?: boolean;
  audio_filename?: string | null;
  audio_mime_type?: string | null;
  audio_size_bytes?: number;
  audio_duration_ms?: number;
  consent_mode?: MeetingConsentMode | string;
  transcription_status?: MeetingProcessingStatus | string;
  summary_status?: MeetingProcessingStatus | string;
  calendar_event_id?: string | null;
  segment_count?: number;
  linked_uris?: string[];
  action_item_count?: number;
  open_action_count?: number;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface MeetingDetail {
  meeting: MeetingSummary;
  transcript_md: string;
  notes_md: string;
  action_items: MeetingActionItemSummary[];
  segments?: MeetingTranscriptSegmentDto[];
}

export interface CreateMeetingRequest {
  space_id: string;
  title: string;
  status?: MeetingStatus;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string;
  participants?: string[];
  summary_md?: string;
  transcript_md?: string;
  notes_md?: string;
  linked_uris?: string[];
  audio_duration_ms?: number;
  consent_mode?: MeetingConsentMode;
  transcription_status?: MeetingProcessingStatus;
  summary_status?: MeetingProcessingStatus;
  calendar_event_id?: string | null;
}

export interface UpdateMeetingRequest {
  title?: string;
  status?: MeetingStatus;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string;
  participants?: string[];
  summary_md?: string;
  transcript_md?: string;
  notes_md?: string;
  linked_uris?: string[];
  audio_duration_ms?: number;
  consent_mode?: MeetingConsentMode;
  transcription_status?: MeetingProcessingStatus;
  summary_status?: MeetingProcessingStatus;
  calendar_event_id?: string | null;
}

export interface RenameMeetingSpeakerRequest {
  from_label: string;
  to_label: string;
}

export interface GenerateMeetingMinutesRequest {
  template?: MeetingMinutesTemplate;
  create_action_items?: boolean;
  sync_memory?: boolean;
}

export interface GenerateMeetingMinutesResponse {
  detail: MeetingDetail;
  generation_mode: "llm" | "heuristic_fallback" | string;
  decisions: string[];
  created_action_items: MeetingActionItemSummary[];
  synced_memory_count: number;
}

export interface CreateMeetingActionItemRequest {
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority;
  linked_uri?: string | null;
}

export interface UpdateMeetingActionItemRequest {
  title?: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority;
  status?: MeetingActionStatus;
  linked_uri?: string | null;
}
