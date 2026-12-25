package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
)

const (
	// JobKindTranscribeMeeting is the canonical fdbase_jobs kind for persistent meeting ASR jobs.
	JobKindTranscribeMeeting = "meetings.transcribe"
)

// TranscribeJobPayload is persisted in PG17 `fdbase_jobs.payload` so worker restarts and retries
// dynamically re-verify Space ACL and re-issue a fresh short-lived scoped-ticket on every attempt.
type TranscribeJobPayload struct {
	MeetingID                    string   `json:"meeting_id"`
	OrgID                        string   `json:"org_id"`
	SpaceID                      string   `json:"space_id"`
	SpaceSlug                    string   `json:"space_slug"`
	AudioFileID                  string   `json:"audio_file_id"`
	Filename                     string   `json:"filename,omitempty"`
	MimeType                     string   `json:"mime_type,omitempty"`
	Language                     string   `json:"language,omitempty"`
	Prompt                       string   `json:"prompt,omitempty"`
	Hotwords                     []string `json:"hotwords,omitempty"`
	ChannelLayout                string   `json:"channel_layout,omitempty"`
	LocalUserName                string   `json:"local_user_name,omitempty"`
	SpeakersHint                 int      `json:"speakers_hint,omitempty"`
	TemplateKey                  string   `json:"template_key,omitempty"`
	AutoEnhance                  bool     `json:"auto_enhance,omitempty"`
	RequestedBy                  string   `json:"requested_by,omitempty"`
	RequestedRole                string   `json:"requested_role,omitempty"`
	EnableCrossMeetingVoiceprint bool     `json:"enable_cross_meeting_voiceprint,omitempty"`
	TicketTTLSeconds             int      `json:"ticket_ttl_seconds,omitempty"`
}

// EnqueueTranscriptionJob persists an asynchronous transcription job into PG17 `fdbase_jobs`
// (replacing legacy bare `go func()` goroutines and hardcoded 5-minute timeouts).
func (s *Service) EnqueueTranscriptionJob(ctx context.Context, payload TranscribeJobPayload) (*platformjobs.Job, error) {
	if s == nil {
		return nil, ErrDatabaseRequired
	}
	if strings.TrimSpace(payload.MeetingID) == "" {
		return nil, fmt.Errorf("%w: meeting_id is required for async transcription job", ErrInvalidInput)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("meetings: marshal transcribe job payload: %w", err)
	}

	input := platformjobs.JobInput{
		Queue:       platformjobs.QueueMeetingsTranscribe,
		Kind:        JobKindTranscribeMeeting,
		Payload:     raw,
		MaxAttempts: 5,
		DedupeKey:   fmt.Sprintf("meetings_transcribe:%s:%s", payload.MeetingID, payload.AudioFileID),
	}

	s.mu.RLock()
	jobPool := s.jobPool
	s.mu.RUnlock()

	if jobPool != nil {
		job, enqErr := jobPool.Enqueue(ctx, input)
		if errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
			return job, nil
		}
		return job, enqErr
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	job, enqErr := platformjobs.Enqueue(ctx, s.pool, input)
	if errors.Is(enqErr, platformjobs.ErrDuplicateJob) {
		return job, nil
	}
	return job, enqErr
}

// RegisterTranscriptionJobHandler binds `QueueMeetingsTranscribe` on the PG17 WorkerPool.
func (s *Service) RegisterTranscriptionJobHandler(jobPool *platformjobs.WorkerPool) {
	if s == nil || jobPool == nil {
		return
	}
	s.SetJobPool(jobPool)
	jobPool.RegisterQueue(platformjobs.QueueMeetingsTranscribe, func(jCtx context.Context, job *platformjobs.Job) error {
		var payload TranscribeJobPayload
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return fmt.Errorf("meetings_transcribe: invalid payload: %w", err)
		}
		err := s.ProcessTranscriptionJob(jCtx, payload)
		if err != nil && job.Attempt >= job.MaxAttempts {
			_ = s.UpdateTranscriptionState(jCtx, payload.MeetingID, StatusFailed, 0, "语音转写失败，可点击重试", err.Error())
		}
		return err
	})
}

