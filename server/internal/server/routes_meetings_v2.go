package server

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

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
)

const maxMeetingAttachmentUploadBytes = 32 << 20 // 32 MiB

// --- Request / Response DTOs for Meetings v2 ---

type MeetingASRStatusOutput struct {
	Body meetings.ASRStatus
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
	Body meetings.UpdateMeetingInput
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
		Items []meetings.SpeakerStat `json:"items"`
	}
}

type RenameMeetingSpeakerBodyInput struct {
	ID   string `path:"id"`
	Body meetings.RenameSpeakerInput
}

type UpdateMeetingSegmentBodyInput struct {
	ID    string `path:"id"`
	SegID string `path:"seg_id"`
	Body  meetings.UpdateSegmentInput
}

type CreateMeetingActionItemBodyInput struct {
	ID   string `path:"id"`
	Body meetings.CreateActionItemInput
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
		Meeting    meetings.Meeting `json:"meeting"`
		TargetKind string           `json:"target_kind"`
		TargetID   string           `json:"target_id"`
		RecordID   string           `json:"record_id,omitempty"`
		BatchID    string           `json:"batch_id,omitempty"`
		LinkID     string           `json:"link_id,omitempty"`
	}
}

type ListMeetingAttachmentsOutput struct {
	Body struct {
		Items []meetings.Attachment `json:"items"`
	}
}

type DeleteMeetingAttachmentPathInput struct {
	ID    string `path:"id"`
	AttID string `path:"att_id"`
}

func checkMeetingAccess(ctx context.Context, deps Dependencies, m *meetings.Meeting, perm string) error {
	if m == nil {
		return huma.Error404NotFound("meeting not found")
	}
	if deps.Auth != nil && m.OrgID != "" && m.OrgID != currentOrgID(ctx) {
		return huma.Error404NotFound("meeting not found")
	}
	return checkSpacePermission(ctx, deps, m.SpaceID, perm)
}

