package wire

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const MethodLocalASRTranscribe = "local_asr.transcribe"

var (
	ErrLocalASRVoiceprintForbidden = errors.New("bridge: cross-meeting voiceprint extraction is forbidden by PIPL policy")
	ErrLocalASRInvalidRequest      = errors.New("bridge: invalid local_asr.transcribe request")
)

// LocalASRAttachmentRef references out-of-band audio (fdb:// or ticket://) so raw audio bytes
// never travel inside JSON-RPC WebSocket frames.
type LocalASRAttachmentRef struct {
	URI       string `json:"uri"`
	SHA256    string `json:"sha256,omitempty"`
	SizeBytes uint64 `json:"size_bytes,omitempty"`
	MimeType  string `json:"mime_type,omitempty"`
}

// LocalASRTranscribeRequest mirrors edge-core's `local_asr.transcribe` RPC contract.
// Cross-meeting biometric voiceprint extraction (`extract_voiceprint` or
// `enable_cross_meeting_voiceprint: true`) is strictly forbidden per PIPL.
type LocalASRTranscribeRequest struct {
	RequestID                    string                 `json:"request_id,omitempty"`
	Engine                       string                 `json:"engine,omitempty"`
	Action                       string                 `json:"action,omitempty"`
	AudioTicketURL               string                 `json:"audio_ticket_url,omitempty"`
	AttachmentRef                *LocalASRAttachmentRef `json:"attachment_ref,omitempty"`
	ChannelLayout                string                 `json:"channel_layout,omitempty"`
	Hotwords                     []string               `json:"hotwords,omitempty"`
	SpeakersHint                 *uint32                `json:"speakers_hint,omitempty"`
	Language                     string                 `json:"language,omitempty"`
	EnableCrossMeetingVoiceprint *bool                  `json:"enable_cross_meeting_voiceprint,omitempty"`
	Payload                      any                    `json:"payload,omitempty"`
	TimeoutMs                    int64                  `json:"timeout_ms,omitempty"`
}

// LocalASRTranscribeResponse matches the structured HTTP-bridge reply returned by `local_asr.transcribe`.
type LocalASRTranscribeResponse struct {
	Status      int             `json:"status"`
	ContentType string          `json:"content_type"`
	Body        json.RawMessage `json:"body"`
}

// NodeSupportsLocalASR reports whether a node's declared capabilities advertise `local_asr.transcribe`.
func NodeSupportsLocalASR(capabilities map[string]any) bool {
	if len(capabilities) == 0 {
		return false
	}
	if enabled, ok := capabilities["local_asr"].(bool); ok && enabled {
		return true
	}
	if methods, ok := capabilities["local_asr_methods"].([]any); ok {
		for _, m := range methods {
			if s, ok := m.(string); ok && strings.TrimSpace(s) == MethodLocalASRTranscribe {
				return true
			}
		}
	}
	return false
}

// ValidateLocalASRTranscribeRequest enforces wire & PIPL compliance before dispatching `local_asr.transcribe`.
func ValidateLocalASRTranscribeRequest(req LocalASRTranscribeRequest) (LocalASRTranscribeRequest, error) {
	if req.EnableCrossMeetingVoiceprint != nil && *req.EnableCrossMeetingVoiceprint {
		return LocalASRTranscribeRequest{}, ErrLocalASRVoiceprintForbidden
	}
	if strings.TrimSpace(req.Engine) == "" {
		req.Engine = "ext-local-asr"
	} else {
		req.Engine = strings.TrimSpace(req.Engine)
	}
	if req.Engine != "ext-local-asr" {
		return LocalASRTranscribeRequest{}, fmt.Errorf("%w: unsupported engine %q", ErrLocalASRInvalidRequest, req.Engine)
	}

	action := strings.ToLower(strings.TrimSpace(req.Action))
	if action == "" {
		action = "transcribe"
	}
	if action == "extract_voiceprint" {
		return LocalASRTranscribeRequest{}, ErrLocalASRVoiceprintForbidden
	}
	switch action {
	case "transcribe", "reprocess", "evolve_diff":
		req.Action = action
	default:
		return LocalASRTranscribeRequest{}, fmt.Errorf("%w: unsupported action %q", ErrLocalASRInvalidRequest, req.Action)
	}

	layout := strings.TrimSpace(req.ChannelLayout)
	if layout == "" {
		layout = "mono"
	}
	if layout != "mono" && layout != "dual_track_lr" {
		return LocalASRTranscribeRequest{}, fmt.Errorf("%w: invalid channel_layout %q", ErrLocalASRInvalidRequest, req.ChannelLayout)
	}
	req.ChannelLayout = layout

	if len(req.Hotwords) > 64 {
		return LocalASRTranscribeRequest{}, fmt.Errorf("%w: hotwords list exceeds maximum of 64 entries", ErrLocalASRInvalidRequest)
	}
	if action == "transcribe" && strings.TrimSpace(req.AudioTicketURL) == "" && req.AttachmentRef == nil {
		return LocalASRTranscribeRequest{}, fmt.Errorf("%w: audio_ticket_url or attachment_ref is required", ErrLocalASRInvalidRequest)
	}
	if req.AttachmentRef != nil {
		uri := strings.TrimSpace(req.AttachmentRef.URI)
		if uri == "" || strings.Contains(uri, "..") || (!strings.HasPrefix(uri, "fdb://") && !strings.HasPrefix(uri, "ticket://")) {
			return LocalASRTranscribeRequest{}, fmt.Errorf("%w: attachment_ref.uri must be a valid fdb:// or ticket:// URI", ErrLocalASRInvalidRequest)
		}
	}
	return req, nil
}