// ProcessTranscriptionJob executes one attempt of a persisted meeting transcription job.
// On every attempt/retry, it re-verifies Space ACL via L2 ScopedFileTicketIssuer to mint a fresh
// short-lived read-only scoped-ticket for ext-local-asr (`fdbase.asr/v1`), or seamlessly falls
// back to OpenAICompatibleASRClient when no wire ASR plugin is active.
func (s *Service) ProcessTranscriptionJob(ctx context.Context, payload TranscribeJobPayload) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	m, err := s.GetMeeting(ctx, payload.MeetingID)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			return nil // meeting deleted before worker picked up job
		}
		return err
	}
	if m.RawPurgedAt != nil {
		return nil // raw audio already purged under retention policy
	}

	audioFileID := firstNonEmpty(payload.AudioFileID, m.AudioFileID)
	if audioFileID == "" {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "未找到会议音频文件", "missing audio_file_id")
		return nil
	}

	_ = s.UpdateTranscriptionState(ctx, m.ID, StatusTranscribing, 35, "正在语音转写中...", "")

	asrCtx, _ := s.BuildASRContextForMeeting(
		ctx,
		m.OrgID,
		m.SpaceID,
		m.SpaceSlug,
		payload.RequestedBy,
		payload.RequestedRole,
		m.CreatedAt,
		payload.Hotwords,
		payload.EnableCrossMeetingVoiceprint,
	)

	var hotwords []string
	var corrections []ASRPluginCorrectionRule
	var zhEntities []string
	var voiceprints []ASRPluginVoiceprintCandidate
	if asrCtx != nil {
		hotwords = asrCtx.Hotwords
		corrections = asrCtx.Corrections
		zhEntities = asrCtx.ChineseEntities
		voiceprints = asrCtx.Voiceprints
	} else {
		hotwords = payload.Hotwords
	}

	// Path 1: Standard fdbase.asr/v1 wire v2 plugin (e.g. ext-local-asr) with real-time dynamic scoped-ticket.
	if plugin := s.resolveASRPlugin(); plugin != nil {
		if pluginSlug, ok := plugin.Available(ctx); ok {
			issuer := s.resolveTicketIssuer()
			if issuer != nil {
				ticket, tErr := issuer.IssueScopedFileTicket(ctx, contracts.ScopedFileTicketRequest{
					OrgID:      m.OrgID,
					SpaceID:    m.SpaceID,
					SpaceSlug:  m.SpaceSlug,
					FileID:     audioFileID,
					PluginID:   pluginSlug,
					UserID:     payload.RequestedBy,
					UserRole:   payload.RequestedRole,
					Mode:       "read",
					TTLSeconds: payload.TicketTTLSeconds,
				})
				if tErr != nil {
					_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "音频权限校验或票据签发失败", tErr.Error())
					return tErr
				}
				layout := strings.TrimSpace(payload.ChannelLayout)
				if layout == "" {
					if m.Source == SourceDesktopDualTrack {
						layout = ChannelLayoutDualTrack
					} else {
						layout = DefaultChannelLayout
					}
				}
				pRes, pErr := plugin.Transcribe(ctx, ASRPluginTranscribeRequest{
					AudioTicketURL:       ticket.StreamURL,
					Filename:             firstNonEmpty(payload.Filename, m.AudioFilename, path.Base(ticket.RelPath)),
					MimeType:             firstNonEmpty(payload.MimeType, m.AudioMimeType, ticket.MimeType),
					Language:             payload.Language,
					ChannelLayout:        layout,
					LocalUserName:        payload.LocalUserName,
					Hotwords:             hotwords,
					Voiceprints:          voiceprints,
					VoiceprintCandidates: voiceprints,
					Corrections:          corrections,
					CorrectionRules:      corrections,
					ChineseEntities:      zhEntities,
					SpeakersHint:         payload.SpeakersHint,
				})
				if pErr != nil {
					_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "插件语音转写失败，等待重试", pErr.Error())
					return pErr
				}
				if payload.AutoEnhance {
					_ = s.UpdateTranscriptionState(ctx, m.ID, StatusAnalyzing, 80, "正在生成 AI 智能纪要...", "")
				}
				trRes := pluginTranscribeResultToTranscribeResult(pluginSlug, pRes)
				if _, aErr := s.ApplyTranscriptionResult(ctx, m.ID, trRes, payload.TemplateKey, payload.AutoEnhance); aErr != nil {
					_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "写入转写结果失败", aErr.Error())
					return aErr
				}
				return nil
			}
		}
	}

	// Path 2: 100% parity fallback to OpenAI Whisper-compatible ASRClient.
	asrClient, asrStatus := s.ResolveASR(ctx, m.OrgID)
	if !asrStatus.Configured || asrClient == nil {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusAudioOnly, 100, asrStatus.Hint, "")
		return nil
	}

	vfsReader := s.resolveVFSReader()
	if vfsReader == nil {
		err := fmt.Errorf("meetings: VFS file reader not configured for fallback ASR worker")
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "读取音频文件失败", err.Error())
		return err
	}
	relPath, ok := vfsReader.ResolveSpaceFilePathByID(ctx, m.SpaceID, audioFileID)
	if !ok {
		err := fmt.Errorf("%w: stored meeting audio file %s not found", ErrNotFound, audioFileID)
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "未找到已保存音频文件", err.Error())
		return nil
	}
	audioBytes, sf, readErr := vfsReader.ReadFile(ctx, m.SpaceSlug, relPath)
	if readErr != nil {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "读取音频文件失败", readErr.Error())
		return readErr
	}
	filename := firstNonEmpty(payload.Filename, m.AudioFilename, path.Base(relPath))
	mimeType := firstNonEmpty(payload.MimeType, m.AudioMimeType)
	if mimeType == "" && sf != nil {
		mimeType = sf.MimeType
	}

	res, tErr := asrClient.Transcribe(ctx, TranscribeRequest{
		Filename: filename,
		MimeType: mimeType,
		Audio:    audioBytes,
		Language: payload.Language,
		Prompt:   payload.Prompt,
		Hotwords: hotwords,
	})
	if tErr != nil {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "语音转写失败，可点击重试", tErr.Error())
		return tErr
	}
	if payload.AutoEnhance {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusAnalyzing, 80, "正在生成 AI 智能纪要...", "")
	}
	if _, aErr := s.ApplyTranscriptionResult(ctx, m.ID, res, payload.TemplateKey, payload.AutoEnhance); aErr != nil {
		_ = s.UpdateTranscriptionState(ctx, m.ID, StatusFailed, 0, "写入转写结果失败", aErr.Error())
		return aErr
	}
	return nil
}