func registerMeetingV2Routes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "get-meeting-asr-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/asr/status",
		Summary:     "Inspect whether an ASR transcription backend (env or Model Gateway) is configured for the current organization",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*MeetingASRStatusOutput, error) {
		if deps.Meetings == nil {
			return &MeetingASRStatusOutput{
				Body: meetings.ASRStatus{
					Configured: false,
					Source:     "unconfigured",
					Hint:       "meetings module unavailable",
				},
			}, nil
		}
		_, status := deps.Meetings.ResolveASR(ctx, currentOrgID(ctx))
		return &MeetingASRStatusOutput{Body: status}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "test-meeting-asr",
		Method:      http.MethodPost,
		Path:        "/api/v1/meetings/asr/test",
		Summary:     "Run a real non-destructive ASR endpoint connectivity probe using a 0.3s silent WAV sample (owner/admin only)",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, _ *struct{}) (*MeetingASRTestOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		started := time.Now()
		if deps.Meetings == nil {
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
		asrClient, status := deps.Meetings.ResolveASR(ctx, currentOrgID(ctx))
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
		res, err := asrClient.Transcribe(testCtx, meetings.TranscribeRequest{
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.UpdateMeeting(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-meeting",
		Method:      http.MethodDelete,
		Path:        "/api/v1/meetings/{id}",
		Summary:     "Delete a meeting, its search chunks, and stored media",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.Meetings.DeleteMeeting(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if existing.RawPurgedAt != nil {
			return nil, mapErr(meetings.ErrRawPurged)
		}
		if strings.TrimSpace(existing.AudioFileID) == "" {
			return nil, huma.Error400BadRequest("meeting has no uploaded audio file to transcribe")
		}
		if deps.KBVFS == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "kb vfs service unavailable")
		}

		asrClient, asrStatus := deps.Meetings.ResolveASR(ctx, existing.OrgID)
		if !asrStatus.Configured || asrClient == nil {
			_ = deps.Meetings.UpdateTranscriptionState(ctx, existing.ID, meetings.StatusAudioOnly, 100, asrStatus.Hint, "")
			refreshed, _ := deps.Meetings.GetMeeting(ctx, existing.ID)
			if refreshed != nil {
				return &MeetingOutput{Body: *refreshed}, nil
			}
			return nil, huma.NewError(http.StatusServiceUnavailable, asrStatus.Hint)
		}

		relPath, ok := resolveSpaceFilePathByID(ctx, deps, existing.SpaceID, existing.AudioFileID)
		if !ok {
			return nil, huma.Error404NotFound("stored meeting audio file not found")
		}
		audioBytes, sf, readErr := deps.KBVFS.ReadFile(ctx, existing.SpaceSlug, relPath)
		if readErr != nil {
			return nil, mapErr(readErr)
		}

		filename := existing.AudioFilename
		if filename == "" {
			filename = path.Base(relPath)
		}
		mimeType := existing.AudioMimeType
		if mimeType == "" && sf != nil {
			mimeType = sf.MimeType
		}

		asrReq := meetings.TranscribeRequest{
			Filename: filename,
			MimeType: mimeType,
			Audio:    audioBytes,
			Language: in.Body.Language,
			Prompt:   in.Body.Prompt,
			Hotwords: in.Body.Hotwords,
		}

		if in.Body.Async {
			_ = deps.Meetings.UpdateTranscriptionState(ctx, existing.ID, meetings.StatusTranscribing, 35, "正在语音转写中...", "")
			bgCtx := context.WithoutCancel(ctx)
			meetingID := existing.ID
			templateKey := in.Body.TemplateKey
			autoEnhance := in.Body.AutoEnhance
			go func() {
				runCtx, cancel := context.WithTimeout(bgCtx, 5*time.Minute)
				defer cancel()
				res, tErr := asrClient.Transcribe(runCtx, asrReq)
				if tErr != nil {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusFailed, 0, "语音转写失败，可点击重试", tErr.Error())
					return
				}
				if autoEnhance {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusAnalyzing, 80, "正在生成 AI 智能纪要...", "")
				}
				if _, aErr := deps.Meetings.ApplyTranscriptionResult(runCtx, meetingID, res, templateKey, autoEnhance); aErr != nil {
					_ = deps.Meetings.UpdateTranscriptionState(runCtx, meetingID, meetings.StatusFailed, 0, "写入转写结果失败", aErr.Error())
				}
			}()
			refreshed, err := deps.Meetings.GetMeeting(ctx, existing.ID)
			if err != nil {
				return nil, mapErr(err)
			}
			return &MeetingOutput{Body: *refreshed}, nil
		}

		_ = deps.Meetings.UpdateTranscriptionState(ctx, existing.ID, meetings.StatusTranscribing, 40, "正在语音转写...", "")
		res, tErr := asrClient.Transcribe(ctx, asrReq)
		if tErr != nil {
			_ = deps.Meetings.UpdateTranscriptionState(ctx, existing.ID, meetings.StatusFailed, 0, "语音转写失败，可点击重试", tErr.Error())
			return nil, mapErr(tErr)
		}
		updated, err := deps.Meetings.ApplyTranscriptionResult(ctx, existing.ID, res, in.Body.TemplateKey, in.Body.AutoEnhance)
		if err != nil {
			return nil, mapErr(err)
		}
		return &MeetingOutput{Body: *updated}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-meeting-speakers",
		Method:      http.MethodGet,
		Path:        "/api/v1/meetings/{id}/speakers",
		Summary:     "Get per-speaker duration, turn count, word count, and speaking share within one meeting",
		Tags:        []string{"Meetings"},
	}, func(ctx context.Context, in *IDPathInput) (*ListMeetingSpeakersOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermRead); err != nil {
			return nil, err
		}
		out := &ListMeetingSpeakersOutput{}
		out.Body.Items = existing.Speakers
		if out.Body.Items == nil {
			out.Body.Items = []meetings.SpeakerStat{}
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.RenameSpeaker(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.UpdateSegment(ctx, in.ID, in.SegID, in.Body)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.CreateActionItem(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		updated, err := deps.Meetings.DeleteActionItem(ctx, in.ID, in.ItemID)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}

		var item *meetings.ActionItem
		for i := range existing.ActionItems {
			if existing.ActionItems[i].ID == strings.TrimSpace(in.ItemID) {
				item = &existing.ActionItems[i]
				break
			}
		}
		if item == nil {
			return nil, huma.Error404NotFound("action item not found")
		}

		targetKind := strings.ToLower(strings.TrimSpace(in.Body.TargetKind))
		targetID := strings.TrimSpace(in.Body.TargetID)
		pushTarget := meetings.ActionItemPushTarget{
			TargetKind: targetKind,
			TargetID:   targetID,
			PushedAt:   time.Now().UTC().Format(time.RFC3339),
		}

		out := &PushMeetingActionItemOutput{}
		out.Body.TargetKind = targetKind
		out.Body.TargetID = targetID

		switch targetKind {
		case "table":
			if deps.Tables == nil {
				return nil, huma.NewError(http.StatusServiceUnavailable, "tables service unavailable")
			}
			tws, tErr := deps.Tables.GetTableWithSchema(ctx, targetID)
			if tErr != nil {
				return nil, mapErr(tErr)
			}
			if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermWrite); err != nil {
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
				srcURI = meetings.BuildMeetingURIWithMS(existing.SpaceSlug, existing.ID, item.StartMS)
			}
			cs := tables.CellSource{
				URI:         srcURI,
				SourceURI:   srcURI,
				SourceTitle: existing.Title,
				Anchor:      anchor,
				Snippet:     item.Title,
				Confidence:  item.Confidence,
			}
			cellSources := make(map[string]tables.CellSource, len(rowData))
			for k := range rowData {
				cellSources[k] = cs
			}

			rec, uErr := deps.Tables.UpsertRecord(ctx, tws.Table.ID, currentTableActor(ctx), tables.UpsertRecordInput{
				Data:        rowData,
				CellSources: cellSources,
			})
			if uErr != nil {
				return nil, mapErr(uErr)
			}
			pushTarget.RecordID = rec.ID
			out.Body.RecordID = rec.ID

		case "project":
			if deps.Projects == nil {
				return nil, huma.NewError(http.StatusServiceUnavailable, "projects module unavailable")
			}
			proj, pErr := deps.Projects.GetProject(ctx, targetID)
			if pErr != nil {
				return nil, mapErr(pErr)
			}
			if err := checkProjectAccess(ctx, deps, proj, true); err != nil {
				return nil, err
			}
			targetURI := item.SourceURI
			if targetURI == "" {
				targetURI = meetings.BuildMeetingURIWithMS(existing.SpaceSlug, existing.ID, item.StartMS)
			}
			note := fmt.Sprintf("[行动项] %s", item.Title)
			if item.Owner != "" {
				note += " · 负责人: " + item.Owner
			}
			if item.DueDate != "" {
				note += " · 截止: " + item.DueDate
			}
			link, lErr := deps.Projects.AddLink(ctx, projects.AddLinkInput{
				ProjectID: proj.ID,
				TargetURI: targetURI,
				Relation:  "source",
				Note:      note,
				AddedBy:   currentUserID(ctx),
			})
			if lErr != nil {
				return nil, mapErr(lErr)
			}
			pushTarget.LinkID = link.ID
			out.Body.LinkID = link.ID

		default:
			return nil, huma.Error400BadRequest("target_kind must be 'table' or 'project'")
		}

		updated, err := deps.Meetings.RecordActionItemPush(ctx, existing.ID, item.ID, pushTarget)
		if err != nil {
			return nil, mapErr(err)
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
	}, func(ctx context.Context, in *IDPathInput) (*ListMeetingAttachmentsOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Meetings.ListAttachments(ctx, existing.ID)
		if err != nil {
			return nil, mapErr(err)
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
	}, func(ctx context.Context, in *DeleteMeetingAttachmentPathInput) (*DeletedOutput, error) {
		if deps.Meetings == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "meetings module unavailable")
		}
		existing, err := deps.Meetings.GetMeeting(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkMeetingAccess(ctx, deps, existing, auth.PermWrite); err != nil {
			return nil, err
		}
		if err := deps.Meetings.DeleteAttachment(ctx, existing.ID, in.AttID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.AttID
		return out, nil
	})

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

func handleMeetingAudioStream(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Meetings == nil || deps.KBVFS == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "meetings or vfs service unavailable")
			return
		}
		id := strings.TrimSpace(chi.URLParam(r, "id"))
		m, err := deps.Meetings.GetMeeting(r.Context(), id)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkMeetingAccess(r.Context(), deps, m, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}
		if m.RawPurgedAt != nil {
			writeJSONStatusError(w, http.StatusGone, meetings.ErrRawPurged.Error())
			return
		}
		if strings.TrimSpace(m.AudioFileID) == "" {
			writeJSONStatusError(w, http.StatusNotFound, "meeting has no audio file")
			return
		}
		relPath, ok := resolveSpaceFilePathByID(r.Context(), deps, m.SpaceID, m.AudioFileID)
		if !ok {
			writeJSONStatusError(w, http.StatusNotFound, "meeting audio file not found in space VFS")
			return
		}
		w.Header().Set("Accept-Ranges", "bytes")
		if err := deps.KBVFS.ServeDownload(w, r, m.SpaceSlug, relPath); err != nil {
			writeRawErr(w, err)
		}
	}
}

