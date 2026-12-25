package meetings

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path"
	"strings"
	"time"
	"unicode"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modmeetings "github.com/fdbase/fdbase/server/internal/modules/meetings"
)

// --- Request / Response DTOs for Meetings v2 ---

type MeetingASRStatusOutput struct {
	Body modmeetings.ASRStatus
}

type MeetingASRTestResult struct {
	OK           bool   `json:"ok"`
	Configured   bool   `json:"configured"`
	Source       string `json:"source"`
	ProviderName string `json:"provider_name,omitempty"`
	Model        string `json:"model,omitempty"`
	LatencyMS    int64  `json:"latency_ms"`
	TextPreview  string `json:"text_preview,omitempty"`
	Error        string `json:"error,omitempty"`
	Hint         string `json:"hint,omitempty"`
}

type MeetingASRTestOutput struct {
	Body MeetingASRTestResult
}

// buildSilentWAVBytes constructs a minimal valid 0.3s 16kHz 16-bit mono PCM WAV in memory
// for non-destructive ASR endpoint connectivity verification (zero external deps, CGO_ENABLED=0).
func buildSilentWAVBytes() []byte {
	const (
		sampleRate    = 16000
		numChannels   = 1
		bitsPerSample = 16
		durationMs    = 300
	)
	numSamples := sampleRate * durationMs / 1000
	dataSize := numSamples * numChannels * (bitsPerSample / 8)
	byteRate := sampleRate * numChannels * (bitsPerSample / 8)
	blockAlign := numChannels * (bitsPerSample / 8)
	buf := make([]byte, 44+dataSize)

	copy(buf[0:4], "RIFF")
	binary.LittleEndian.PutUint32(buf[4:8], uint32(36+dataSize))
	copy(buf[8:12], "WAVE")
	copy(buf[12:16], "fmt ")
	binary.LittleEndian.PutUint32(buf[16:20], 16) // PCM subchunk size
	binary.LittleEndian.PutUint16(buf[20:22], 1)  // AudioFormat = PCM
	binary.LittleEndian.PutUint16(buf[22:24], uint16(numChannels))
	binary.LittleEndian.PutUint32(buf[24:28], uint32(sampleRate))
	binary.LittleEndian.PutUint32(buf[28:32], uint32(byteRate))
	binary.LittleEndian.PutUint16(buf[32:34], uint16(blockAlign))
	binary.LittleEndian.PutUint16(buf[34:36], uint16(bitsPerSample))
	copy(buf[36:40], "data")
	binary.LittleEndian.PutUint32(buf[40:44], uint32(dataSize))
	return buf
}

type UpdateMeetingBodyInput struct {
	ID   string `path:"id"`
	Body modmeetings.UpdateMeetingInput
}

type RetryMeetingTranscribeBodyInput struct {
	ID   string `path:"id"`
	Body struct {
		Language    string   `json:"language,omitempty"`
		Prompt      string   `json:"prompt,omitempty"`
		Hotwords    []string `json:"hotwords,omitempty"`
		Async       bool     `json:"async,omitempty"`
		TemplateKey string   `json:"template_key,omitempty"`
		AutoEnhance bool     `json:"auto_enhance,omitempty"`
	}
}

type ListMeetingSpeakersOutput struct {
	Body struct {
		Items []modmeetings.SpeakerStat `json:"items"`
	}
}

type RenameMeetingSpeakerBodyInput struct {
	ID   string `path:"id"`
	Body modmeetings.RenameSpeakerInput
}

type UpdateMeetingSegmentBodyInput struct {
	ID    string `path:"id"`
	SegID string `path:"seg_id"`
	Body  modmeetings.UpdateSegmentInput
}

type CreateMeetingActionItemBodyInput struct {
	ID   string `path:"id"`
	Body modmeetings.CreateActionItemInput
}

type DeleteMeetingActionItemPathInput struct {
	ID     string `path:"id"`
	ItemID string `path:"item_id"`
}

type PushMeetingActionItemBodyInput struct {
	ID     string `path:"id"`
	ItemID string `path:"item_id"`
	Body   struct {
		TargetKind string `json:"target_kind" enum:"table,project"`
		TargetID   string `json:"target_id" minLength:"1"`
	}
}

