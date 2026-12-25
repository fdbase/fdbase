package meetings

import (
	"context"
	"errors"
	"strings"
	"time"
)

var (
	// ErrInvalidInput indicates malformed or out-of-range request parameters.
	ErrInvalidInput = errors.New("meetings: invalid input")
	// ErrNotFound indicates a requested meeting, segment, attachment, or rule does not exist.
	ErrNotFound = errors.New("meetings: not found")
	// ErrDatabaseRequired indicates a database-backed operation was invoked with a nil pool.
	ErrDatabaseRequired = errors.New("meetings: database pool is required")
	// ErrPersonalIsolationRequired enforces that personal wearable/companion audio_ingest
	// traffic defaults strictly to personal-<username> spaces unless explicitly shared.
	ErrPersonalIsolationRequired = errors.New("meetings: personal device audio ingest must target a personal-* space unless explicitly authorized")
	// ErrVoiceprintForbidden enforces the BIPA/GDPR/PIPL compliance guardrail prohibiting
	// cross-meeting public biometric voiceprint databases.
	ErrVoiceprintForbidden = errors.New("meetings: cross-meeting biometric voiceprint database is disabled by compliance policy")
	// ErrRawPurged indicates raw audio/transcript media has been permanently purged under retention policy.
	ErrRawPurged = errors.New("meetings: raw audio has been purged under retention policy")
	// ErrEvidenceQuoteMismatch indicates submitted quote or millisecond bounds do not match the meeting transcript (anti-hallucination guardrail).
	ErrEvidenceQuoteMismatch = errors.New("meetings: submitted quote or timestamp range does not match ground-truth transcript")
	// ErrEvidenceRawBurned indicates evidence verification failed because raw transcript segments were purged under burn_24h/burn_7d retention.
	ErrEvidenceRawBurned = errors.New("meetings: raw transcript has been burned under retention policy and cannot verify millisecond evidence")
	// ErrApprovalBridgeUnavailable indicates L1 HITL approval is required but no approval bridge is wired.
	ErrApprovalBridgeUnavailable = errors.New("meetings: HITL approval bridge is not configured")
)

// Supported meeting ingestion sources.
const (
	SourceDesktopDualTrack = "desktop_dual_track"
	SourceUpload           = "upload"
	SourceIMImport         = "im_import"
	SourceAudioIngest      = "audio_ingest"
	SourceTencentMeeting   = "tencent_meeting"
	SourceExternalSync     = "external_sync"
)

// Supported meeting processing statuses.
const (
	StatusUploaded     = "uploaded"
	StatusTranscribing = "transcribing"
	StatusAnalyzing    = "analyzing"
	StatusReady        = "ready"
	StatusAudioOnly    = "audio_only"
	StatusFailed       = "failed"
)

// Built-in meeting summary scene templates.
const (
	TemplateGeneral   = "general"
	TemplateSales     = "sales"
	TemplateReview    = "review"
	TemplateInterview = "interview"
	TemplateWeekly    = "weekly"
)

// Supported transcript input formats.
const (
	FormatAuto     = "auto"
	FormatSRT      = "srt"
	FormatVTT      = "vtt"
	FormatJSON     = "json"
	FormatMarkdown = "markdown"
	FormatPlain    = "plain"
)

// Supported raw-audio/transcript retention policies.
const (
	RetentionKeep    = "keep"
	RetentionBurn24h = "burn_24h"
	RetentionBurn7d  = "burn_7d"
)

// Supported recording consent modes.
const (
	ConsentExplicitBanner  = "explicit_banner"
	ConsentAnnouncedNotice = "announced_notice"
	ConsentLocalPrivate    = "local_private"
	ConsentNone            = "none"
)

// Supported meeting_rules kinds.
const (
	RuleKindTemplate = "template"
	RuleKindRecipe   = "recipe"
)

// Supported meeting attachment kinds and parse statuses.
const (
	AttachmentKindDocument   = "document"
	AttachmentKindTranscript = "transcript"
	AttachmentKindSlides     = "slides"
	AttachmentKindNotes      = "notes"

	AttachmentParsePending  = "pending"
	AttachmentParseReady    = "ready"
	AttachmentParseFallback = "fallback"
	AttachmentParseFailed   = "failed"
)

