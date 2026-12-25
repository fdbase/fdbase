package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Supported cross-device capture session source types and their canonical quality priority order.
const (
	CaptureSourceDesktopDualTrack = "desktop_dual_track"
	CaptureSourceMobileIOS        = "mobile_ios"
	CaptureSourceMobileAndroid    = "mobile_android"
	CaptureSourceUSBWatch         = "usb_watch"
	CaptureSourceOmiBLE           = "omi_ble"
	CaptureSourceWebhook          = "webhook"

	CaptureChannelMono        = "mono"
	CaptureChannelStereo      = "stereo"
	CaptureChannelDualTrack   = "dual_track"
	CaptureChannelDualTrackLR = "dual_track_lr"

	CaptureStatusRecording = "recording"
	CaptureStatusFinalized = "finalized"
	CaptureStatusMerged    = "merged"
	CaptureStatusCancelled = "cancelled"

	SegmentDedupUnique = "unique"
	SegmentDedupExact  = "dup_exact"

	DedupDecisionPrimary              = "primary"
	DedupDecisionSecondaryMerged      = "secondary_merged"
	DedupDecisionKeptSeparateLowSim   = "kept_separate_low_similarity"
	DedupDecisionKeptSeparateDiffNoFP = "kept_separate_diff_user_no_fingerprint"

	// L2/L3 cross-device deduplication thresholds locked in ADR-0011 Step 2.
	CaptureOverlapMinRatio     = 0.50
	CaptureOverlapMaxOffset    = 120 * time.Second
	CaptureDiffUserMinCosine   = 0.85
	CaptureSameUserSplitCosine = 0.35
)

// CaptureSourcePriority returns the deterministic source-quality rank used when selecting
// the primary track within an overlapping cross-device dedup group.
// Order: desktop_dual_track(100) > mobile_ios(80) = mobile_android(80) > usb_watch(70) > omi_ble(60) > webhook(50).
func CaptureSourcePriority(sourceType string) int {
	switch strings.ToLower(strings.TrimSpace(sourceType)) {
	case CaptureSourceDesktopDualTrack:
		return 100
	case CaptureSourceMobileIOS, CaptureSourceMobileAndroid:
		return 80
	case CaptureSourceUSBWatch:
		return 70
	case CaptureSourceOmiBLE:
		return 60
	case CaptureSourceWebhook:
		return 50
	default:
		return 0
	}
}

func isValidCaptureSourceType(src string) bool {
	return CaptureSourcePriority(src) > 0
}

func isValidCaptureChannelLayout(layout string) bool {
	switch strings.ToLower(strings.TrimSpace(layout)) {
	case CaptureChannelMono, CaptureChannelStereo, CaptureChannelDualTrack, CaptureChannelDualTrackLR:
		return true
	default:
		return false
	}
}

func mapCaptureSourceToMeetingSource(sourceType string) string {
	if strings.ToLower(strings.TrimSpace(sourceType)) == CaptureSourceDesktopDualTrack {
		return SourceDesktopDualTrack
	}
	return SourceAudioIngest
}

func normalizeSHA256Hex(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if len(s) != 64 {
		return "", fmt.Errorf("%w: sha256 must be 64 hex characters", ErrInvalidInput)
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return "", fmt.Errorf("%w: sha256 contains non-hex character", ErrInvalidInput)
		}
	}
	return s, nil
}

// TimeWindowsOverlap reports whether [aStart, aEnd] and [bStart, bEnd] overlap enough for L2 grouping:
// overlap ratio >= 50% (of the shorter duration) OR both start and end offsets <= 120s.
func TimeWindowsOverlap(aStart, aEnd, bStart, bEnd time.Time) bool {
	if aEnd.Before(aStart) {
		aEnd = aStart
	}
	if bEnd.Before(bStart) {
		bEnd = bStart
	}

	startDiff := aStart.Sub(bStart)
	if startDiff < 0 {
		startDiff = -startDiff
	}
	endDiff := aEnd.Sub(bEnd)
	if endDiff < 0 {
		endDiff = -endDiff
	}
	if startDiff <= CaptureOverlapMaxOffset && endDiff <= CaptureOverlapMaxOffset {
		return true
	}

	ovStart := aStart
	if bStart.After(ovStart) {
		ovStart = bStart
	}
	ovEnd := aEnd
	if bEnd.Before(ovEnd) {
		ovEnd = bEnd
	}
	overlap := ovEnd.Sub(ovStart)
	if overlap <= 0 {
		return false
	}

	durA := aEnd.Sub(aStart)
	durB := bEnd.Sub(bStart)
	minDur := durA
	if durB < minDur {
		minDur = durB
	}
	if minDur <= 0 {
		return false
	}
	return float64(overlap)/float64(minDur) >= CaptureOverlapMinRatio
}

// sessionOutranks returns true when candidate a outranks b for primary track selection:
// source priority -> quality_score -> earlier started_at -> earlier created_at -> lexicographical id.
func sessionOutranks(a, b CaptureSession) bool {
	pa := CaptureSourcePriority(a.SourceType)
	pb := CaptureSourcePriority(b.SourceType)
	if pa != pb {
		return pa > pb
	}
	if math.Abs(a.QualityScore-b.QualityScore) > 1e-9 {
		return a.QualityScore > b.QualityScore
	}
	if !a.StartedAt.Equal(b.StartedAt) {
		return a.StartedAt.Before(b.StartedAt)
	}
	if !a.CreatedAt.Equal(b.CreatedAt) {
		return a.CreatedAt.Before(b.CreatedAt)
	}
	return a.ID < b.ID
}