type PushMeetingActionItemOutput struct {
	Body struct {
		Meeting    modmeetings.Meeting `json:"meeting"`
		TargetKind string              `json:"target_kind"`
		TargetID   string              `json:"target_id"`
		RecordID   string              `json:"record_id,omitempty"`
		BatchID    string              `json:"batch_id,omitempty"`
		LinkID     string              `json:"link_id,omitempty"`
	}
}

type ListMeetingAttachmentsOutput struct {
	Body struct {
		Items []modmeetings.Attachment `json:"items"`
	}
}

type DeleteMeetingAttachmentPathInput struct {
	ID    string `path:"id"`
	AttID string `path:"att_id"`
}

func (h *Handler) registerMeetingV2Routes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-meeting-asr-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/asr/status",
		Summary:     "Inspect whether an ASR transcription backend (env or Model Gateway) is configured for the current organization",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*MeetingASRStatusOutput, error) {
		if h.Meetings == nil {
			return &MeetingASRStatusOutput{
				Body: modmeetings.ASRStatus{
					Configured: false,
					Source:     "unconfigured",
					Hint:       "meetings module unavailable",
				},
			}, nil
		}
		status := h.Meetings.ResolveASRStatus(ctx, httpx.CurrentOrgID(ctx))
		return &MeetingASRStatusOutput{Body: status}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-meeting-asr",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/asr/test",
		Summary:     "Run a real non-destructive ASR endpoint connectivity probe using a 0.3s silent WAV sample (owner/admin only)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*MeetingASRTestOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		started := time.Now()
		if h.Meetings == nil {
			return &MeetingASRTestOutput{
				Body: MeetingASRTestResult{
					OK:         false,
					Configured: false,
					Source:     "unconfigured",
					LatencyMS:  time.Since(started).Milliseconds(),
					Error:      "meetings module unavailable",
				},
			}, nil
		}
		asrClient, status := h.Meetings.ResolveASR(ctx, httpx.CurrentOrgID(ctx))
		out := MeetingASRTestResult{
			Configured:   status.Configured,
			Source:       status.Source,
			ProviderName: status.ProviderName,
			Model:        status.Model,
			Hint:         status.Hint,
		}
		if !status.Configured || asrClient == nil {
			out.OK = false
			out.LatencyMS = time.Since(started).Milliseconds()
			out.Error = status.Hint
			if out.Error == "" {
				out.Error = "ASR backend is not configured"
			}
			return &MeetingASRTestOutput{Body: out}, nil
		}

		testCtx, cancel := context.WithTimeout(ctx, 12*time.Second)
		defer cancel()
		res, err := asrClient.Transcribe(testCtx, modmeetings.TranscribeRequest{
			Filename: "fdbase-asr-probe.wav",
			MimeType: "audio/wav",
			Audio:    buildSilentWAVBytes(),
		})
		out.LatencyMS = time.Since(started).Milliseconds()
		if err != nil {
			out.OK = false
			out.Error = err.Error()
			return &MeetingASRTestOutput{Body: out}, nil
		}
		out.OK = true
		preview := strings.TrimSpace(res.Text)
		if len(preview) > 120 {
			preview = preview[:120] + "..."
		}
		out.TextPreview = preview
		return &MeetingASRTestOutput{Body: out}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}",
		Summary:     "Update mutable meeting metadata (title, retention policy, project_id, template_key)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.UpdateMeeting(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-meeting",
		Method:      http.MethodDelete,
		Path:        "/api/v1/meetings/{id}",
		Summary:     "Delete a meeting, its search chunks, and stored media",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Meetings.DeleteMeeting(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "retry-meeting-transcribe",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/transcribe",
		Summary:     "Trigger or retry ASR transcription on a meeting's persisted audio file (sync or async)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *RetryMeetingTranscribeBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if existing.RawPurgedAt != nil {
			return nil, httpx.MapErr(modmeetings.ErrRawPurged)
		}
		if strings.TrimSpace(existing.AudioFileID) == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "meeting has no uploaded audio file to transcribe")
		}
		if h.KBVFS == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "kb vfs service unavailable")
		}

		asrStatus := h.Meetings.ResolveASRStatus(ctx, existing.OrgID)
		if !asrStatus.Configured {
			_ = h.Meetings.UpdateTranscriptionState(ctx, existing.ID, modmeetings.StatusAudioOnly, 100, asrStatus.Hint, "")
			refreshed, _ := h.Meetings.GetMeeting(ctx, existing.ID)
			if refreshed != nil {
				return &MeetingOutput{Body: *refreshed}, nil
			}
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", asrStatus.Hint)
		}

		if in.Body.Async {
			_ = h.Meetings.UpdateTranscriptionState(ctx, existing.ID, modmeetings.StatusTranscribing, 35, "正在语音转写中...", "")
			if _, enqErr := h.Meetings.EnqueueTranscriptionJob(ctx, modmeetings.TranscribeJobPayload{
				MeetingID:     existing.ID,
				OrgID:         existing.OrgID,
				SpaceID:       existing.SpaceID,
				SpaceSlug:     existing.SpaceSlug,
				AudioFileID:   existing.AudioFileID,
				Filename:      existing.AudioFilename,
				MimeType:      existing.AudioMimeType,
				Language:      in.Body.Language,
				Prompt:        in.Body.Prompt,
				Hotwords:      in.Body.Hotwords,
				TemplateKey:   in.Body.TemplateKey,
				AutoEnhance:   in.Body.AutoEnhance,
				RequestedBy:   httpx.CurrentUserID(ctx),
				RequestedRole: currentUserRole(ctx),
			}); enqErr != nil {
				_ = h.Meetings.UpdateTranscriptionState(ctx, existing.ID, modmeetings.StatusFailed, 0, "入队转写任务失败", enqErr.Error())
				return nil, httpx.MapErr(enqErr)
			}
			refreshed, err := h.Meetings.GetMeeting(ctx, existing.ID)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			return &MeetingOutput{Body: *refreshed}, nil
		}

		if asrStatus.Source == "plugin" {
			if err := h.Meetings.ProcessTranscriptionJob(ctx, modmeetings.TranscribeJobPayload{
				MeetingID:     existing.ID,
				OrgID:         existing.OrgID,
				SpaceID:       existing.SpaceID,
				SpaceSlug:     existing.SpaceSlug,
				AudioFileID:   existing.AudioFileID,
				Filename:      existing.AudioFilename,
				MimeType:      existing.AudioMimeType,
				Language:      in.Body.Language,
				Prompt:        in.Body.Prompt,
				Hotwords:      in.Body.Hotwords,
				TemplateKey:   in.Body.TemplateKey,
				AutoEnhance:   in.Body.AutoEnhance,
				RequestedBy:   httpx.CurrentUserID(ctx),
				RequestedRole: currentUserRole(ctx),
			}); err != nil {
				return nil, httpx.MapErr(err)
			}
			updated, err := h.Meetings.GetMeeting(ctx, existing.ID)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			return &MeetingOutput{Body: *updated}, nil
		}

		asrClient, _ := h.Meetings.ResolveASR(ctx, existing.OrgID)
		if asrClient == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", asrStatus.Hint)
		}

		relPath, ok := h.resolveSpaceFilePathByID(ctx, existing.SpaceID, existing.AudioFileID)
		if !ok {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "stored meeting audio file not found")
		}
		audioBytes, sf, readErr := h.KBVFS.ReadFile(ctx, existing.SpaceSlug, relPath)
		if readErr != nil {
			return nil, httpx.MapErr(readErr)
		}

		filename := existing.AudioFilename
		if filename == "" {
			filename = path.Base(relPath)
		}
		mimeType := existing.AudioMimeType
		if mimeType == "" && sf != nil {
			mimeType = sf.MimeType
		}

		asrReq := modmeetings.TranscribeRequest{
			Filename: filename,
			MimeType: mimeType,
			Audio:    audioBytes,
			Language: in.Body.Language,
			Prompt:   in.Body.Prompt,
			Hotwords: in.Body.Hotwords,
		}

		_ = h.Meetings.UpdateTranscriptionState(ctx, existing.ID, modmeetings.StatusTranscribing, 40, "正在语音转写...", "")
		res, tErr := asrClient.Transcribe(ctx, asrReq)
		if tErr != nil {
			_ = h.Meetings.UpdateTranscriptionState(ctx, existing.ID, modmeetings.StatusFailed, 0, "语音转写失败，可点击重试", tErr.Error())
			return nil, httpx.MapErr(tErr)
		}
		updated, err := h.Meetings.ApplyTranscriptionResult(ctx, existing.ID, res, in.Body.TemplateKey, in.Body.AutoEnhance)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meeting-speakers",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/speakers",
		Summary:     "Get per-speaker duration, turn count, word count, and speaking share within one meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListMeetingSpeakersOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermRead); err != nil {
			return nil, err
		}
		out := &ListMeetingSpeakersOutput{}
		out.Body.Items = existing.Speakers
		if out.Body.Items == nil {
			out.Body.Items = []modmeetings.SpeakerStat{}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rename-meeting-speaker",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/speakers/rename",
		Summary:     "Batch rename a speaker label across a meeting's transcript, summary, and action items",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *RenameMeetingSpeakerBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.RenameSpeaker(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-meeting-segment",
		Method:      http.MethodPatch,
		Path:        "/api/v1/meetings/{id}/segments/{seg_id}",
		Summary:     "Inline-edit a single transcript segment's text or speaker and refresh KB index",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *UpdateMeetingSegmentBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.UpdateSegment(ctx, in.ID, in.SegID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-meeting-action-item",
		Method:        http.MethodPost,
		Path:          "/api/v1/meetings/{id}/action-items",
		Summary:       "Create a new action item on a meeting",
		Tags:          []string{"Meetings"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateMeetingActionItemBodyInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.CreateActionItem(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-meeting-action-item",
		Method:      http.MethodDelete,
		Path:        "/api/v1/meetings/{id}/action-items/{item_id}",
		Summary:     "Delete an action item from a meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *DeleteMeetingActionItemPathInput) (*MeetingOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := h.Meetings.DeleteActionItem(ctx, in.ID, in.ItemID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "push-meeting-action-item",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/action-items/{item_id}/push",
		Summary:     "Push a meeting action item directly into a business table or link into a project with timestamp provenance",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *PushMeetingActionItemBodyInput) (*PushMeetingActionItemOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}

		var item *modmeetings.ActionItem
		for i := range existing.ActionItems {
			if existing.ActionItems[i].ID == strings.TrimSpace(in.ItemID) {
				item = &existing.ActionItems[i]
				break
			}
		}
		if item == nil {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "action item not found")
		}

		targetKind := strings.ToLower(strings.TrimSpace(in.Body.TargetKind))
		targetID := strings.TrimSpace(in.Body.TargetID)
		pushTarget := modmeetings.ActionItemPushTarget{
			TargetKind: targetKind,
			TargetID:   targetID,
			PushedAt:   time.Now().UTC().Format(time.RFC3339),
		}

		out := &PushMeetingActionItemOutput{}
		out.Body.TargetKind = targetKind
		out.Body.TargetID = targetID

		switch targetKind {
		case "table":
			if h.Tables == nil {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "tables service unavailable")
			}
			tws, tErr := h.Tables.GetTableWithSchema(ctx, targetID)
			if tErr != nil {
				return nil, httpx.MapErr(tErr)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
				return nil, err
			}

			rowData := mapActionItemToTableData(existing, *item, tws.Fields)
			anchor := ""
			if item.StartMS > 0 {
				anchor = fmt.Sprintf("t=%d", item.StartMS)
			} else if item.Timestamp != "" {
				anchor = "t=" + item.Timestamp
			}
			srcURI := item.SourceURI
			if srcURI == "" {
				srcURI = modmeetings.BuildMeetingURIWithMS(existing.SpaceSlug, existing.ID, item.StartMS)
			}
			cs := contracts.TableBridgeCellSource{
				URI:         srcURI,
				SourceURI:   srcURI,
				SourceTitle: existing.Title,
				Anchor:      anchor,
				Snippet:     item.Title,
				Confidence:  item.Confidence,
			}
			cellSources := make(map[string]contracts.TableBridgeCellSource, len(rowData))
			for k := range rowData {
				cellSources[k] = cs
			}

			actor := httpx.CurrentActor(ctx)
			rec, uErr := h.Tables.UpsertRecord(ctx, tws.Table.ID, actor.Type, actor.ID, contracts.TableBridgeUpsertRecordInput{
				Data:        rowData,
				CellSources: cellSources,
			})
			if uErr != nil {
				return nil, httpx.MapErr(uErr)
			}
			pushTarget.RecordID = rec.ID
			out.Body.RecordID = rec.ID

		case "project":
			projSvc := h.projects()
			if projSvc == nil {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "projects module unavailable")
			}
			proj, pErr := projSvc.GetProject(ctx, targetID)
			if pErr != nil {
				return nil, httpx.MapErr(pErr)
			}
			if err := h.checkProjectAccess(ctx, proj, true); err != nil {
				return nil, err
			}
			targetURI := item.SourceURI
			if targetURI == "" {
				targetURI = modmeetings.BuildMeetingURIWithMS(existing.SpaceSlug, existing.ID, item.StartMS)
			}
			note := fmt.Sprintf("[行动项] %s", item.Title)
			if item.Owner != "" {
				note += " · 负责人: " + item.Owner
			}
			if item.DueDate != "" {
				note += " · 截止: " + item.DueDate
			}
			link, lErr := projSvc.AddLink(ctx, contracts.ProjectBridgeAddLinkInput{
				ProjectID: proj.ID,
				TargetURI: targetURI,
				Relation:  "source",
				Note:      note,
				AddedBy:   httpx.CurrentUserID(ctx),
			})
			if lErr != nil {
				return nil, httpx.MapErr(lErr)
			}
			pushTarget.LinkID = link.ID
			out.Body.LinkID = link.ID

		default:
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "target_kind must be 'table' or 'project'")
		}

		updated, err := h.Meetings.RecordActionItemPush(ctx, existing.ID, item.ID, pushTarget)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out.Body.Meeting = *updated
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meeting-attachments",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/attachments",
		Summary:     "List uploaded and parsed reference attachments for a meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListMeetingAttachmentsOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Meetings.ListAttachments(ctx, existing.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListMeetingAttachmentsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-meeting-attachment",
		Method:      http.MethodDelete,
		Path:        "/api/v1/meetings/{id}/attachments/{att_id}",
		Summary:     "Delete a meeting attachment and refresh KB index",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *DeleteMeetingAttachmentPathInput) (*httpx.DeletedOutput, error) {
		if h.Meetings == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "meetings module unavailable")
		}
		existing, err := h.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := h.checkMeetingAccess(ctx, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := h.Meetings.DeleteAttachment(ctx, existing.ID, in.AttID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.AttID
		return out, nil
	})

	h.registerVoiceprintAndGlossaryRoutes(api)
	h.registerCaptureAndPromoteRoutes(api)
	h.registerStep3Routes(api)

	// Document streaming endpoints in OpenAPI so `make openapi` stays 100% synchronized.
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "stream-meeting-audio",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/audio",
		Summary:     "Stream persisted meeting audio/video with full HTTP Range (Accept-Ranges: bytes / 206 Partial Content)",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Full audio stream"},
			"206": {Description: "Partial audio stream (Range)"},
			"410": {Description: "Raw audio purged by retention policy"},
		},
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "upload-meeting-audio",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/audio",
		Summary:     "Upload and persist an audio/video file onto an existing meeting",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Updated meeting with audio_file_id and audio_url"},
		},
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "upload-meeting-attachment",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/{id}/attachments",
		Summary:     "Upload and parse a meeting attachment (.srt/.vtt/.txt/.md/.docx/.pdf) and fuse into AI analysis & KB search",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
		},
		Responses: map[string]*huma.Response{
			"201": {Description: "Created attachment with extracted text"},
		},
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "export-meeting",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/export",
		Summary:     "Export meeting summary and transcript as Markdown (.md), SubRip (.srt), or WebVTT (.vtt)",
		Tags:        []string{"Meetings"},
		Parameters: []*huma.Param{
			{Name: "id", In: "path", Required: true, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "format", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeString, Enum: []any{"md", "srt", "vtt"}}},
		},
		Responses: map[string]*huma.Response{
			"200": {Description: "Exported meeting document"},
		},
	})
}

