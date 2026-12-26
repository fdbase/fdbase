package bridge

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/google/uuid"

	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
)

const (
	MethodLocalLLMProxy      = "local_llm.proxy"
	MethodLocalASRTranscribe = extwire.MethodLocalASRTranscribe
)

var (
	ErrLocalASRVoiceprintForbidden = extwire.ErrLocalASRVoiceprintForbidden
	ErrLocalASRInvalidRequest      = extwire.ErrLocalASRInvalidRequest
)

type LocalLLMProxyRequest struct {
	RequestID string `json:"request_id,omitempty"`
	Engine    string `json:"engine"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Body      any    `json:"body,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

type LocalLLMProxyResponse struct {
	Status      int             `json:"status"`
	ContentType string          `json:"content_type"`
	Body        json.RawMessage `json:"body"`
}

type LocalASRAttachmentRef = extwire.LocalASRAttachmentRef
type LocalASRTranscribeRequest = extwire.LocalASRTranscribeRequest
type LocalASRTranscribeResponse = extwire.LocalASRTranscribeResponse

func NodeSupportsLocalASR(capabilities map[string]any) bool {
	return extwire.NodeSupportsLocalASR(capabilities)
}

func ValidateLocalASRTranscribeRequest(req LocalASRTranscribeRequest) (LocalASRTranscribeRequest, error) {
	return extwire.ValidateLocalASRTranscribeRequest(req)
}

func (h *ComputeNodeWSHub) ProxyLocalLLM(ctx context.Context, nodeSlug string, req LocalLLMProxyRequest) (LocalLLMProxyResponse, error) {
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return LocalLLMProxyResponse{}, err
	}
	if strings.TrimSpace(req.RequestID) == "" {
		req.RequestID = uuid.NewString()
	}
	raw, err := nc.callRPC(ctx, MethodLocalLLMProxy, req)
	if err != nil {
		return LocalLLMProxyResponse{}, err
	}
	var resp LocalLLMProxyResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return LocalLLMProxyResponse{}, fmt.Errorf("bridge: decode local_llm.proxy response: %w", err)
	}
	return resp, nil
}

func (h *ComputeNodeWSHub) TranscribeLocalASR(ctx context.Context, nodeSlug string, req LocalASRTranscribeRequest) (LocalASRTranscribeResponse, error) {
	validated, err := extwire.ValidateLocalASRTranscribeRequest(req)
	if err != nil {
		return LocalASRTranscribeResponse{}, err
	}
	nc, err := h.getLiveConn(nodeSlug)
	if err != nil {
		return LocalASRTranscribeResponse{}, err
	}
	if strings.TrimSpace(validated.RequestID) == "" {
		validated.RequestID = uuid.NewString()
	}
	raw, err := nc.callRPC(ctx, MethodLocalASRTranscribe, validated)
	if err != nil {
		return LocalASRTranscribeResponse{}, err
	}
	var resp LocalASRTranscribeResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return LocalASRTranscribeResponse{}, fmt.Errorf("bridge: decode local_asr.transcribe response: %w", err)
	}
	return resp, nil
}