// BuiltinTemplate describes a built-in meeting analysis scene template.
type BuiltinTemplate struct {
	Key        string   `json:"key"`
	NameZH     string   `json:"name_zh"`
	NameEN     string   `json:"name_en"`
	PromptZH   string   `json:"prompt_zh"`
	PromptEN   string   `json:"prompt_en"`
	SectionsZH []string `json:"sections_zh"`
	SectionsEN []string `json:"sections_en"`
}

// BuiltinTemplates returns the 5 canonical meeting analysis scene templates.
func BuiltinTemplates() []BuiltinTemplate {
	return []BuiltinTemplate{
		{
			Key:        TemplateGeneral,
			NameZH:     "标准结构化纪要",
			NameEN:     "Structured Co-Write",
			PromptZH:   "按通用高效会议复盘格式输出结构化纪要：核心结论、分章节要点、关键决策、风险与待确认、可执行行动项（带负责人/截止日/时间戳）。",
			PromptEN:   "Produce structured general meeting notes with key takeaways, timestamped chapters, decisions, risks, and concrete action items.",
			SectionsZH: []string{"核心讨论要点", "关键决策", "风险与待确认项", "行动项"},
			SectionsEN: []string{"Key Discussion Highlights", "Decisions", "Risks & Open Questions", "Action Items"},
		},
		{
			Key:        TemplateSales,
			NameZH:     "客户拜访与销售复盘",
			NameEN:     "Sales & Customer Discovery",
			PromptZH:   "聚焦客户需求与商机推进：客户背景与核心痛点、预算与决策链（BANT）、报价与异议处理、竞品动态、下一步推进计划与责任人。",
			PromptEN:   "Focus on customer discovery and deal progression: customer needs/pain points, budget & decision makers, pricing objections, competitive landscape, and next steps.",
			SectionsZH: []string{"客户需求与痛点", "报价与异议处理", "商机推进与下一步"},
			SectionsEN: []string{"Customer Needs & Pain Points", "Pricing & Objections", "Deal Next Steps"},
		},
		{
			Key:        TemplateReview,
			NameZH:     "需求与项目评审",
			NameEN:     "Product & Project Review",
			PromptZH:   "聚焦评审结论与范围锁定：评审目标与背景、方案共识与变更范围、技术/排期/资源风险、阻塞项与验收标准、后续排期行动项。",
			PromptEN:   "Focus on review alignment: scope decisions, architectural or schedule trade-offs, blockers and risks, acceptance criteria, and follow-up owners.",
			SectionsZH: []string{"评审范围与共识", "技术与排期风险", "阻塞项与后续排期"},
			SectionsEN: []string{"Scope & Alignment", "Technical & Schedule Risks", "Blockers & Follow-up"},
		},
		{
			Key:        TemplateInterview,
			NameZH:     "面试评估纪要",
			NameEN:     "Interview Evaluation",
			PromptZH:   "聚焦候选人客观评估：过往项目与核心亮点、专业能力与问题拆解表现、潜在短板与待核实项、综合录用建议与后续流程。",
			PromptEN:   "Focus on objective candidate assessment: background highlights, domain/problem-solving strengths, concerns/follow-up checks, and hiring recommendation.",
			SectionsZH: []string{"候选人亮点与项目经验", "专业能力评估", "待核实项与综合建议"},
			SectionsEN: []string{"Candidate Highlights", "Competency Assessment", "Concerns & Hiring Recommendation"},
		},
		{
			Key:        TemplateWeekly,
			NameZH:     "团队周会同步",
			NameEN:     "Team Weekly Sync",
			PromptZH:   "聚焦团队节奏与跨组协同：本周已完成里程碑、核心指标与进展、卡点与跨团队依赖、下周重点目标与负责人。",
			PromptEN:   "Focus on weekly execution cadence: completed milestones, key metrics & progress, blockers/dependencies, and next week priorities with owners.",
			SectionsZH: []string{"本周进展与成果", "卡点与跨组依赖", "下周重点计划"},
			SectionsEN: []string{"Progress & Wins", "Blockers & Dependencies", "Next Week Priorities"},
		},
	}
}