// --- Streaming HTTP handlers mounted outside Huma timeout/compress middleware ---

func (h *Handler) handleMeetingAudioStream(w http.ResponseWriter, r *http.Request) {
	if h.Meetings == nil || h.KBVFS == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "meetings or vfs service unavailable")
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	m, err := h.Meetings.GetMeeting(r.Context(), id)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := h.checkMeetingAccess(r.Context(), m, auth.PermRead); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}
	if m.RawPurgedAt != nil {
		httpx.WriteJSONStatusError(w, http.StatusGone, modmeetings.ErrRawPurged.Error())
		return
	}
	if strings.TrimSpace(m.AudioFileID) == "" {
		httpx.WriteJSONStatusError(w, http.StatusNotFound, "meeting has no audio file")
		return
	}
	relPath, ok := h.resolveSpaceFilePathByID(r.Context(), m.SpaceID, m.AudioFileID)
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusNotFound, "meeting audio file not found in space VFS")
		return
	}
	w.Header().Set("Accept-Ranges", "bytes")
	if err := h.KBVFS.ServeDownload(w, r, m.SpaceSlug, relPath); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) handleUploadMeetingAudio(w http.ResponseWriter, r *http.Request) {
	if h.Meetings == nil || h.KBVFS == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "meetings or vfs service unavailable")
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.Meetings.GetMeeting(r.Context(), id)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := h.checkMeetingAccess(r.Context(), existing, auth.PermWrite); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioUploadBytes+(2<<20))
	if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
		var maxErr *http.MaxBytesError
		if errors.As(parseErr, &maxErr) {
			httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
			return
		}
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid multipart audio upload: "+parseErr.Error())
		return
	}
	f, hdr, formErr := r.FormFile("file")
	if formErr != nil {
		f, hdr, formErr = r.FormFile("audio")
	}
	if formErr != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "missing multipart audio field 'file'")
		return
	}
	defer f.Close()

	audioBytes, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAudioUploadBytes+1))
	if readErr != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read uploaded audio: "+readErr.Error())
		return
	}
	if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
		httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
		return
	}
	if len(audioBytes) == 0 {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "uploaded audio is empty")
		return
	}

	filename := strings.TrimSpace(r.FormValue("filename"))
	if filename == "" && hdr != nil {
		filename = strings.TrimSpace(hdr.Filename)
	}
	if filename == "" {
		filename = "recording.wav"
	}
	mimeType := strings.TrimSpace(r.FormValue("mime_type"))
	if mimeType == "" && hdr != nil {
		mimeType = strings.TrimSpace(hdr.Header.Get("Content-Type"))
	}
	if mimeType == "" || mimeType == "application/octet-stream" {
		mimeType = inferAudioMimeType(filename)
	}

	safeName := sanitizeMeetingFilename(filename, "recording.wav")
	relPath := fmt.Sprintf(".meetings/%s/audio/%s", existing.ID, safeName)
	sf, wErr := h.KBVFS.WriteFile(r.Context(), existing.SpaceSlug, relPath, audioBytes, mimeType, httpx.CurrentUserID(r.Context()))
	if wErr != nil {
		httpx.WriteRawErr(w, wErr)
		return
	}

	durSec := int(modmeetings.ProbeWAVDurationMS(audioBytes) / 1000)
	status := existing.Status
	stageMsg := "音频已上传，支持立即播放"
	if len(existing.Segments) == 0 {
		status = modmeetings.StatusAudioOnly
	}

	updated, aErr := h.Meetings.AttachAudio(r.Context(), existing.ID, sf.ID, filename, mimeType, int64(len(audioBytes)), durSec, status, stageMsg)
	if aErr != nil {
		httpx.WriteRawErr(w, aErr)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(updated)
}