func handleUploadMeetingAudio(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Meetings == nil || deps.KBVFS == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "meetings or vfs service unavailable")
			return
		}
		id := strings.TrimSpace(chi.URLParam(r, "id"))
		existing, err := deps.Meetings.GetMeeting(r.Context(), id)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkMeetingAccess(r.Context(), deps, existing, auth.PermWrite); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAudioUploadBytes+(2<<20))
		if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
			var maxErr *http.MaxBytesError
			if errors.As(parseErr, &maxErr) {
				writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
				return
			}
			writeJSONStatusError(w, http.StatusBadRequest, "invalid multipart audio upload: "+parseErr.Error())
			return
		}
		f, hdr, formErr := r.FormFile("file")
		if formErr != nil {
			f, hdr, formErr = r.FormFile("audio")
		}
		if formErr != nil {
			writeJSONStatusError(w, http.StatusBadRequest, "missing multipart audio field 'file'")
			return
		}
		defer f.Close()

		audioBytes, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAudioUploadBytes+1))
		if readErr != nil {
			writeJSONStatusError(w, http.StatusBadRequest, "failed to read uploaded audio: "+readErr.Error())
			return
		}
		if int64(len(audioBytes)) > maxMeetingAudioUploadBytes {
			writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "audio upload exceeds 64 MiB limit")
			return
		}
		if len(audioBytes) == 0 {
			writeJSONStatusError(w, http.StatusBadRequest, "uploaded audio is empty")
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
		sf, wErr := deps.KBVFS.WriteFile(r.Context(), existing.SpaceSlug, relPath, audioBytes, mimeType, currentUserID(r.Context()))
		if wErr != nil {
			writeRawErr(w, wErr)
			return
		}

		durSec := int(meetings.ProbeWAVDurationMS(audioBytes) / 1000)
		status := existing.Status
		stageMsg := "音频已上传，支持立即播放"
		if len(existing.Segments) == 0 {
			status = meetings.StatusAudioOnly
		}

		updated, aErr := deps.Meetings.AttachAudio(r.Context(), existing.ID, sf.ID, filename, mimeType, int64(len(audioBytes)), durSec, status, stageMsg)
		if aErr != nil {
			writeRawErr(w, aErr)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(updated)
	}
}

