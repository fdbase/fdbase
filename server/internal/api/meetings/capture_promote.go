package meetings

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// --- Capture Sessions & Explicit Promotion Huma DTOs (ADR-0011 Step 2) ---

type CreateCaptureSessionBodyInput struct {
	Body struct {
		SpaceID       string         `json:"space_id,omitempty"`
		SpaceSlug     string         `json:"space_slug,omitempty"`
		DeviceID      string         `json:"device_id,omitempty"`
		SourceType    string         `json:"source_type" enum:"desktop_dual_track,mobile_ios,mobile_android,usb_watch,omi_ble,webhook"`
		ChannelLayout string         `json:"channel_layout,omitempty" enum:",mono,stereo,dual_track,dual_track_lr"`
		StartedAt     *time.Time     `json:"started_at,omitempty"`
		QualityScore  *float64       `json:"quality_score,omitempty"`
		Title         string                    `json:"title,omitempty"`
		CoverageGaps  []modmeetings.CoverageGap `json:"coverage_gaps,omitempty"`
		Metadata      map[string]any            `json:"metadata,omitempty"`
	}
}

type CaptureSessionOutput struct {
	Body modmeetings.CaptureSession
}

type CaptureSessionDetailOutput struct {
	Body modmeetings.CaptureSessionDetail
}

type AddCaptureSegmentBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		SeqNo            int            `json:"seq_no" minimum:"0"`
		StartMS          int64          `json:"start_ms" minimum:"0"`
		EndMS            int64          `json:"end_ms" minimum:"0"`
		SHA256           string         `json:"sha256" minLength:"64" maxLength:"64"`
		AudioFingerprint string         `json:"audio_fingerprint,omitempty"`
		VFSFileID        string         `json:"vfs_file_id,omitempty"`
		DurationMS       int64          `json:"duration_ms,omitempty" minimum:"0"`
		SizeBytes        int64          `json:"size_bytes,omitempty" minimum:"0"`
		TranscriptText   string         `json:"transcript_text,omitempty"`
		Speaker          string         `json:"speaker,omitempty"`
		Metadata         map[string]any `json:"metadata,omitempty"`
	}
}

type AudioSegmentOutput struct {
	Body modmeetings.AudioSegment
}

type FinalizeCaptureSessionBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		EndedAt          *time.Time     `json:"ended_at,omitempty"`
		AudioFingerprint string         `json:"audio_fingerprint,omitempty"`
		QualityScore     *float64       `json:"quality_score,omitempty"`
		TotalSegments    int            `json:"total_segments,omitempty" minimum:"0"`
		TotalDurationMS  int64          `json:"total_duration_ms,omitempty" minimum:"0"`
		Title            string         `json:"title,omitempty"`
		Summary          string         `json:"summary,omitempty"`
		TranscriptRaw    string         `json:"transcript_raw,omitempty"`
		ConsentMode      string         `json:"consent_mode,omitempty"`
		ConsentAck       *bool          `json:"consent_ack,omitempty"`
		RetentionPolicy  string         `json:"retention_policy,omitempty"`
		AutoTranscribe   *bool                     `json:"auto_transcribe,omitempty"`
		CoverageGaps     []modmeetings.CoverageGap `json:"coverage_gaps,omitempty"`
		Metadata         map[string]any            `json:"metadata,omitempty"`
	}
}

type FinalizeCaptureSessionOutput struct {
	Body modmeetings.FinalizeCaptureSessionResult
}

type PromoteMeetingBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		TargetSpaceID            string `json:"target_space_id,omitempty"`
		TargetSpaceSlug          string `json:"target_space_slug,omitempty"`
		StripRawAudio            bool   `json:"strip_raw_audio,omitempty"`
		RedactSpeakers           bool   `json:"redact_speakers,omitempty"`
		RedactPII                bool   `json:"redact_pii,omitempty"`
		IncludeVoiceprintMatches bool   `json:"include_voiceprint_matches,omitempty"`
		Note                     string `json:"note,omitempty"`
	}
}

type spaceByIDGetter interface {
	GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
}

func (h *Handler) resolveOrgSpace(ctx context.Context, spaceID, spaceSlug string) (storage.Space, error) {
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	if spaceID == "" && spaceSlug == "" {
		return storage.Space{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id or space_slug is required")
	}
	if h.Store == nil {
		return storage.Space{}, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "storage service unavailable")
	}
	orgID := httpx.CurrentOrgID(ctx)
	if spaceID != "" {
		var sp storage.Space
		var err error
		if getter, ok := h.Store.(spaceByIDGetter); ok {
			sp, err = getter.GetSpaceByID(ctx, spaceID)
			if err != nil {
				return storage.Space{}, httpx.MapErr(err)
			}
		} else {
			spaces, lErr := h.Store.ListSpaces(ctx)
			if lErr != nil {
				return storage.Space{}, httpx.MapErr(lErr)
			}
			found := false
			for _, candidate := range spaces {
				if candidate.ID == spaceID {
					sp = candidate
					found = true
					break
				}
			}
			if !found {
				return storage.Space{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
			}
		}
		if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
			return storage.Space{}, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "space not found")
		}
		if spaceSlug != "" && !strings.EqualFold(sp.Slug, spaceSlug) {
			return storage.Space{}, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "space_id and space_slug do not match")
		}
		return sp, nil
	}
	sp, err := h.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
	if err != nil {
		return storage.Space{}, httpx.MapErr(err)
	}
	return sp, nil
}

