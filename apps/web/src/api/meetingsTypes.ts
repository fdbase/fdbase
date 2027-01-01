import type { OrgId, SpaceId, UserId } from './types';

/* ==========================================================================
   Meetings & Action Items (T29 / V2)
   ========================================================================== */

export type MeetingId = string;
export type MeetingActionItemId = string;
export type MeetingStatus =
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'cancelled';
export type MeetingActionStatus =
  | 'open'
  | 'in_progress'
  | 'done'
  | 'cancelled';
export type MeetingActionPriority = 'low' | 'medium' | 'high';
export type MeetingConsentMode =
  | 'explicit_banner'
  | 'announced_notice'
  | 'local_private';
export type MeetingProcessingStatus =
  | 'idle'
  | 'processing'
  | 'completed'
  | 'failed';
export type MeetingMinutesTemplate =
  | 'general'
  | 'standup'
  | 'review'
  | 'interview'
  | 'one_on_one';

export interface MeetingTranscriptSegment {
  id: string;
  meeting_id: MeetingId;
  seq: number;
  start_ms: number;
  end_ms: number;
  channel: 'mic' | 'system' | 'dual_lr' | 'mixed' | string;
  speaker_label: string;
  text: string;
  confidence?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertMeetingSegmentItem {
  seq?: number;
  start_ms: number;
  end_ms: number;
  channel?: string;
  speaker_label?: string;
  text: string;
  confidence?: number | null;
}

export interface UpsertMeetingSegmentsRequest {
  segments: UpsertMeetingSegmentItem[];
  replace?: boolean;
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
  generation_mode: 'llm' | 'heuristic_fallback';
  decisions: string[];
  created_action_items: MeetingActionItemSummary[];
  synced_memory_count: number;
}

export interface ExtractMeetingActionsRequest {
  create?: boolean;
}

export interface ExtractMeetingActionsResponse {
  candidates: string[];
  created: MeetingActionItemSummary[];
}

export interface MeetingActionItemSummary {
  id: MeetingActionItemId;
  meeting_id: MeetingId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority: MeetingActionPriority;
  status: MeetingActionStatus;
  linked_uri?: string | null;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface MeetingSummary {
  id: MeetingId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  status: MeetingStatus;
  started_at?: string | null;
  ended_at?: string | null;
  location: string;
  participants: string[];
  summary_md: string;
  has_audio_blob: boolean;
  audio_filename?: string | null;
  audio_mime_type?: string | null;
  audio_size_bytes: number;
  audio_duration_ms?: number;
  consent_mode?: MeetingConsentMode;
  transcription_status?: MeetingProcessingStatus;
  summary_status?: MeetingProcessingStatus;
  calendar_event_id?: string | null;
  segment_count?: number;
  linked_uris: string[];
  action_item_count: number;
  open_action_count: number;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface MeetingDetail {
  meeting: MeetingSummary;
  transcript_md: string;
  notes_md: string;
  action_items: MeetingActionItemSummary[];
  segments?: MeetingTranscriptSegment[];
}

export interface CreateMeetingRequest {
  space_id: SpaceId;
  title: string;
  status?: MeetingStatus | null;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string | null;
  participants?: string[] | null;
  summary_md?: string | null;
  transcript_md?: string | null;
  notes_md?: string | null;
  linked_uris?: string[] | null;
  audio_duration_ms?: number | null;
  consent_mode?: MeetingConsentMode | null;
  transcription_status?: MeetingProcessingStatus | null;
  summary_status?: MeetingProcessingStatus | null;
  calendar_event_id?: string | null;
}

export interface UpdateMeetingRequest {
  title?: string | null;
  status?: MeetingStatus | null;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string | null;
  participants?: string[] | null;
  summary_md?: string | null;
  transcript_md?: string | null;
  notes_md?: string | null;
  linked_uris?: string[] | null;
  audio_duration_ms?: number | null;
  consent_mode?: MeetingConsentMode | null;
  transcription_status?: MeetingProcessingStatus | null;
  summary_status?: MeetingProcessingStatus | null;
  calendar_event_id?: string | null;
}

export interface CreateMeetingActionItemRequest {
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority | null;
  linked_uri?: string | null;
}

export interface UpdateMeetingActionItemRequest {
  title?: string | null;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority | null;
  status?: MeetingActionStatus | null;
  linked_uri?: string | null;
}