// LookupBuiltinTemplate resolves a built-in template key, defaulting to general when unknown.
func LookupBuiltinTemplate(key string) (BuiltinTemplate, bool) {
	norm := strings.ToLower(strings.TrimSpace(key))
	for _, t := range BuiltinTemplates() {
		if t.Key == norm {
			return t, true
		}
	}
	return BuiltinTemplates()[0], false
}

// IsValidTemplateKey reports whether key matches one of the 5 built-in scene templates.
func IsValidTemplateKey(key string) bool {
	_, ok := LookupBuiltinTemplate(key)
	return ok
}

// TranscriptSegment represents a single normalized utterance with millisecond precision.
type TranscriptSegment struct {
	ID           string `json:"id"`
	SpeakerID    string `json:"speaker_id,omitempty"`
	SpeakerName  string `json:"speaker_name,omitempty"`
	Speaker      string `json:"speaker,omitempty"`
	StartMS      int64  `json:"start_ms"`
	EndMS        int64  `json:"end_ms"`
	StartSec     int    `json:"start_sec"`
	EndSec       int    `json:"end_sec,omitempty"`
	Timestamp    string `json:"timestamp"` // Canonical HH:MM:SS
	Text         string `json:"text"`
	Edited       bool   `json:"edited,omitempty"`
	Bookmarked   bool   `json:"bookmarked,omitempty"`
	BookmarkNote string `json:"bookmark_note,omitempty"`
}

// SpeakerStat summarizes a single speaker's talk time, turns, and share within one meeting.
type SpeakerStat struct {
	SpeakerID  string  `json:"speaker_id"`
	Name       string  `json:"name"`
	DurationMS int64   `json:"duration_ms"`
	Ratio      float64 `json:"ratio"`
	Turns      int     `json:"turns"`
	WordCount  int     `json:"word_count"`
}

// Chapter represents an intelligent topic chapter with millisecond audio bounds.
type Chapter struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	StartMS   int64  `json:"start_ms"`
	EndMS     int64  `json:"end_ms"`
	Timestamp string `json:"timestamp,omitempty"`
}

// Keyword represents an extracted high-signal meeting keyword linked back to matching segments.
type Keyword struct {
	Term         string   `json:"term"`
	Count        int      `json:"count"`
	SegmentIDs   []string `json:"segment_ids"`
	TimestampsMS []int64  `json:"timestamps_ms,omitempty"`
}