func (h *Handler) checkCaptureSessionAccess(ctx context.Context, sess *modmeetings.CaptureSessionDetail, perm string) error {
	if sess == nil {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "capture session not found")
	}
	if orgID := httpx.CurrentOrgID(ctx); orgID != "" && sess.OrgID != "" && sess.OrgID != orgID {
		return httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "capture session not found")
	}
	return httpx.CheckSpacePermission(ctx, h.Auth, sess.SpaceID, perm)
}

func (h *Handler) registerCaptureAndPromoteRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID:   "create-meetings-capture-session",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/capture-sessions",
		Summary:       "Start a cross-device audio capture session for L1/L2/L3 deduplication",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateCaptureSessionBodyInput) (*CaptureSessionOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		sp, err := h.resolveOrgSpace(ctx, in.Body.SpaceID, in.Body.SpaceSlug)
		if err != nil {
			return nil, err
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		cs, err := h.Meetings.CreateCaptureSession(ctx, modmeetings.CreateCaptureSessionInput{
			OrgID:         httpx.CurrentOrgID(ctx),
			SpaceID:       sp.ID,
			UserID:        httpx.CurrentUserID(ctx),
			DeviceID:      in.Body.DeviceID,
			SourceType:    in.Body.SourceType,
			ChannelLayout: in.Body.ChannelLayout,
			StartedAt:     in.Body.StartedAt,
			QualityScore:  in.Body.QualityScore,
			Title:         in.Body.Title,
			CoverageGaps:  in.Body.CoverageGaps,
			Metadata:      in.Body.Metadata,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &CaptureSessionOutput{Body: *cs}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "add-meetings-capture-segment",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/capture-sessions/{id}/segments",
		Summary:       "Register an audio segment under a capture session with L1 exact deduplication",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *AddCaptureSegmentBodyInput) (*AudioSegmentOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetCaptureSession(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCaptureSessionAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		seg, err := h.Meetings.AddCaptureSegment(ctx, modmeetings.AddCaptureSegmentInput{
			OrgID:            httpx.CurrentOrgID(ctx),
			SessionID:        existing.ID,
			SeqNo:            in.Body.SeqNo,
			StartMS:          in.Body.StartMS,
			EndMS:            in.Body.EndMS,
			SHA256:           in.Body.SHA256,
			AudioFingerprint: in.Body.AudioFingerprint,
			VFSFileID:        in.Body.VFSFileID,
			DurationMS:       in.Body.DurationMS,
			SizeBytes:        in.Body.SizeBytes,
			TranscriptText:   in.Body.TranscriptText,
			Speaker:          in.Body.Speaker,
			Metadata:         in.Body.Metadata,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AudioSegmentOutput{Body: *seg}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "finalize-meetings-capture-session",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/capture-sessions/{id}/finalize",
		Summary:     "Finalize a capture session, run L2/L3 cross-device deduplication, elect primary track, and enqueue ASR only for primary",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *FinalizeCaptureSessionBodyInput) (*FinalizeCaptureSessionOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetCaptureSession(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCaptureSessionAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Meetings.FinalizeCaptureSession(ctx, modmeetings.FinalizeCaptureSessionInput{
			OrgID:            httpx.CurrentOrgID(ctx),
			SessionID:        existing.ID,
			ActorUserID:      httpx.CurrentUserID(ctx),
			ActorRole:        currentUserRole(ctx),
			EndedAt:          in.Body.EndedAt,
			AudioFingerprint: in.Body.AudioFingerprint,
			QualityScore:     in.Body.QualityScore,
			TotalSegments:    in.Body.TotalSegments,
			TotalDurationMS:  in.Body.TotalDurationMS,
			Title:            in.Body.Title,
			Summary:          in.Body.Summary,
			TranscriptRaw:    in.Body.TranscriptRaw,
			ConsentMode:      in.Body.ConsentMode,
			ConsentAck:       in.Body.ConsentAck,
			RetentionPolicy:  in.Body.RetentionPolicy,
			AutoTranscribe:   in.Body.AutoTranscribe,
			CoverageGaps:     in.Body.CoverageGaps,
			Metadata:         in.Body.Metadata,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FinalizeCaptureSessionOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-meetings-capture-session",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/capture-sessions/{id}",
		Summary:     "Get a capture session with its dedup group status and ordered audio segments",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*CaptureSessionDetailOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		detail, err := h.Meetings.GetCaptureSession(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkCaptureSessionAccess(ctx, detail, auth.PermRead); err != nil {
			return nil, err
		}
		return &CaptureSessionDetailOutput{Body: *detail}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "promote-meeting",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/{id}/promote",
		Summary:       "Explicitly promote a meeting (e.g. from personal-* space) into a target space with optional audio stripping, speaker redaction, voiceprint gating, and immutable audit logging",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *PromoteMeetingBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		src, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, src, auth.PermRead); err != nil {
			return nil, err
		}
		targetSpace, err := h.resolveOrgSpace(ctx, in.Body.TargetSpaceID, in.Body.TargetSpaceSlug)
		if err != nil {
			return nil, err
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, targetSpace.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		promoted, err := h.Meetings.PromoteMeeting(ctx, modmeetings.PromoteMeetingInput{
			OrgID:                    httpx.CurrentOrgID(ctx),
			SourceMeetingID:          src.ID,
			TargetSpaceID:            targetSpace.ID,
			StripRawAudio:            in.Body.StripRawAudio,
			RedactSpeakers:           in.Body.RedactSpeakers,
			RedactPII:                in.Body.RedactPII,
			IncludeVoiceprintMatches: in.Body.IncludeVoiceprintMatches,
			Note:                     in.Body.Note,
			PromotedBy:               httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *promoted}, nil
	})
}