func (h *Handler) handleUploadMeetingAttachment(w http.ResponseWriter, r *http.Request) {
	if h.Meetings == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	existing, err := h.Meetings.GetMeeting(r.Context(), id)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := h.checkMeetingAccess(r.Context(), existing, auth.PermWrite); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAttachmentUploadBytes+(2<<20))
	if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
		var maxErr *http.MaxBytesError
		if errors.As(parseErr, &maxErr) {
			httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "attachment exceeds 32 MiB limit")
			return
		}
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "invalid multipart attachment upload: "+parseErr.Error())
		return
	}
	f, hdr, formErr := r.FormFile("file")
	if formErr != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "missing multipart attachment field 'file'")
		return
	}
	defer f.Close()

	data, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAttachmentUploadBytes+1))
	if readErr != nil {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "failed to read attachment: "+readErr.Error())
		return
	}
	if int64(len(data)) > maxMeetingAttachmentUploadBytes {
		httpx.WriteJSONStatusError(w, http.StatusRequestEntityTooLarge, "attachment exceeds 32 MiB limit")
		return
	}
	if len(data) == 0 {
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, "attachment is empty")
		return
	}

	filename := strings.TrimSpace(r.FormValue("filename"))
	if filename == "" && hdr != nil {
		filename = strings.TrimSpace(hdr.Filename)
	}
	if filename == "" {
		filename = "attachment.txt"
	}
	mimeType := strings.TrimSpace(r.FormValue("mime_type"))
	if mimeType == "" && hdr != nil {
		mimeType = strings.TrimSpace(hdr.Header.Get("Content-Type"))
	}

	// Persist attachment bytes in Space VFS under `.meetings/<meeting_id>/attachments/...` when VFS is available.
	var fileID string
	if h.KBVFS != nil {
		safeName := sanitizeMeetingFilename(filename, "attachment.bin")
		relPath := fmt.Sprintf(".meetings/%s/attachments/%s-%s", existing.ID, uuid.NewString()[:8], safeName)
		if sf, wErr := h.KBVFS.WriteFile(r.Context(), existing.SpaceSlug, relPath, data, mimeType, httpx.CurrentUserID(r.Context())); wErr == nil && sf != nil {
			fileID = sf.ID
		}
	}

	parsed := modmeetings.ParseAttachmentBytes(filename, mimeType, data)
	kind := strings.TrimSpace(r.FormValue("kind"))
	if kind == "" {
		kind = parsed.Kind
	}

	att, cErr := h.Meetings.CreateAttachment(r.Context(), modmeetings.CreateAttachmentInput{
		MeetingID:     existing.ID,
		OrgID:         existing.OrgID,
		SpaceID:       existing.SpaceID,
		FileID:        fileID,
		Filename:      filename,
		MimeType:      mimeType,
		SizeBytes:     int64(len(data)),
		Kind:          kind,
		ParseStatus:   parsed.ParseStatus,
		ParseError:    parsed.ParseError,
		ExtractedText: parsed.ExtractedText,
		CreatedBy:     httpx.CurrentUserID(r.Context()),
	})
	if cErr != nil {
		httpx.WriteRawErr(w, cErr)
		return
	}

	var updatedMeeting *modmeetings.Meeting
	if parseOptionalFormBool(r.FormValue("import_as_transcript")) && parsed.ParsedTranscript != nil && len(parsed.ParsedTranscript.Segments) > 0 {
		if mUpd, rErr := h.Meetings.ReplaceTranscriptFromParsed(r.Context(), existing.ID, parsed.ParsedTranscript); rErr == nil {
			updatedMeeting = mUpd
		}
	}
	if updatedMeeting == nil {
		updatedMeeting, _ = h.Meetings.GetMeeting(r.Context(), existing.ID)
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"attachment": att,
		"meeting":    updatedMeeting,
	})
}