// CaptureSession maps to the `capture_sessions` table.
type CaptureSession struct {
	ID               string         `json:"id"`
	OrgID            string         `json:"org_id"`
	SpaceID          string         `json:"space_id"`
	SpaceSlug        string         `json:"space_slug,omitempty"`
	UserID           string         `json:"user_id,omitempty"`
	DeviceID         string         `json:"device_id"`
	SourceType       string         `json:"source_type"`
	ChannelLayout    string         `json:"channel_layout"`
	StartedAt        time.Time      `json:"started_at"`
	EndedAt          *time.Time     `json:"ended_at,omitempty"`
	Status           string         `json:"status"`
	MeetingID        string         `json:"meeting_id,omitempty"`
	DedupGroupID     string         `json:"dedup_group_id,omitempty"`
	PrimarySessionID string         `json:"primary_session_id,omitempty"`
	IsPrimary        bool           `json:"is_primary"`
	QualityScore     float64        `json:"quality_score"`
	CoverageGaps     []CoverageGap  `json:"coverage_gaps,omitempty"`
	Metadata         map[string]any `json:"metadata,omitempty"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
}

// AudioSegment maps to the `audio_segments` table.
type AudioSegment struct {
	ID                   string    `json:"id"`
	SessionID            string    `json:"session_id"`
	OrgID                string    `json:"org_id"`
	SeqNo                int       `json:"seq_no"`
	StartMS              int64     `json:"start_ms"`
	EndMS                int64     `json:"end_ms"`
	SHA256               string    `json:"sha256"`
	AudioFingerprint     string    `json:"audio_fingerprint,omitempty"`
	VFSFileID            string    `json:"vfs_file_id,omitempty"`
	DurationMS           int64     `json:"duration_ms"`
	SizeBytes            int64     `json:"size_bytes"`
	DedupStatus          string    `json:"dedup_status"`
	DuplicateOfSegmentID string    `json:"duplicate_of_segment_id,omitempty"`
	IsDuplicate          bool      `json:"is_duplicate"`
	CreatedAt            time.Time `json:"created_at"`
}

// CaptureSessionDetail returns a capture session together with its ordered segments.
type CaptureSessionDetail struct {
	CaptureSession
	Segments []AudioSegment `json:"segments"`
}

// FinalizeCaptureSessionResult returns the finalized session state and dedup/transcription decisions.
type FinalizeCaptureSessionResult struct {
	CaptureSession
	TranscriptionEnqueued bool     `json:"transcription_enqueued"`
	DedupDecision         string   `json:"dedup_decision"`
	FingerprintSimilarity *float64 `json:"fingerprint_similarity,omitempty"`
	MergedSessionIDs      []string `json:"merged_session_ids,omitempty"`
}

// CreateCaptureSessionInput configures creation of a new cross-device capture session.
type CreateCaptureSessionInput struct {
	OrgID         string
	SpaceID       string
	UserID        string
	DeviceID      string
	SourceType    string
	ChannelLayout string
	StartedAt     *time.Time
	QualityScore  *float64
	Title         string
	CoverageGaps  []CoverageGap
	Metadata      map[string]any
}

// AddCaptureSegmentInput registers one audio segment with L1 exact deduplication.
type AddCaptureSegmentInput struct {
	OrgID            string
	SessionID        string
	SeqNo            int
	StartMS          int64
	EndMS            int64
	SHA256           string
	AudioFingerprint string
	VFSFileID        string
	DurationMS       int64
	SizeBytes        int64
	TranscriptText   string
	Speaker          string
	Metadata         map[string]any
}

// FinalizeCaptureSessionInput closes a capture session and runs L2/L3 cross-device deduplication.
type FinalizeCaptureSessionInput struct {
	OrgID            string
	SessionID        string
	ActorUserID      string
	ActorRole        string
	EndedAt          *time.Time
	AudioFingerprint string
	QualityScore     *float64
	TotalSegments    int
	TotalDurationMS  int64
	Title            string
	Summary          string
	TranscriptRaw    string
	ConsentMode      string
	ConsentAck       *bool
	RetentionPolicy  string
	AutoTranscribe   *bool
	CoverageGaps     []CoverageGap
	Metadata         map[string]any
}

type segmentTranscriptEntry struct {
	SeqNo   int    `json:"seq_no"`
	StartMS int64  `json:"start_ms"`
	EndMS   int64  `json:"end_ms"`
	Speaker string `json:"speaker,omitempty"`
	Text    string `json:"text"`
}

const captureSessionSelectCols = `
	cs.id::text, cs.org_id::text, cs.space_id::text, sp.slug,
	cs.user_id::text, cs.device_id, cs.source_type, cs.channel_layout,
	cs.started_at, cs.ended_at, cs.status,
	cs.meeting_id::text, cs.dedup_group_id::text, cs.primary_session_id::text,
	cs.quality_score, COALESCE(cs.coverage_gaps, '[]'::jsonb), COALESCE(cs.metadata_json, '{}'::jsonb),
	cs.created_at, cs.updated_at
`

func scanCaptureSessionRow(row rowScanner) (CaptureSession, error) {
	var cs CaptureSession
	var userPtr, meetingPtr, groupPtr, primaryPtr *string
	var gapsRaw, metaRaw []byte
	if err := row.Scan(
		&cs.ID, &cs.OrgID, &cs.SpaceID, &cs.SpaceSlug,
		&userPtr, &cs.DeviceID, &cs.SourceType, &cs.ChannelLayout,
		&cs.StartedAt, &cs.EndedAt, &cs.Status,
		&meetingPtr, &groupPtr, &primaryPtr,
		&cs.QualityScore, &gapsRaw, &metaRaw,
		&cs.CreatedAt, &cs.UpdatedAt,
	); err != nil {
		return CaptureSession{}, err
	}
	if len(gapsRaw) > 0 {
		_ = json.Unmarshal(gapsRaw, &cs.CoverageGaps)
		cs.CoverageGaps = normalizeCoverageGaps(cs.CoverageGaps)
	}
	if userPtr != nil {
		cs.UserID = *userPtr
	}
	if meetingPtr != nil {
		cs.MeetingID = *meetingPtr
	}
	if groupPtr != nil {
		cs.DedupGroupID = *groupPtr
	}
	if primaryPtr != nil {
		cs.PrimarySessionID = *primaryPtr
	}
	cs.IsPrimary = cs.Status != CaptureStatusMerged && (cs.PrimarySessionID == "" || cs.PrimarySessionID == cs.ID)
	if len(metaRaw) > 0 {
		_ = json.Unmarshal(metaRaw, &cs.Metadata)
	}
	if cs.Metadata == nil {
		cs.Metadata = map[string]any{}
	}
	return cs, nil
}

const audioSegmentSelectCols = `
	id::text, session_id::text, org_id::text, seq_no,
	start_ms, end_ms, sha256, audio_fingerprint,
	vfs_file_id::text, duration_ms, size_bytes,
	dedup_status, duplicate_of_segment_id::text, created_at
`

func scanAudioSegmentRow(row rowScanner) (AudioSegment, error) {
	var seg AudioSegment
	var vfsPtr, dupPtr *string
	if err := row.Scan(
		&seg.ID, &seg.SessionID, &seg.OrgID, &seg.SeqNo,
		&seg.StartMS, &seg.EndMS, &seg.SHA256, &seg.AudioFingerprint,
		&vfsPtr, &seg.DurationMS, &seg.SizeBytes,
		&seg.DedupStatus, &dupPtr, &seg.CreatedAt,
	); err != nil {
		return AudioSegment{}, err
	}
	if vfsPtr != nil {
		seg.VFSFileID = *vfsPtr
	}
	if dupPtr != nil {
		seg.DuplicateOfSegmentID = *dupPtr
	}
	seg.IsDuplicate = seg.DedupStatus == SegmentDedupExact
	return seg, nil
}

// CreateCaptureSession starts a new cross-device audio capture session in a space.
func (s *Service) CreateCaptureSession(ctx context.Context, in CreateCaptureSessionInput) (*CaptureSession, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	spaceID := strings.TrimSpace(in.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, in.SpaceID)
	}
	sourceType := strings.ToLower(strings.TrimSpace(in.SourceType))
	if !isValidCaptureSourceType(sourceType) {
		return nil, fmt.Errorf("%w: unsupported source_type %q", ErrInvalidInput, in.SourceType)
	}
	channelLayout := strings.ToLower(strings.TrimSpace(in.ChannelLayout))
	if channelLayout == "" {
		if sourceType == CaptureSourceDesktopDualTrack {
			channelLayout = CaptureChannelDualTrackLR
		} else {
			channelLayout = CaptureChannelMono
		}
	}
	if !isValidCaptureChannelLayout(channelLayout) {
		return nil, fmt.Errorf("%w: unsupported channel_layout %q", ErrInvalidInput, in.ChannelLayout)
	}

	deviceID := strings.TrimSpace(in.DeviceID)
	if len(deviceID) > 256 {
		return nil, fmt.Errorf("%w: device_id exceeds 256 bytes", ErrInvalidInput)
	}

	qualityScore := 0.0
	if in.QualityScore != nil {
		if math.IsNaN(*in.QualityScore) || math.IsInf(*in.QualityScore, 0) || *in.QualityScore < 0 {
			return nil, fmt.Errorf("%w: quality_score must be a finite number >= 0", ErrInvalidInput)
		}
		qualityScore = *in.QualityScore
	}

	var dbOrgID, dbSpaceSlug string
	if err := s.pool.QueryRow(ctx, `
		SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid
	`, spaceID).Scan(&dbOrgID, &dbSpaceSlug); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
		}
		return nil, fmt.Errorf("meetings: lookup space %s: %w", spaceID, err)
	}
	if reqOrg := strings.TrimSpace(in.OrgID); reqOrg != "" && reqOrg != dbOrgID {
		return nil, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
	}

	var userArg any
	if uid := strings.TrimSpace(in.UserID); uid != "" {
		if _, err := uuid.Parse(uid); err != nil {
			return nil, fmt.Errorf("%w: invalid user_id %q", ErrInvalidInput, uid)
		}
		userArg = uid
	}

	now := time.Now().UTC()
	startedAt := now
	if in.StartedAt != nil && !in.StartedAt.IsZero() {
		startedAt = in.StartedAt.UTC()
	}

	meta := cloneMetadataMap(in.Metadata)
	if title := strings.TrimSpace(in.Title); title != "" {
		meta["title"] = title
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal capture session metadata: %w", err)
	}
	gapsBytes, err := json.Marshal(normalizeCoverageGaps(in.CoverageGaps))
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal capture session coverage_gaps: %w", err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO capture_sessions (
			org_id, space_id, user_id, device_id, source_type, channel_layout,
			started_at, status, quality_score, coverage_gaps, metadata_json, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, 'recording', $8, $12::jsonb, $9::jsonb, $10, $10
		)
		RETURNING
			id::text, org_id::text, space_id::text, $11::text,
			user_id::text, device_id, source_type, channel_layout,
			started_at, ended_at, status,
			meeting_id::text, dedup_group_id::text, primary_session_id::text,
			quality_score, COALESCE(coverage_gaps, '[]'::jsonb), COALESCE(metadata_json, '{}'::jsonb),
			created_at, updated_at
	`, dbOrgID, spaceID, userArg, deviceID, sourceType, channelLayout, startedAt, qualityScore, string(metaBytes), now, dbSpaceSlug, string(gapsBytes))

	cs, err := scanCaptureSessionRow(row)
	if err != nil {
		return nil, fmt.Errorf("meetings: insert capture session: %w", err)
	}
	return &cs, nil
}

