// --- M5: Meetings Co-Writing Center (mod-meetings) ---

export type MeetingSource = "upload" | "im_import" | "audio_ingest" | "desktop_dual_track" | string;
export type MeetingRetentionPolicy = "keep" | "burn_24h" | "burn_7d";
export type MeetingTranscriptFormat = "srt" | "vtt" | "markdown" | "json" | "plain";
export type MeetingRuleKind = "template" | "recipe";
export type MeetingStatus =
  | "uploaded"
  | "transcribing"
  | "analyzing"
  | "ready"
  | "audio_only"
  | "failed"
  | string;
export type MeetingTemplateKey = "general" | "sales" | "review" | "interview" | "weekly" | string;
export type MeetingAttachmentKind = "document" | "transcript" | "slides" | "notes" | string;
export type MeetingAttachmentParseStatus = "pending" | "ready" | "fallback" | "failed" | string;

export interface MeetingSegment {
  id: string;
  speaker_id?: string;
  speaker_name?: string;
  speaker?: string;
  start_ms: number;
  end_ms: number;
  start_sec?: number;
  end_sec?: number;
  timestamp?: string;
  text: string;
  edited?: boolean;
  bookmarked?: boolean;
  bookmark_note?: string;
}

export interface MeetingSpeakerStat {
  speaker_id: string;
  name: string;
  duration_ms: number;
  ratio: number;
  turns: number;
  word_count?: number;
}

export interface MeetingChapter {
  id: string;
  title: string;
  summary: string;
  start_ms: number;
  end_ms: number;
  timestamp?: string;
}

export interface MeetingKeyword {
  term: string;
  count: number;
  segment_ids: string[];
  timestamps_ms?: number[];
}

export interface MeetingAttachment {
  id: string;
  meeting_id?: string;
  file_id?: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  kind: MeetingAttachmentKind;
  parse_status: MeetingAttachmentParseStatus;
  parse_error?: string;
  extracted_text?: string;
  char_count: number;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface MeetingActionItemPushTarget {
  target_kind: "table" | "project" | string;
  target_id: string;
  record_id?: string;
  batch_id?: string;
  link_id?: string;
  pushed_at?: string;
}

export interface MeetingActionItem {
  id?: string;
  title?: string;
  task?: string;
  owner?: string;
  assignee?: string;
  due?: string;
  due_date?: string;
  priority?: "high" | "medium" | "low" | string;
  timestamp?: string;
  start_ms?: number;
  source_uri?: string;
  meeting_id?: string;
  meeting_title?: string;
  confidence?: number;
  status?: string;
  pushed_targets?: MeetingActionItemPushTarget[];
}

export interface MeetingItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  title: string;
  source: MeetingSource;
  status?: MeetingStatus;
  progress_pct?: number;
  stage_message?: string;
  error_message?: string;
  asr_model?: string;
  audio_file_id?: string | null;
  audio_filename?: string;
  audio_mime_type?: string;
  audio_size_bytes?: number;
  audio_url?: string;
  transcript_md_path?: string;
  transcript_md?: string;
  user_notes_md: string;
  enhanced_md: string;
  summary_json?: Record<string, unknown>;
  action_items?: MeetingActionItem[];
  segments?: MeetingSegment[];
  speakers?: MeetingSpeakerStat[];
  chapters?: MeetingChapter[];
  keywords?: MeetingKeyword[];
  attachments?: MeetingAttachment[];
  template_key?: MeetingTemplateKey;
  project_id?: string | null;
  consent_mode?: string;
  consent_ack_at?: string | null;
  retention_policy: MeetingRetentionPolicy;
  purge_raw_at?: string | null;
  raw_purged_at?: string | null;
  duration_sec?: number;
  created_by?: string | null;
  source_uri?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMeetingRequest {
  title: string;
  source: MeetingSource;
  transcript_raw: string;
  format: MeetingTranscriptFormat;
  user_notes_md?: string;
  consent_ack: boolean;
  retention_policy: MeetingRetentionPolicy;
  template_key?: MeetingTemplateKey;
  project_id?: string;
}

export interface TranscribeMeetingAudioRequest {
  title: string;
  file?: File | Blob;
  filename?: string;
  audio_base64?: string;
  mime_type?: string;
  language?: string;
  prompt?: string;
  hotwords?: string[];
  user_notes_md?: string;
  source?: MeetingSource;
  consent_ack: boolean;
  retention_policy?: MeetingRetentionPolicy;
  template_key?: MeetingTemplateKey;
  auto_enhance?: boolean;
  async?: boolean;
}

export interface MeetingASRStatus {
  configured: boolean;
  source: "env" | "gateway" | "unconfigured" | string;
  model?: string;
  provider_name?: string;
  hint?: string;
}

export interface UpdateMeetingRequest {
  title?: string;
  retention_policy?: MeetingRetentionPolicy;
  project_id?: string | null;
  template_key?: MeetingTemplateKey;
}

export interface RetryMeetingTranscribeRequest {
  language?: string;
  prompt?: string;
  hotwords?: string[];
  async?: boolean;
  template_key?: MeetingTemplateKey;
  auto_enhance?: boolean;
}

export interface RenameMeetingSpeakerRequest {
  from: string;
  to: string;
  segment_ids?: string[];
}

export interface UpdateMeetingSegmentRequest {
  text?: string;
  speaker_name?: string;
}

export interface EnhanceMeetingOptions {
  template_key?: MeetingTemplateKey;
  template_id?: string;
  rule_id?: string;
  include_attachments?: boolean;
}

export interface CreateMeetingActionItemRequest {
  title: string;
  owner?: string;
  due_date?: string;
  priority?: "high" | "medium" | "low" | string;
  timestamp?: string;
  start_ms?: number;
}

export interface PushMeetingActionItemRequest {
  target_kind: "table" | "project";
  target_id: string;
}

export interface PushMeetingActionItemResponse {
  meeting: MeetingItem;
  target_kind: "table" | "project";
  target_id: string;
  record_id?: string;
  batch_id?: string;
  link_id?: string;
}

export interface MeetingRule {
  id: string;
  org_id?: string;
  space_id?: string;
  kind: MeetingRuleKind;
  name: string;
  prompt_template: string;
  target_table_id?: string | null;
  auto_extract?: boolean;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMeetingRuleRequest {
  kind: MeetingRuleKind;
  name: string;
  prompt_template: string;
  target_table_id?: string;
  auto_extract?: boolean;
  enabled?: boolean;
}