func (h *Handler) handleExportMeeting(w http.ResponseWriter, r *http.Request) {
	if h.Meetings == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
		return
	}
	id := strings.TrimSpace(chi.URLParam(r, "id"))
	m, err := h.Meetings.GetMeeting(r.Context(), id)
	if err != nil {
		httpx.WriteRawErr(w, err)
		return
	}
	if permErr := h.checkMeetingAccess(r.Context(), m, auth.PermRead); permErr != nil {
		httpx.WriteHumaOrPlainErr(w, permErr)
		return
	}

	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "md"
	}

	safeTitle := sanitizeMeetingExportStem(m.Title)
	var content, contentType, ext string
	switch format {
	case "md", "markdown":
		content = modmeetings.ExportMarkdown(*m)
		contentType = "text/markdown; charset=utf-8"
		ext = "md"
	case "srt":
		content = modmeetings.ExportSRT(*m)
		contentType = "application/x-subrip; charset=utf-8"
		ext = "srt"
	case "vtt":
		content = modmeetings.ExportVTT(*m)
		contentType = "text/vtt; charset=utf-8"
		ext = "vtt"
	default:
		httpx.WriteJSONStatusError(w, http.StatusBadRequest, fmt.Sprintf("unsupported export format %q (supported: md, srt, vtt)", format))
		return
	}

	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.%s"`, safeTitle, ext))
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, content)
}