// GetCaptureSession fetches a capture session and its ordered segments.
func (s *Service) GetCaptureSession(ctx context.Context, sessionID string) (*CaptureSessionDetail, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	sessionID = strings.TrimSpace(sessionID)
	if _, err := uuid.Parse(sessionID); err != nil {
		return nil, fmt.Errorf("%w: invalid capture session id %q", ErrInvalidInput, sessionID)
	}

	row := s.pool.QueryRow(ctx, `
		SELECT `+captureSessionSelectCols+`
		FROM capture_sessions cs
		JOIN spaces sp ON sp.id = cs.space_id
		WHERE cs.id = $1::uuid
	`, sessionID)
	cs, err := scanCaptureSessionRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: capture session %q", ErrNotFound, sessionID)
		}
		return nil, fmt.Errorf("meetings: get capture session: %w", err)
	}

	segs, err := s.listCaptureSegments(ctx, s.pool, cs.ID)
	if err != nil {
		return nil, err
	}
	return &CaptureSessionDetail{
		CaptureSession: cs,
		Segments:       segs,
	}, nil
}

type queryExecutor interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Service) listCaptureSegments(ctx context.Context, q queryExecutor, sessionID string) ([]AudioSegment, error) {
	rows, err := q.Query(ctx, `
		SELECT `+audioSegmentSelectCols+`
		FROM audio_segments
		WHERE session_id = $1::uuid
		ORDER BY seq_no ASC, created_at ASC
	`, sessionID)
	if err != nil {
		return nil, fmt.Errorf("meetings: list audio segments: %w", err)
	}
	defer rows.Close()

	out := make([]AudioSegment, 0)
	for rows.Next() {
		seg, err := scanAudioSegmentRow(rows)
		if err != nil {
			return nil, fmt.Errorf("meetings: scan audio segment: %w", err)
		}
		out = append(out, seg)
	}
	return out, rows.Err()
}