func pluginTranscribeResultToTranscribeResult(pluginSlug string, p *ASRPluginTranscribeResult) *TranscribeResult {
	if p == nil {
		return nil
	}
	segs := pluginSegmentsToTranscriptSegments(p.Segments)
	durSec := int(p.DurationSec + 0.5)
	durMS := int64(p.DurationSec * 1000)
	if durMS <= 0 && len(segs) > 0 {
		durMS = segs[len(segs)-1].EndMS
		durSec = int((durMS + 500) / 1000)
	}
	model := pluginSlug
	if p.BackendMode != "" {
		model = pluginSlug + ":" + p.BackendMode
	}
	if model == "" {
		model = "ext-local-asr"
	}
	return &TranscribeResult{
		Text:             p.Text,
		Language:         p.Language,
		DurationSec:      durSec,
		DurationMS:       durMS,
		Segments:         segs,
		RawSegments:      p.RawSegments,
		SpeakerCentroids: p.SpeakerCentroids,
		SpeakerMatches:   p.SpeakerMatches,
		Model:            model,
	}
}

// HasActiveJobPool reports whether a running/configured PG17 WorkerPool is attached to Service.
func (s *Service) HasActiveJobPool() bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	jp := s.jobPool
	s.mu.RUnlock()
	return jp != nil
}

// WaitForMeetingJobTimeout is a helper constant for graceful background dispatch diagnostics.
const WaitForMeetingJobTimeout = 10 * time.Second