func sanitizeMeetingFilename(raw, fallback string) string {
	base := strings.TrimSpace(path.Base(strings.ReplaceAll(raw, "\\", "/")))
	if base == "" || base == "." || base == "/" {
		return fallback
	}
	var sb strings.Builder
	for _, r := range base {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '-' || r == '_' {
			sb.WriteRune(r)
		} else {
			sb.WriteByte('_')
		}
	}
	out := strings.Trim(sb.String(), "._")
	if out == "" {
		return fallback
	}
	return out
}

func sanitizeMeetingExportStem(title string) string {
	var sb strings.Builder
	for _, r := range strings.TrimSpace(title) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			sb.WriteRune(r)
		} else if unicode.IsSpace(r) {
			sb.WriteByte('-')
		}
	}
	s := strings.Trim(sb.String(), "-_")
	if s == "" {
		return "meeting"
	}
	if len(s) > 48 {
		s = s[:48]
	}
	return s
}

func inferAudioMimeType(filename string) string {
	switch strings.ToLower(path.Ext(strings.TrimSpace(filename))) {
	case ".wav":
		return "audio/wav"
	case ".mp3":
		return "audio/mpeg"
	case ".m4a":
		return "audio/mp4"
	case ".ogg", ".opus":
		return "audio/ogg"
	case ".flac":
		return "audio/flac"
	case ".mp4":
		return "video/mp4"
	case ".webm":
		return "audio/webm"
	default:
		return "audio/webm"
	}
}