// AddCaptureSegment registers a segment under a capture session with L1 exact deduplication:
//   - Same (session_id, seq_no): idempotent return with dedup_status="dup_exact" and duplicate_of_segment_id.
//   - Same (org_id, space_id, sha256): marks dedup_status="dup_exact", clears vfs_file_id (no duplicate blob/enqueue),
//     and points duplicate_of_segment_id to the original unique segment.
func (s *Service) AddCaptureSegment(ctx context.Context, in AddCaptureSegmentInput) (*AudioSegment, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sessionID := strings.TrimSpace(in.SessionID)
	if _, err := uuid.Parse(sessionID); err != nil {
		return nil, fmt.Errorf("%w: invalid capture session id %q", ErrInvalidInput, in.SessionID)
	}
	if in.SeqNo < 0 {
		return nil, fmt.Errorf("%w: seq_no must be >= 0", ErrInvalidInput)
	}
	if in.StartMS < 0 || in.EndMS < in.StartMS {
		return nil, fmt.Errorf("%w: invalid segment time range [%d, %d]", ErrInvalidInput, in.StartMS, in.EndMS)
	}
	if in.SizeBytes < 0 {
		return nil, fmt.Errorf("%w: size_bytes must be >= 0", ErrInvalidInput)
	}
	shaHex, err := normalizeSHA256Hex(in.SHA256)
	if err != nil {
		return nil, err
	}

	fp := strings.TrimSpace(in.AudioFingerprint)
	if fp != "" {
		if err := ValidateEnv32V1(fp); err != nil {
			return nil, err
		}
	}

	var vfsFileArg any
	if vfid := strings.TrimSpace(in.VFSFileID); vfid != "" {
		if _, err := uuid.Parse(vfid); err != nil {
			return nil, fmt.Errorf("%w: invalid vfs_file_id %q", ErrInvalidInput, vfid)
		}
		vfsFileArg = vfid
	}

	durationMS := in.DurationMS
	if durationMS < 0 {
		return nil, fmt.Errorf("%w: duration_ms must be >= 0", ErrInvalidInput)
	}
	if durationMS == 0 && in.EndMS > in.StartMS {
		durationMS = in.EndMS - in.StartMS
	}

	detail, err := s.GetCaptureSession(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	if reqOrg := strings.TrimSpace(in.OrgID); reqOrg != "" && detail.OrgID != reqOrg {
		return nil, fmt.Errorf("%w: capture session %q", ErrNotFound, sessionID)
	}
	if detail.Status == CaptureStatusCancelled {
		return nil, fmt.Errorf("%w: capture session is cancelled", ErrInvalidInput)
	}

	// L1 Check 1: idempotent retry on the same (session_id, seq_no).
	if existing, ok, err := s.findSegmentBySessionSeq(ctx, sessionID, in.SeqNo); err != nil {
		return nil, err
	} else if ok {
		origID := existing.ID
		if existing.DuplicateOfSegmentID != "" {
			origID = existing.DuplicateOfSegmentID
		}
		existing.DedupStatus = SegmentDedupExact
		existing.DuplicateOfSegmentID = origID
		existing.IsDuplicate = true
		return &existing, nil
	}

	// L1 Check 2: exact SHA-256 match within the same (org_id, space_id).
	var existingUniqueID string
	err = s.pool.QueryRow(ctx, `
		SELECT seg.id::text
		FROM audio_segments seg
		JOIN capture_sessions cs ON cs.id = seg.session_id
		WHERE cs.org_id = $1::uuid
		  AND cs.space_id = $2::uuid
		  AND seg.sha256 = $3
		  AND seg.dedup_status = 'unique'
		ORDER BY seg.created_at ASC, seg.id ASC
		LIMIT 1
	`, detail.OrgID, detail.SpaceID, shaHex).Scan(&existingUniqueID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("meetings: lookup exact sha256 duplicate: %w", err)
	}

	dedupStatus := SegmentDedupUnique
	var dupOfArg any
	if existingUniqueID != "" {
		dedupStatus = SegmentDedupExact
		dupOfArg = existingUniqueID
		vfsFileArg = nil // Do not retain duplicate audio blob reference or enqueue duplicate ASR.
	}

	now := time.Now().UTC()
	row := s.pool.QueryRow(ctx, `
		INSERT INTO audio_segments (
			session_id, org_id, seq_no, start_ms, end_ms,
			sha256, audio_fingerprint, vfs_file_id,
			duration_ms, size_bytes, dedup_status, duplicate_of_segment_id, created_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5,
			$6, $7, $8::uuid,
			$9, $10, $11, $12::uuid, $13
		)
		ON CONFLICT (session_id, seq_no) DO NOTHING
		RETURNING `+audioSegmentSelectCols,
		detail.ID, detail.OrgID, in.SeqNo, in.StartMS, in.EndMS,
		shaHex, fp, vfsFileArg,
		durationMS, in.SizeBytes, dedupStatus, dupOfArg, now,
	)

	seg, err := scanAudioSegmentRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			// Concurrent retry hit unique constraint on (session_id, seq_no).
			if existing, ok, fErr := s.findSegmentBySessionSeq(ctx, sessionID, in.SeqNo); fErr == nil && ok {
				origID := existing.ID
				if existing.DuplicateOfSegmentID != "" {
					origID = existing.DuplicateOfSegmentID
				}
				existing.DedupStatus = SegmentDedupExact
				existing.DuplicateOfSegmentID = origID
				existing.IsDuplicate = true
				return &existing, nil
			}
		}
		return nil, fmt.Errorf("meetings: insert audio segment: %w", err)
	}

	// Preserve optional inline transcript segment hints (e.g. webhook/Omi real-time transcript segments)
	// on unique segments so FinalizeCaptureSession can materialize transcripts cleanly.
	if seg.DedupStatus == SegmentDedupUnique && strings.TrimSpace(in.TranscriptText) != "" {
		_ = s.appendSegmentTranscriptMetadata(ctx, detail.ID, segmentTranscriptEntry{
			SeqNo:   in.SeqNo,
			StartMS: in.StartMS,
			EndMS:   in.EndMS,
			Speaker: strings.TrimSpace(in.Speaker),
			Text:    strings.TrimSpace(in.TranscriptText),
		})
	}

	return &seg, nil
}