func handleUploadMeetingAttachment(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Meetings == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
			return
		}
		id := strings.TrimSpace(chi.URLParam(r, "id"))
		existing, err := deps.Meetings.GetMeeting(r.Context(), id)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkMeetingAccess(r.Context(), deps, existing, auth.PermWrite); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, maxMeetingAttachmentUploadBytes+(2<<20))
		if parseErr := r.ParseMultipartForm(16 << 20); parseErr != nil {
			var maxErr *http.MaxBytesError
			if errors.As(parseErr, &maxErr) {
				writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "attachment exceeds 32 MiB limit")
				return
			}
			writeJSONStatusError(w, http.StatusBadRequest, "invalid multipart attachment upload: "+parseErr.Error())
			return
		}
		f, hdr, formErr := r.FormFile("file")
		if formErr != nil {
			writeJSONStatusError(w, http.StatusBadRequest, "missing multipart attachment field 'file'")
			return
		}
		defer f.Close()

		data, readErr := io.ReadAll(io.LimitReader(f, maxMeetingAttachmentUploadBytes+1))
		if readErr != nil {
			writeJSONStatusError(w, http.StatusBadRequest, "failed to read attachment: "+readErr.Error())
			return
		}
		if int64(len(data)) > maxMeetingAttachmentUploadBytes {
			writeJSONStatusError(w, http.StatusRequestEntityTooLarge, "attachment exceeds 32 MiB limit")
			return
		}
		if len(data) == 0 {
			writeJSONStatusError(w, http.StatusBadRequest, "attachment is empty")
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
		if deps.KBVFS != nil {
			safeName := sanitizeMeetingFilename(filename, "attachment.bin")
			relPath := fmt.Sprintf(".meetings/%s/attachments/%s-%s", existing.ID, uuid.NewString()[:8], safeName)
			if sf, wErr := deps.KBVFS.WriteFile(r.Context(), existing.SpaceSlug, relPath, data, mimeType, currentUserID(r.Context())); wErr == nil && sf != nil {
				fileID = sf.ID
			}
		}

		parsed := meetings.ParseAttachmentBytes(filename, mimeType, data)
		kind := strings.TrimSpace(r.FormValue("kind"))
		if kind == "" {
			kind = parsed.Kind
		}

		att, cErr := deps.Meetings.CreateAttachment(r.Context(), meetings.CreateAttachmentInput{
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
			CreatedBy:     currentUserID(r.Context()),
		})
		if cErr != nil {
			writeRawErr(w, cErr)
			return
		}

		var updatedMeeting *meetings.Meeting
		if parseOptionalFormBool(r.FormValue("import_as_transcript")) && parsed.ParsedTranscript != nil && len(parsed.ParsedTranscript.Segments) > 0 {
			if mUpd, rErr := deps.Meetings.ReplaceTranscriptFromParsed(r.Context(), existing.ID, parsed.ParsedTranscript); rErr == nil {
				updatedMeeting = mUpd
			}
		}
		if updatedMeeting == nil {
			updatedMeeting, _ = deps.Meetings.GetMeeting(r.Context(), existing.ID)
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"attachment": att,
			"meeting":    updatedMeeting,
		})
	}
}