// mapActionItemToTableData maps a meeting action item onto matching columns of an arbitrary business table,
// falling back gracefully to the primary text column so any user-created task table works out of the box.
func mapActionItemToTableData(m *modmeetings.Meeting, item modmeetings.ActionItem, fields []contracts.TableBridgeField) map[string]any {
	data := make(map[string]any)
	srcURI := item.SourceURI
	if srcURI == "" {
		srcURI = modmeetings.BuildMeetingURIWithMS(m.SpaceSlug, m.ID, item.StartMS)
	}

	var firstTextKey string
	for _, f := range fields {
		if f.Type == "formula" || f.Type == "auto_number" || f.Type == "rollup" || f.Type == "created_time" || f.Type == "updated_time" {
			continue
		}
		colKey := strings.TrimSpace(f.FieldKey)
		if colKey == "" {
			colKey = f.Name
		}
		if firstTextKey == "" && (f.Type == "text" || f.Type == "long_text" || f.Type == "") {
			firstTextKey = colKey
		}
		nameLow := strings.ToLower(strings.TrimSpace(f.Name))
		keyLow := strings.ToLower(colKey)
		matchKey := func(candidates ...string) bool {
			for _, c := range candidates {
				if nameLow == c || keyLow == c {
					return true
				}
			}
			return false
		}
		switch {
		case matchKey("title", "name", "task", "action", "任务", "标题", "行动项", "待办"):
			data[colKey] = item.Title
		case matchKey("owner", "assignee", "responsible", "负责人", "责任人"):
			if item.Owner != "" {
				data[colKey] = item.Owner
			}
		case matchKey("due_date", "due", "deadline", "截止日期", "截止时间", "截止"):
			if item.DueDate != "" {
				data[colKey] = item.DueDate
			}
		case matchKey("priority", "优先级"):
			if item.Priority != "" {
				data[colKey] = item.Priority
			}
		case matchKey("status", "状态"):
			if item.Status != "" {
				data[colKey] = item.Status
			} else {
				data[colKey] = "open"
			}
		case matchKey("meeting", "meeting_title", "会议", "来源会议"):
			data[colKey] = m.Title
		case matchKey("source_uri", "source", "来源", "溯源"):
			data[colKey] = srcURI
		}
	}

	if len(data) == 0 {
		if firstTextKey != "" {
			data[firstTextKey] = item.Title
		} else {
			data["title"] = item.Title
			if item.Owner != "" {
				data["owner"] = item.Owner
			}
			if item.DueDate != "" {
				data["due_date"] = item.DueDate
			}
			data["source_uri"] = srcURI
		}
	}
	return data
}