func (s *Service) findSegmentBySessionSeq(ctx context.Context, sessionID string, seqNo int) (AudioSegment, bool, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT `+audioSegmentSelectCols+`
		FROM audio_segments
		WHERE session_id = $1::uuid AND seq_no = $2
	`, sessionID, seqNo)
	seg, err := scanAudioSegmentRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AudioSegment{}, false, nil
		}
		return AudioSegment{}, false, fmt.Errorf("meetings: lookup segment by (session_id, seq_no): %w", err)
	}
	return seg, true, nil
}

func (s *Service) appendSegmentTranscriptMetadata(ctx context.Context, sessionID string, entry segmentTranscriptEntry) error {
	rawEntry, err := json.Marshal([]segmentTranscriptEntry{entry})
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE capture_sessions
		SET metadata_json = jsonb_set(
			COALESCE(metadata_json, '{}'::jsonb),
			'{segment_transcripts}',
			COALESCE(metadata_json->'segment_transcripts', '[]'::jsonb) || $2::jsonb,
			true
		),
		updated_at = $3
		WHERE id = $1::uuid
	`, sessionID, string(rawEntry), time.Now().UTC())
	return err
}

// FinalizeCaptureSession closes a capture session, executes L2 cross-device overlap grouping
// and L3 env32:v1 audio fingerprint verification, elects the primary track by source priority,
// and creates/links the meeting + enqueues ASR transcription ONLY for the primary track.
func (s *Service) FinalizeCaptureSession(ctx context.Context, in FinalizeCaptureSessionInput) (*FinalizeCaptureSessionResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sessionID := strings.TrimSpace(in.SessionID)
	if _, err := uuid.Parse(sessionID); err != nil {
		return nil, fmt.Errorf("%w: invalid capture session id %q", ErrInvalidInput, in.SessionID)
	}
	if fp := strings.TrimSpace(in.AudioFingerprint); fp != "" {
		if err := ValidateEnv32V1(fp); err != nil {
			return nil, err
		}
	}
	if in.QualityScore != nil {
		if math.IsNaN(*in.QualityScore) || math.IsInf(*in.QualityScore, 0) || *in.QualityScore < 0 {
			return nil, fmt.Errorf("%w: quality_score must be a finite number >= 0", ErrInvalidInput)
		}
	}

	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, fmt.Errorf("meetings: begin finalize capture session tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	row := tx.QueryRow(ctx, `
		SELECT `+captureSessionSelectCols+`
		FROM capture_sessions cs
		JOIN spaces sp ON sp.id = cs.space_id
		WHERE cs.id = $1::uuid
		FOR UPDATE OF cs
	`, sessionID)
	sess, err := scanCaptureSessionRow(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: capture session %q", ErrNotFound, sessionID)
		}
		return nil, fmt.Errorf("meetings: lock capture session: %w", err)
	}
	if reqOrg := strings.TrimSpace(in.OrgID); reqOrg != "" && sess.OrgID != reqOrg {
		return nil, fmt.Errorf("%w: capture session %q", ErrNotFound, sessionID)
	}
	if sess.Status == CaptureStatusCancelled {
		return nil, fmt.Errorf("%w: cannot finalize cancelled capture session", ErrInvalidInput)
	}

	// Idempotent re-finalize: already finalized or merged.
	if sess.Status == CaptureStatusFinalized || sess.Status == CaptureStatusMerged {
		decision := DedupDecisionPrimary
		if sess.Status == CaptureStatusMerged || !sess.IsPrimary {
			decision = DedupDecisionSecondaryMerged
		}
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		return &FinalizeCaptureSessionResult{
			CaptureSession:        sess,
			TranscriptionEnqueued: false,
			DedupDecision:         decision,
		}, nil
	}

	// Serialize concurrent finalizations inside the same (org_id, space_id) so L2/L3 dedup is race-free.
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fdbase_capture:"+sess.OrgID+":"+sess.SpaceID); err != nil {
		return nil, fmt.Errorf("meetings: acquire capture dedup lock: %w", err)
	}

	segs, err := s.listCaptureSegments(ctx, tx, sess.ID)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	endedAt := resolveSessionEndedAt(sess.StartedAt, in.EndedAt, in.TotalDurationMS, segs, now)
	if endedAt.Before(sess.StartedAt) {
		return nil, fmt.Errorf("%w: ended_at must be >= started_at", ErrInvalidInput)
	}
	sess.EndedAt = &endedAt

	if in.QualityScore != nil {
		sess.QualityScore = *in.QualityScore
	}

	meta := cloneMetadataMap(sess.Metadata)
	for k, v := range in.Metadata {
		meta[k] = v
	}
	if title := strings.TrimSpace(in.Title); title != "" {
		meta["title"] = title
	}
	if summary := strings.TrimSpace(in.Summary); summary != "" {
		meta["summary"] = summary
	}
	if fp := strings.TrimSpace(in.AudioFingerprint); fp != "" {
		meta["audio_fingerprint"] = fp
	}
	if in.TotalSegments > 0 {
		meta["total_segments"] = in.TotalSegments
	}
	if in.TotalDurationMS > 0 {
		meta["total_duration_ms"] = in.TotalDurationMS
	}
	sess.Metadata = meta
	if len(in.CoverageGaps) > 0 {
		mergedGaps := append(append([]CoverageGap(nil), sess.CoverageGaps...), in.CoverageGaps...)
		sess.CoverageGaps = normalizeCoverageGaps(mergedGaps)
	}
	gapsBytes, err := json.Marshal(normalizeCoverageGaps(sess.CoverageGaps))
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal finalize coverage_gaps: %w", err)
	}

	sessFP := extractSessionFingerprint(sess.Metadata, segs)

	// Load overlapping finalized/merged candidates within the same (org_id, space_id).
	windowStart := sess.StartedAt.Add(-CaptureOverlapMaxOffset)
	windowEnd := endedAt.Add(CaptureOverlapMaxOffset)
	candRows, err := tx.Query(ctx, `
		SELECT `+captureSessionSelectCols+`
		FROM capture_sessions cs
		JOIN spaces sp ON sp.id = cs.space_id
		WHERE cs.org_id = $1::uuid
		  AND cs.space_id = $2::uuid
		  AND cs.id != $3::uuid
		  AND cs.status IN ('finalized', 'merged')
		  AND cs.ended_at IS NOT NULL
		  AND cs.started_at <= $4
		  AND cs.ended_at >= $5
		ORDER BY cs.started_at ASC, cs.id ASC
	`, sess.OrgID, sess.SpaceID, sess.ID, windowEnd, windowStart)
	if err != nil {
		return nil, fmt.Errorf("meetings: query overlapping capture sessions: %w", err)
	}
	var candidates []CaptureSession
	for candRows.Next() {
		c, err := scanCaptureSessionRow(candRows)
		if err != nil {
			candRows.Close()
			return nil, fmt.Errorf("meetings: scan candidate capture session: %w", err)
		}
		candidates = append(candidates, c)
	}
	candRows.Close()
	if err := candRows.Err(); err != nil {
		return nil, err
	}

	// Group candidates by dedup_group_id and pick each group's current primary representative.
	groupPrimary := make(map[string]CaptureSession)
	groupMembers := make(map[string][]CaptureSession)
	for _, c := range candidates {
		gid := c.DedupGroupID
		if gid == "" {
			gid = c.ID
		}
		groupMembers[gid] = append(groupMembers[gid], c)
		prev, ok := groupPrimary[gid]
		if !ok || c.IsPrimary || (!prev.IsPrimary && sessionOutranks(c, prev)) {
			groupPrimary[gid] = c
		}
	}

	var matchedGroupID string
	var matchedPrimary CaptureSession
	var matchedSim *float64
	var bestSim float64 = -1
	rejectionReason := ""
	var rejectionSim *float64

	// Deterministic iteration over groups.
	groupIDs := make([]string, 0, len(groupMembers))
	for gid := range groupMembers {
		groupIDs = append(groupIDs, gid)
	}
	sort.Strings(groupIDs)

	for _, gid := range groupIDs {
		primary := groupPrimary[gid]
		// Check whether sess overlaps with the primary or any member in the group.
		overlaps := false
		var matchTarget CaptureSession
		for _, member := range groupMembers[gid] {
			if member.EndedAt != nil && TimeWindowsOverlap(sess.StartedAt, endedAt, member.StartedAt, *member.EndedAt) {
				overlaps = true
				matchTarget = member
				if member.ID == primary.ID {
					break
				}
			}
		}
		if !overlaps {
			continue
		}

		// Evaluate L3 audio fingerprint rule against the matched candidate / group primary.
		sameUser := sess.UserID != "" && matchTarget.UserID != "" && sess.UserID == matchTarget.UserID
		candSegs, err := s.listCaptureSegments(ctx, tx, matchTarget.ID)
		if err != nil {
			return nil, err
		}
		candFP := extractSessionFingerprint(matchTarget.Metadata, candSegs)
		if candFP == "" && matchTarget.ID != primary.ID {
			if pSegs, pErr := s.listCaptureSegments(ctx, tx, primary.ID); pErr == nil {
				candFP = extractSessionFingerprint(primary.Metadata, pSegs)
			}
		}

		hasBothFP := sessFP != "" && candFP != ""
		var simVal float64
		if hasBothFP {
			simVal, _ = Env32V1CosineSimilarity(sessFP, candFP)
		}

		if !sameUser {
			if !hasBothFP {
				if rejectionReason == "" {
					rejectionReason = DedupDecisionKeptSeparateDiffNoFP
				}
				continue
			}
			if simVal < CaptureDiffUserMinCosine {
				rejectionReason = DedupDecisionKeptSeparateLowSim
				v := simVal
				rejectionSim = &v
				continue
			}
		} else if hasBothFP && simVal < CaptureSameUserSplitCosine {
			rejectionReason = DedupDecisionKeptSeparateLowSim
			v := simVal
			rejectionSim = &v
			continue
		}

		// Candidate passes L2 + L3! Select the strongest matching group.
		score := simVal
		if !hasBothFP {
			score = 0.5
		}
		if matchedGroupID == "" || score > bestSim || (math.Abs(score-bestSim) < 1e-9 && sessionOutranks(primary, matchedPrimary)) {
			matchedGroupID = gid
			matchedPrimary = primary
			bestSim = score
			if hasBothFP {
				v := simVal
				matchedSim = &v
			} else {
				matchedSim = nil
			}
		}
	}

	metaBytes, err := json.Marshal(sess.Metadata)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal capture session metadata: %w", err)
	}

	var (
		dedupDecision    string
		mergedIDs        []string
		shouldTranscribe bool
		primaryAudioID   = firstUniqueSegmentVFSFileID(segs)
		transcriptRaw    = resolveCaptureTranscriptRaw(in.TranscriptRaw, sess.Metadata)
		meetingTitle     = resolveCaptureMeetingTitle(in.Title, sess.Metadata, sess.StartedAt)
		durationSec      = int(math.Round(endedAt.Sub(sess.StartedAt).Seconds()))
	)
	if durationSec < 0 {
		durationSec = 0
	}

	if matchedGroupID != "" {
		// L2+L3 merge into matchedGroupID.
		sess.DedupGroupID = matchedGroupID
		for _, m := range groupMembers[matchedGroupID] {
			mergedIDs = append(mergedIDs, m.ID)
		}

		if sessionOutranks(sess, matchedPrimary) {
			// New session has higher source quality priority (or tie-break) -> promote to group primary!
			sess.PrimarySessionID = sess.ID
			sess.Status = CaptureStatusFinalized
			sess.IsPrimary = true
			sess.MeetingID = matchedPrimary.MeetingID
			dedupDecision = DedupDecisionPrimary

			if _, err := tx.Exec(ctx, `
				UPDATE capture_sessions
				SET ended_at = $2,
				    status = 'finalized',
				    meeting_id = $3::uuid,
				    dedup_group_id = $4::uuid,
				    primary_session_id = $1::uuid,
				    quality_score = $5,
				    coverage_gaps = $8::jsonb,
				    metadata_json = $6::jsonb,
				    updated_at = $7
				WHERE id = $1::uuid
			`, sess.ID, endedAt, nullableUUIDArg(sess.MeetingID), matchedGroupID, sess.QualityScore, string(metaBytes), now, string(gapsBytes)); err != nil {
				return nil, fmt.Errorf("meetings: promote capture session to primary: %w", err)
			}

			// Demote previous primary and re-point all other group members to the new primary.
			if _, err := tx.Exec(ctx, `
				UPDATE capture_sessions
				SET status = 'merged',
				    primary_session_id = $1::uuid,
				    updated_at = $3
				WHERE dedup_group_id = $2::uuid
				  AND id != $1::uuid
			`, sess.ID, matchedGroupID, now); err != nil {
				return nil, fmt.Errorf("meetings: demote previous primary capture session: %w", err)
			}

			// Re-point group meeting to the new higher-priority primary session & audio file if available.
			if sess.MeetingID != "" {
				var audioArg, audioURIArg any
				if primaryAudioID != "" {
					audioArg = primaryAudioID
					audioURIArg = CanonicalFileURI(primaryAudioID)
				}
				if _, err := tx.Exec(ctx, `
					UPDATE meetings
					SET capture_session_id = $2::uuid,
					    source = $3,
					    audio_file_id = COALESCE($4::uuid, audio_file_id),
					    audio_file_uri = COALESCE($5, audio_file_uri),
					    updated_at = $6
					WHERE id = $1::uuid
				`, sess.MeetingID, sess.ID, mapCaptureSourceToMeetingSource(sess.SourceType), audioArg, audioURIArg, now); err != nil {
					return nil, fmt.Errorf("meetings: re-point meeting to new primary capture session: %w", err)
				}
			}

			shouldTranscribe = primaryAudioID != "" && (in.AutoTranscribe == nil || *in.AutoTranscribe)
		} else {
			// Existing primary outranks this session -> mark as secondary merged; do NOT create meeting or enqueue ASR.
			sess.PrimarySessionID = matchedPrimary.ID
			sess.Status = CaptureStatusMerged
			sess.IsPrimary = false
			sess.MeetingID = matchedPrimary.MeetingID
			dedupDecision = DedupDecisionSecondaryMerged

			if _, err := tx.Exec(ctx, `
				UPDATE capture_sessions
				SET ended_at = $2,
				    status = 'merged',
				    meeting_id = $3::uuid,
				    dedup_group_id = $4::uuid,
				    primary_session_id = $5::uuid,
				    quality_score = $6,
				    coverage_gaps = $9::jsonb,
				    metadata_json = $7::jsonb,
				    updated_at = $8
				WHERE id = $1::uuid
			`, sess.ID, endedAt, nullableUUIDArg(sess.MeetingID), matchedGroupID, matchedPrimary.ID, sess.QualityScore, string(metaBytes), now, string(gapsBytes)); err != nil {
				return nil, fmt.Errorf("meetings: mark capture session merged: %w", err)
			}
			shouldTranscribe = false
		}
	} else {
		// Independent primary session -> create a new dedup group and linked meeting record.
		newGroupID := uuid.NewString()
		sess.DedupGroupID = newGroupID
		sess.PrimarySessionID = sess.ID
		sess.Status = CaptureStatusFinalized
		sess.IsPrimary = true
		if rejectionReason != "" {
			dedupDecision = rejectionReason
			matchedSim = rejectionSim
		} else {
			dedupDecision = DedupDecisionPrimary
		}

		meetingID, err := s.createMeetingForCaptureTx(ctx, tx, sess, meetingTitle, transcriptRaw, primaryAudioID, durationSec, in, now)
		if err != nil {
			return nil, err
		}
		sess.MeetingID = meetingID

		if _, err := tx.Exec(ctx, `
			UPDATE capture_sessions
			SET ended_at = $2,
			    status = 'finalized',
			    meeting_id = $3::uuid,
			    dedup_group_id = $4::uuid,
			    primary_session_id = $1::uuid,
			    quality_score = $5,
			    coverage_gaps = $8::jsonb,
			    metadata_json = $6::jsonb,
			    updated_at = $7
			WHERE id = $1::uuid
		`, sess.ID, endedAt, meetingID, newGroupID, sess.QualityScore, string(metaBytes), now, string(gapsBytes)); err != nil {
			return nil, fmt.Errorf("meetings: finalize primary capture session: %w", err)
		}

		shouldTranscribe = primaryAudioID != "" && strings.TrimSpace(transcriptRaw) == "" && (in.AutoTranscribe == nil || *in.AutoTranscribe)
	}

	sess.UpdatedAt = now
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("meetings: commit finalize capture session: %w", err)
	}

	enqueued := false
	if shouldTranscribe && sess.MeetingID != "" && primaryAudioID != "" {
		_, enqErr := s.EnqueueTranscriptionJob(ctx, TranscribeJobPayload{
			MeetingID:     sess.MeetingID,
			OrgID:         sess.OrgID,
			SpaceID:       sess.SpaceID,
			SpaceSlug:     sess.SpaceSlug,
			AudioFileID:   primaryAudioID,
			ChannelLayout: sess.ChannelLayout,
			RequestedBy:   firstNonEmpty(in.ActorUserID, sess.UserID),
			RequestedRole: in.ActorRole,
		})
		if enqErr == nil {
			enqueued = true
		}
	}

	return &FinalizeCaptureSessionResult{
		CaptureSession:        sess,
		TranscriptionEnqueued: enqueued,
		DedupDecision:         dedupDecision,
		FingerprintSimilarity: matchedSim,
		MergedSessionIDs:      mergedIDs,
	}, nil
}

func (s *Service) createMeetingForCaptureTx(
	ctx context.Context,
	tx pgx.Tx,
	sess CaptureSession,
	title, transcriptRaw, primaryAudioID string,
	durationSec int,
	in FinalizeCaptureSessionInput,
	now time.Time,
) (string, error) {
	consentMode := strings.TrimSpace(in.ConsentMode)
	if consentMode == "" {
		consentMode = ConsentExplicitBanner
	}
	if !isValidConsentMode(consentMode) {
		return "", fmt.Errorf("%w: unsupported consent_mode %q", ErrInvalidInput, consentMode)
	}
	retention := strings.TrimSpace(in.RetentionPolicy)
	if retention == "" {
		retention = RetentionKeep
	}
	if !isValidRetentionPolicy(retention) {
		return "", fmt.Errorf("%w: unsupported retention_policy %q", ErrInvalidInput, retention)
	}
	consentAck := true
	if in.ConsentAck != nil {
		consentAck = *in.ConsentAck
	}
	if !consentAck {
		return "", ErrConsentRequired
	}

	parsed, err := ParseTranscript(transcriptRaw, FormatAuto)
	if err != nil {
		return "", err
	}
	if durationSec <= 0 && parsed.DurationSec > 0 {
		durationSec = parsed.DurationSec
	}

	status := StatusAudioOnly
	progressPct := 100
	stageMsg := "录制完成"
	if strings.TrimSpace(parsed.Markdown) != "" {
		status = StatusReady
		stageMsg = "转写完成"
	} else if primaryAudioID != "" {
		status = StatusUploaded
		progressPct = 20
		stageMsg = "音频已就绪，等待转写"
	}

	segments := normalizeSegments(parsed.Segments)
	chapters := buildDeterministicChapters(segments, title, isChineseText(title+" "+parsed.Markdown))
	keywords := extractKeywordsFromSegments(segments, 12)
	summary := normalizeSummaryData(SummaryData{
		Overview:    strings.TrimSpace(in.Summary),
		Speakers:    parsed.Speakers,
		TemplateKey: TemplateGeneral,
	})
	summaryJSON, _ := json.Marshal(summary)
	segmentsJSON, _ := json.Marshal(segments)
	chaptersJSON, _ := json.Marshal(chapters)
	keywordsJSON, _ := json.Marshal(keywords)
	tokenSrc := BuildMeetingSearchTokenSource(title, "", "", parsed.Markdown)
	purgeRawAt := ComputePurgeRawAt(retention, now)

	var audioArg, audioURIArg any
	if primaryAudioID != "" {
		audioArg = primaryAudioID
		audioURIArg = CanonicalFileURI(primaryAudioID)
	}
	createdBy := firstNonEmpty(in.ActorUserID, sess.UserID)

	var meetingID string
	err = tx.QueryRow(ctx, `
		INSERT INTO meetings (
			org_id, space_id, title, source,
			status, progress_pct, stage_message, error_message, asr_model,
			audio_file_id, audio_file_uri, audio_filename, audio_mime_type, audio_size_bytes,
			transcript_md_path, transcript_md, user_notes_md, enhanced_md,
			summary_json, action_items, segments_json, chapters_json, keywords_json,
			raw_segments_json, speaker_centroids_json, speaker_matches_json, search_tokens,
			template_key, consent_mode, consent_ack_at, retention_policy, purge_raw_at,
			duration_sec, created_by, capture_session_id, created_at, updated_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5, $6, $7, '', '',
			$8::uuid, $9, '', '', 0,
			'', $10, '', '',
			$11::jsonb, '[]'::jsonb, $12::jsonb, $13::jsonb, $14::jsonb,
			'[]'::jsonb, '{}'::jsonb, '{}'::jsonb, to_tsvector('simple', $15),
			$16, $17, $18, $19, $20,
			$21, $22::uuid, $23::uuid, $24, $24
		)
		RETURNING id::text
	`,
		sess.OrgID, sess.SpaceID, title, mapCaptureSourceToMeetingSource(sess.SourceType),
		status, progressPct, stageMsg,
		audioArg, audioURIArg,
		parsed.Markdown,
		string(summaryJSON), string(segmentsJSON), string(chaptersJSON), string(keywordsJSON),
		tokenSrc,
		TemplateGeneral, consentMode, now, retention, purgeRawAt,
		durationSec, nullableUUIDArg(createdBy), sess.ID, now,
	).Scan(&meetingID)
	if err != nil {
		return "", fmt.Errorf("meetings: create meeting for capture session: %w", err)
	}
	return meetingID, nil
}

func resolveSessionEndedAt(startedAt time.Time, explicit *time.Time, totalDurationMS int64, segs []AudioSegment, now time.Time) time.Time {
	if explicit != nil && !explicit.IsZero() {
		return explicit.UTC()
	}
	if totalDurationMS > 0 {
		return startedAt.Add(time.Duration(totalDurationMS) * time.Millisecond)
	}
	var maxEndMS int64
	for _, seg := range segs {
		if seg.EndMS > maxEndMS {
			maxEndMS = seg.EndMS
		}
	}
	if maxEndMS > 0 {
		return startedAt.Add(time.Duration(maxEndMS) * time.Millisecond)
	}
	if now.After(startedAt) {
		return now
	}
	return startedAt
}

func extractSessionFingerprint(meta map[string]any, segs []AudioSegment) string {
	if meta != nil {
		if raw, ok := meta["audio_fingerprint"].(string); ok && strings.TrimSpace(raw) != "" {
			if ValidateEnv32V1(strings.TrimSpace(raw)) == nil {
				return strings.TrimSpace(raw)
			}
		}
	}
	fps := make([]string, 0, len(segs))
	for _, seg := range segs {
		if fp := strings.TrimSpace(seg.AudioFingerprint); fp != "" {
			fps = append(fps, fp)
		}
	}
	return CombineEnv32V1Fingerprints(fps)
}

func firstUniqueSegmentVFSFileID(segs []AudioSegment) string {
	for _, seg := range segs {
		if seg.DedupStatus == SegmentDedupUnique && strings.TrimSpace(seg.VFSFileID) != "" {
			return strings.TrimSpace(seg.VFSFileID)
		}
	}
	return ""
}

func resolveCaptureMeetingTitle(explicit string, meta map[string]any, startedAt time.Time) string {
	if t := strings.TrimSpace(explicit); t != "" {
		return t
	}
	if meta != nil {
		if t, ok := meta["title"].(string); ok && strings.TrimSpace(t) != "" {
			return strings.TrimSpace(t)
		}
	}
	return "Capture Session " + startedAt.UTC().Format("2006-01-02 15:04")
}

func resolveCaptureTranscriptRaw(explicit string, meta map[string]any) string {
	if t := strings.TrimSpace(explicit); t != "" {
		return t
	}
	if meta == nil {
		return ""
	}
	rawEntries, ok := meta["segment_transcripts"]
	if !ok || rawEntries == nil {
		return ""
	}
	b, err := json.Marshal(rawEntries)
	if err != nil {
		return ""
	}
	var entries []segmentTranscriptEntry
	if err := json.Unmarshal(b, &entries); err != nil || len(entries) == 0 {
		return ""
	}
	sort.SliceStable(entries, func(i, j int) bool {
		if entries[i].StartMS != entries[j].StartMS {
			return entries[i].StartMS < entries[j].StartMS
		}
		return entries[i].SeqNo < entries[j].SeqNo
	})
	var sb strings.Builder
	for _, e := range entries {
		if strings.TrimSpace(e.Text) == "" {
			continue
		}
		ts := FormatTimestamp(int(e.StartMS / 1000))
		if e.Speaker != "" {
			fmt.Fprintf(&sb, "[%s] %s: %s\n", ts, e.Speaker, e.Text)
		} else {
			fmt.Fprintf(&sb, "[%s] %s\n", ts, e.Text)
		}
	}
	return strings.TrimSpace(sb.String())
}

func cloneMetadataMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func nullableUUIDArg(raw string) any {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	if _, err := uuid.Parse(s); err != nil {
		return nil
	}
	return s
}