// Attachment maps to the `meeting_attachments` table.
type Attachment struct {
	ID            string    `json:"id"`
	MeetingID     string    `json:"meeting_id"`
	OrgID         string    `json:"org_id,omitempty"`
	SpaceID       string    `json:"space_id,omitempty"`
	FileID        string    `json:"file_id,omitempty"`
	FileURI       string    `json:"file_uri,omitempty"`
	Filename      string    `json:"filename"`
	MimeType      string    `json:"mime_type"`
	SizeBytes     int64     `json:"size_bytes"`
	Kind          string    `json:"kind"`
	ParseStatus   string    `json:"parse_status"`
	ParseError    string    `json:"parse_error,omitempty"`
	ExtractedText string    `json:"extracted_text,omitempty"`
	CharCount     int       `json:"char_count"`
	CreatedBy     string    `json:"created_by,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
	UpdatedAt     time.Time `json:"updated_at"`
}

// ActionItemPushTarget records where a meeting action item has been pushed (business table or project).
type ActionItemPushTarget struct {
	TargetKind string `json:"target_kind"` // table | project
	TargetID   string `json:"target_id"`
	RecordID   string `json:"record_id,omitempty"`
	BatchID    string `json:"batch_id,omitempty"`
	LinkID     string `json:"link_id,omitempty"`
	PushedAt   string `json:"pushed_at,omitempty"`
}

// ParsedTranscript is the standardized output of ParseSRT / ParseVTT / ParseStructuredTranscript.
type ParsedTranscript struct {
	Format      string              `json:"format"`
	Markdown    string              `json:"markdown"`
	Segments    []TranscriptSegment `json:"segments"`
	DurationSec int                 `json:"duration_sec"`
	DurationMS  int64               `json:"duration_ms"`
	Speakers    []string            `json:"speakers"`
	Bookmarks   []TranscriptSegment `json:"bookmarks"`
}

// SummaryData holds structured JSON summary metadata stored in meetings.summary_json.
type SummaryData struct {
	Overview     string   `json:"overview,omitempty"`
	KeyPoints    []string `json:"key_points"`
	Decisions    []string `json:"decisions"`
	Risks        []string `json:"risks"`
	Speakers     []string `json:"speakers"`
	TemplateID   string   `json:"template_id,omitempty"`
	TemplateKey  string   `json:"template_key,omitempty"`
	TemplateName string   `json:"template_name,omitempty"`
	EnhancedAt   string   `json:"enhanced_at,omitempty"`
}

// ActionItem represents a concrete follow-up task extracted from a meeting with timestamp provenance.
type ActionItem struct {
	ID            string                 `json:"id"`
	Title         string                 `json:"title"`
	Owner         string                 `json:"owner,omitempty"`
	DueDate       string                 `json:"due_date,omitempty"`
	Priority      string                 `json:"priority,omitempty"` // high | medium | low
	Status        string                 `json:"status,omitempty"`   // open | done
	Timestamp     string                 `json:"timestamp,omitempty"`
	StartMS       int64                  `json:"start_ms,omitempty"`
	SourceURI     string                 `json:"source_uri,omitempty"`
	MeetingID     string                 `json:"meeting_id,omitempty"`
	MeetingTitle  string                 `json:"meeting_title,omitempty"`
	Confidence    float64                `json:"confidence,omitempty"`
	PushedTargets []ActionItemPushTarget `json:"pushed_targets,omitempty"`
}

// Meeting maps to the mod-meetings `meetings` table plus derived view fields.
type Meeting struct {
	ID               string              `json:"id"`
	OrgID            string              `json:"org_id"`
	SpaceID          string              `json:"space_id"`
	SpaceSlug        string              `json:"space_slug,omitempty"`
	Title            string              `json:"title"`
	Source           string              `json:"source"`
	Status           string              `json:"status"`
	ProgressPct      int                 `json:"progress_pct"`
	StageMessage     string              `json:"stage_message,omitempty"`
	ErrorMessage     string              `json:"error_message,omitempty"`
	ASRModel         string              `json:"asr_model,omitempty"`
	AudioFileID      string              `json:"audio_file_id,omitempty"`
	AudioFileURI     string              `json:"audio_file_uri,omitempty"`
	TargetTableURI   string              `json:"target_table_uri,omitempty"`
	AudioFilename    string              `json:"audio_filename,omitempty"`
	AudioMimeType    string              `json:"audio_mime_type,omitempty"`
	AudioSizeBytes   int64               `json:"audio_size_bytes,omitempty"`
	AudioURL         string              `json:"audio_url,omitempty"`
	TranscriptMDPath string              `json:"transcript_md_path,omitempty"`
	TranscriptMD     string              `json:"transcript_md"`
	UserNotesMD      string              `json:"user_notes_md"`
	EnhancedMD       string              `json:"enhanced_md"`
	SummaryJSON      SummaryData         `json:"summary_json"`
	ActionItems      []ActionItem        `json:"action_items"`
	Segments         []TranscriptSegment              `json:"segments"`
	RawSegments      []ASRPluginSegment               `json:"-"`
	SpeakerCentroids map[string][]float32             `json:"-"`
	SpeakerMatches   map[string]ASRPluginSpeakerMatch `json:"speaker_matches,omitempty"`
	Speakers         []SpeakerStat                    `json:"speakers"`
	Chapters         []Chapter           `json:"chapters"`
	Keywords         []Keyword           `json:"keywords"`
	Attachments      []Attachment        `json:"attachments"`
	TemplateKey      string              `json:"template_key,omitempty"`
	ProjectID        string              `json:"project_id,omitempty"`
	ConsentMode      string              `json:"consent_mode"`
	ConsentAckAt     *time.Time          `json:"consent_ack_at,omitempty"`
	RetentionPolicy  string              `json:"retention_policy"`
	PurgeRawAt       *time.Time          `json:"purge_raw_at,omitempty"`
	RawPurgedAt      *time.Time          `json:"raw_purged_at,omitempty"`
	DurationSec           int        `json:"duration_sec"`
	CreatedBy             string     `json:"created_by,omitempty"`
	PromotedFromMeetingID string     `json:"promoted_from_meeting_id,omitempty"`
	PromotedBy            string     `json:"promoted_by,omitempty"`
	PromotedAt            *time.Time `json:"promoted_at,omitempty"`
	CaptureSessionID      string     `json:"capture_session_id,omitempty"`
	SourceURI             string     `json:"source_uri,omitempty"`
	CreatedAt             time.Time  `json:"created_at"`
	UpdatedAt             time.Time  `json:"updated_at"`
}

// MeetingRule maps to the mod-meetings `meeting_rules` table (`template` or `recipe`).
type MeetingRule struct {
	ID             string    `json:"id"`
	OrgID          string    `json:"org_id"`
	SpaceID        string    `json:"space_id"`
	Kind           string    `json:"kind"` // template | recipe
	Name           string    `json:"name"`
	PromptTemplate string    `json:"prompt_template"`
	TargetTableID  string    `json:"target_table_id,omitempty"`
	TargetTableURI string    `json:"target_table_uri,omitempty"`
	AutoExtract    bool      `json:"auto_extract"`
	Enabled        bool      `json:"enabled"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// ASRStatus describes the resolved ASR backend availability for an organization.
type ASRStatus struct {
	Configured   bool   `json:"configured"`
	Source       string `json:"source"` // env | gateway | unconfigured
	Model        string `json:"model,omitempty"`
	ProviderName string `json:"provider_name,omitempty"`
	Hint         string `json:"hint,omitempty"`
}

// ASRResolver dynamically resolves an ASRClient for a given orgID (e.g. falling back to Model Gateway).
type ASRResolver func(ctx context.Context, orgID string) (ASRClient, ASRStatus, error)

// ListMeetingsFilter narrows ListMeetingsFiltered queries.
type ListMeetingsFilter struct {
	Query   string
	Status  string
	Speaker string
	Limit   int
	Offset  int
}

// IngestInput configures FDBase Audio & Context Ingest into a space.
type IngestInput struct {
	OrgID                        string     `json:"org_id,omitempty"`
	SpaceID                      string     `json:"space_id"`
	SpaceSlug                    string     `json:"space_slug,omitempty"`
	Title                        string     `json:"title"`
	Source                       string     `json:"source,omitempty"`
	Status                       string     `json:"status,omitempty"`
	ProgressPct                  *int       `json:"progress_pct,omitempty"`
	StageMessage                 string     `json:"stage_message,omitempty"`
	ErrorMessage                 string     `json:"error_message,omitempty"`
	ASRModel                     string     `json:"asr_model,omitempty"`
	AudioFileID                  string     `json:"audio_file_id,omitempty"`
	AudioFilename                string     `json:"audio_filename,omitempty"`
	AudioMimeType                string     `json:"audio_mime_type,omitempty"`
	AudioSizeBytes               int64      `json:"audio_size_bytes,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	TranscriptRaw                string     `json:"transcript_raw"`
	Format                       string     `json:"format,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
	TemplateKey                  string     `json:"template_key,omitempty"`
	ProjectID                    string     `json:"project_id,omitempty"`
	ConsentMode                  string     `json:"consent_mode,omitempty"`
	ConsentAck                   bool       `json:"consent_ack,omitempty"`
	ConsentAckAt                 *time.Time `json:"consent_ack_at,omitempty"`
	RetentionPolicy              string     `json:"retention_policy,omitempty"`
	DurationSec                  int        `json:"duration_sec,omitempty"`
	CreatedBy                    string     `json:"created_by,omitempty"`
	IsPersonalDevice             bool       `json:"is_personal_device,omitempty"`
	AllowSharedSpace             bool       `json:"allow_shared_space,omitempty"`
	EnableCrossMeetingVoiceprint bool       `json:"enable_cross_meeting_voiceprint,omitempty"`
	Now                          *time.Time `json:"-"`
}

// UpdateMeetingInput patches top-level metadata on an existing meeting.
type UpdateMeetingInput struct {
	Title           *string `json:"title,omitempty"`
	RetentionPolicy *string `json:"retention_policy,omitempty"`
	ProjectID       *string `json:"project_id,omitempty"`
	TemplateKey     *string `json:"template_key,omitempty"`
}

// RenameSpeakerInput renames one speaker globally or across selected segments within a meeting.
type RenameSpeakerInput struct {
	From       string   `json:"from"`
	To         string   `json:"to"`
	SegmentIDs []string `json:"segment_ids,omitempty"`
}

// UpdateSegmentInput edits text and/or speaker on a single transcript segment.
type UpdateSegmentInput struct {
	Text        *string `json:"text,omitempty"`
	SpeakerName *string `json:"speaker_name,omitempty"`
}

// EnhanceOptions controls template selection and attachment fusion during EnhanceMeetingWithOptions.
type EnhanceOptions struct {
	TemplateKey        string `json:"template_key,omitempty"`
	TemplateID         string `json:"template_id,omitempty"`
	RuleID             string `json:"rule_id,omitempty"`
	IncludeAttachments *bool  `json:"include_attachments,omitempty"`
}

// CreateActionItemInput adds a new action item to a meeting.
type CreateActionItemInput struct {
	Title     string `json:"title"`
	Owner     string `json:"owner,omitempty"`
	DueDate   string `json:"due_date,omitempty"`
	Priority  string `json:"priority,omitempty"`
	Timestamp string `json:"timestamp,omitempty"`
	StartMS   int64  `json:"start_ms,omitempty"`
}

// CreateAttachmentInput records a parsed meeting attachment in `meeting_attachments`.
type CreateAttachmentInput struct {
	MeetingID     string
	OrgID         string
	SpaceID       string
	FileID        string
	Filename      string
	MimeType      string
	SizeBytes     int64
	Kind          string
	ParseStatus   string
	ParseError    string
	ExtractedText string
	CreatedBy     string
}

// CreateRuleInput configures creation of a meeting template or cross-meeting recipe.
type CreateRuleInput struct {
	OrgID          string `json:"org_id,omitempty"`
	SpaceID        string `json:"space_id"`
	Kind           string `json:"kind"` // template | recipe
	Name           string `json:"name"`
	PromptTemplate string `json:"prompt_template"`
	TargetTableID  string `json:"target_table_id,omitempty"`
	AutoExtract    bool   `json:"auto_extract"`
	Enabled        *bool  `json:"enabled,omitempty"`
}

// CellProvenance mirrors table CellSource provenance for direct staging into tables batches/propose.
type CellProvenance struct {
	URI        string  `json:"uri,omitempty"`
	Anchor     string  `json:"anchor,omitempty"`
	Confidence float64 `json:"confidence,omitempty"`
}

// RecipeDiffRow represents a single staged diff row ready for multi-dimensional table batches/propose.
type RecipeDiffRow struct {
	MeetingID    string                    `json:"meeting_id"`
	MeetingTitle string                    `json:"meeting_title"`
	Action       string                    `json:"action"` // insert
	Data         map[string]any            `json:"data"`
	CellSources  map[string]CellProvenance `json:"cell_sources"`
}

// RecipeRunResult aggregates cross-meeting action items and table diff rows for HITL confirmation.
type RecipeRunResult struct {
	RecipeID      string          `json:"recipe_id,omitempty"`
	RecipeName    string          `json:"recipe_name"`
	TargetTableID string          `json:"target_table_id,omitempty"`
	MeetingIDs    []string        `json:"meeting_ids"`
	ActionItems   []ActionItem    `json:"action_items"`
	ProposedRows  []RecipeDiffRow `json:"proposed_rows"`
	SummaryMD     string          `json:"summary_md"`
}

// PurgeResult summarizes a PurgeExpiredRaw compliance sweep.
type PurgeResult struct {
	PurgedCount       int      `json:"purged_count"`
	PurgedMeetingIDs  []string `json:"purged_meeting_ids"`
	AudioFilesDeleted int      `json:"audio_files_deleted"`
}

// AudioDeleter is an optional callback invoked by PurgeExpiredRaw to delete stored raw audio files.
type AudioDeleter func(ctx context.Context, spaceID, audioFileID string) error

// EnhanceRequest carries all inputs needed to produce structured AI notes without modifying UserNotesMD.
type EnhanceRequest struct {
	Meeting            Meeting
	Template           *MeetingRule
	BuiltinTemplate    BuiltinTemplate
	TemplateKey        string
	Attachments        []Attachment
	IncludeAttachments bool
}

// EnhanceOutput holds structured AI/deterministic enhancement outputs.
type EnhanceOutput struct {
	EnhancedMD  string
	Summary     SummaryData
	Chapters    []Chapter
	Keywords    []Keyword
	ActionItems []ActionItem
	TemplateKey string
}

// Enhancer optionally plugs an external/local LLM into EnhanceMeeting.
// When nil, mod-meetings uses its built-in deterministic zero-API-Key structured enhancer.
type Enhancer interface {
	Enhance(ctx context.Context, req EnhanceRequest) (*EnhanceOutput, error)
}

// EnhancerFunc adapts an ordinary function into an Enhancer.
type EnhancerFunc func(ctx context.Context, req EnhanceRequest) (*EnhanceOutput, error)

// Enhance implements Enhancer.
func (fn EnhancerFunc) Enhance(ctx context.Context, req EnhanceRequest) (*EnhanceOutput, error) {
	return fn(ctx, req)
}

// UpdateActionItemInput patches a single action item inside meetings.action_items (e.g. toggling open/done).
type UpdateActionItemInput struct {
	Status   *string `json:"status,omitempty"`   // open | done
	Title    *string `json:"title,omitempty"`
	Owner    *string `json:"owner,omitempty"`
	DueDate  *string `json:"due_date,omitempty"`
	Priority *string `json:"priority,omitempty"` // high | medium | low
}

func normalizeSummaryData(s SummaryData) SummaryData {
	if s.KeyPoints == nil {
		s.KeyPoints = []string{}
	}
	if s.Decisions == nil {
		s.Decisions = []string{}
	}
	if s.Risks == nil {
		s.Risks = []string{}
	}
	if s.Speakers == nil {
		s.Speakers = []string{}
	}
	return s
}

func isValidSource(src string) bool {
	switch src {
	case SourceDesktopDualTrack, SourceUpload, SourceIMImport, SourceAudioIngest, SourceTencentMeeting, SourceExternalSync:
		return true
	default:
		return false
	}
}

func isValidStatus(st string) bool {
	switch st {
	case StatusUploaded, StatusTranscribing, StatusAnalyzing, StatusReady, StatusAudioOnly, StatusFailed:
		return true
	default:
		return false
	}
}

func isValidRetentionPolicy(p string) bool {
	switch p {
	case RetentionKeep, RetentionBurn24h, RetentionBurn7d:
		return true
	default:
		return false
	}
}

func isValidConsentMode(mode string) bool {
	switch mode {
	case ConsentExplicitBanner, ConsentAnnouncedNotice, ConsentLocalPrivate, ConsentNone:
		return true
	default:
		return false
	}
}

func isValidRuleKind(kind string) bool {
	return kind == RuleKindTemplate || kind == RuleKindRecipe
}

func isValidAttachmentKind(kind string) bool {
	switch kind {
	case AttachmentKindDocument, AttachmentKindTranscript, AttachmentKindSlides, AttachmentKindNotes:
		return true
	default:
		return false
	}
}

func isValidAttachmentParseStatus(st string) bool {
	switch st {
	case AttachmentParsePending, AttachmentParseReady, AttachmentParseFallback, AttachmentParseFailed:
		return true
	default:
		return false
	}
}
