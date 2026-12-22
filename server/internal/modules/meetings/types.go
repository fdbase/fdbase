package meetings

import (
	"context"
	"errors"
	"time"
)

var (
	// ErrInvalidInput indicates malformed or out-of-range request parameters.
	ErrInvalidInput = errors.New("meetings: invalid input")
	// ErrNotFound indicates a requested meeting or meeting_rule does not exist.
	ErrNotFound = errors.New("meetings: not found")
	// ErrDatabaseRequired indicates a database-backed operation was invoked with a nil pool.
	ErrDatabaseRequired = errors.New("meetings: database pool is required")
	// ErrPersonalIsolationRequired enforces that personal wearable/companion audio_ingest
	// traffic defaults strictly to personal-<username> spaces unless explicitly shared.
	ErrPersonalIsolationRequired = errors.New("meetings: personal device audio ingest must target a personal-* space unless explicitly authorized")
	// ErrVoiceprintForbidden enforces the BIPA/GDPR/PIPL compliance guardrail prohibiting
	// cross-meeting public biometric voiceprint databases.
	ErrVoiceprintForbidden = errors.New("meetings: cross-meeting biometric voiceprint database is disabled by compliance policy")
)

// Supported meeting ingestion sources.
const (
	SourceDesktopDualTrack = "desktop_dual_track"
	SourceUpload           = "upload"
	SourceIMImport         = "im_import"
	SourceAudioIngest      = "audio_ingest"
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

// TranscriptSegment represents a single normalized utterance or bookmark anchor.
type TranscriptSegment struct {
	StartSec     int    `json:"start_sec"`
	EndSec       int    `json:"end_sec,omitempty"`
	Timestamp    string `json:"timestamp"` // Canonical HH:MM:SS
	Speaker      string `json:"speaker,omitempty"`
	Text         string `json:"text"`
	Bookmarked   bool   `json:"bookmarked,omitempty"`
	BookmarkNote string `json:"bookmark_note,omitempty"`
}

// ParsedTranscript is the standardized output of ParseSRT / ParseVTT / ParseStructuredTranscript.
type ParsedTranscript struct {
	Format      string              `json:"format"`
	Markdown    string              `json:"markdown"`
	Segments    []TranscriptSegment `json:"segments"`
	DurationSec int                 `json:"duration_sec"`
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
	TemplateName string   `json:"template_name,omitempty"`
	EnhancedAt   string   `json:"enhanced_at,omitempty"`
}

// ActionItem represents a concrete follow-up task extracted from a meeting with timestamp provenance.
type ActionItem struct {
	ID           string  `json:"id"`
	Title        string  `json:"title"`
	Owner        string  `json:"owner,omitempty"`
	DueDate      string  `json:"due_date,omitempty"`
	Priority     string  `json:"priority,omitempty"` // high | medium | low
	Status       string  `json:"status,omitempty"`   // open | done
	Timestamp    string  `json:"timestamp,omitempty"`
	SourceURI    string  `json:"source_uri,omitempty"`
	MeetingID    string  `json:"meeting_id,omitempty"`
	MeetingTitle string  `json:"meeting_title,omitempty"`
	Confidence   float64 `json:"confidence,omitempty"`
}

// Meeting maps to the mod-meetings `meetings` table.
type Meeting struct {
	ID               string       `json:"id"`
	OrgID            string       `json:"org_id"`
	SpaceID          string       `json:"space_id"`
	SpaceSlug        string       `json:"space_slug,omitempty"`
	Title            string       `json:"title"`
	Source           string       `json:"source"`
	AudioFileID      string       `json:"audio_file_id,omitempty"`
	TranscriptMDPath string       `json:"transcript_md_path,omitempty"`
	TranscriptMD     string       `json:"transcript_md"`
	UserNotesMD      string       `json:"user_notes_md"`
	EnhancedMD       string       `json:"enhanced_md"`
	SummaryJSON      SummaryData  `json:"summary_json"`
	ActionItems      []ActionItem `json:"action_items"`
	ConsentMode      string       `json:"consent_mode"`
	ConsentAckAt     *time.Time   `json:"consent_ack_at,omitempty"`
	RetentionPolicy  string       `json:"retention_policy"`
	PurgeRawAt       *time.Time   `json:"purge_raw_at,omitempty"`
	RawPurgedAt      *time.Time   `json:"raw_purged_at,omitempty"`
	DurationSec      int          `json:"duration_sec"`
	CreatedBy        string       `json:"created_by,omitempty"`
	SourceURI        string       `json:"source_uri,omitempty"`
	CreatedAt        time.Time    `json:"created_at"`
	UpdatedAt        time.Time    `json:"updated_at"`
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
	AutoExtract    bool      `json:"auto_extract"`
	Enabled        bool      `json:"enabled"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// IngestInput configures FDBase Audio & Context Ingest into a space.
type IngestInput struct {
	OrgID                        string     `json:"org_id,omitempty"`
	SpaceID                      string     `json:"space_id"`
	SpaceSlug                    string     `json:"space_slug,omitempty"`
	Title                        string     `json:"title"`
	Source                       string     `json:"source,omitempty"`
	AudioFileID                  string     `json:"audio_file_id,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	TranscriptRaw                string     `json:"transcript_raw"`
	Format                       string     `json:"format,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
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

// EnhanceRequest carries all inputs needed to produce Granola-style enhanced notes without modifying UserNotesMD.
type EnhanceRequest struct {
	Meeting  Meeting
	Template *MeetingRule
}

// EnhanceOutput holds structured AI/deterministic enhancement outputs.
type EnhanceOutput struct {
	EnhancedMD  string
	Summary     SummaryData
	ActionItems []ActionItem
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
	case SourceDesktopDualTrack, SourceUpload, SourceIMImport, SourceAudioIngest:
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