func handleExportMeeting(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Meetings == nil {
			writeJSONStatusError(w, http.StatusServiceUnavailable, "meetings module unavailable")
			return
		}
		id := strings.TrimSpace(chi.URLParam(r, "id"))
		m, err := deps.Meetings.GetMeeting(r.Context(), id)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkMeetingAccess(r.Context(), deps, m, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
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
			content = meetings.ExportMarkdown(*m)
			contentType = "text/markdown; charset=utf-8"
			ext = "md"
		case "srt":
			content = meetings.ExportSRT(*m)
			contentType = "application/x-subrip; charset=utf-8"
			ext = "srt"
		case "vtt":
			content = meetings.ExportVTT(*m)
			contentType = "text/vtt; charset=utf-8"
			ext = "vtt"
		default:
			writeJSONStatusError(w, http.StatusBadRequest, fmt.Sprintf("unsupported export format %q (supported: md, srt, vtt)", format))
			return
		}

		w.Header().Set("Content-Type", contentType)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.%s"`, safeTitle, ext))
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, content)
	}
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
func mapActionItemToTableData(m *meetings.Meeting, item meetings.ActionItem, fields []tables.Field) map[string]any {
	data := make(map[string]any)
	srcURI := item.SourceURI
	if srcURI == "" {
		srcURI = meetings.BuildMeetingURIWithMS(m.SpaceSlug, m.ID, item.StartMS)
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
