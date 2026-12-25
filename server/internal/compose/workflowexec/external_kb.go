package workflowexec

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	defaultExternalDifyKBTimeout  = 15 * time.Second
	maxExternalDifyKBTimeout      = 30 * time.Second
	maxExternalDifyKBResponseSize = 2 * 1024 * 1024 // 2 MiB hard response cap
)

// ExternalDifyRetrievalSetting mirrors Dify External Knowledge API `retrieval_setting`.
type ExternalDifyRetrievalSetting struct {
	TopK           int     `json:"top_k,omitempty"`
	ScoreThreshold float64 `json:"score_threshold,omitempty"`
}

// ExternalDifyMetadataCondition mirrors Dify External Knowledge API `metadata_condition`.
type ExternalDifyMetadataCondition struct {
	LogicalOperator string                              `json:"logical_operator,omitempty"`
	Conditions      []ExternalDifyMetadataConditionItem `json:"conditions,omitempty"`
}

// ExternalDifyMetadataConditionItem represents a single metadata filter clause.
type ExternalDifyMetadataConditionItem struct {
	Name               []string `json:"name"`
	ComparisonOperator string   `json:"comparison_operator"`
	Value              any      `json:"value,omitempty"`
}

// ExternalDifyKBRequest configures an outbound Dify External Knowledge `/retrieval` call.
// APIKey MUST NEVER be echoed in logs, outputs, or error messages.
type ExternalDifyKBRequest struct {
	Endpoint          string                         `json:"endpoint"`
	APIKey            string                         `json:"-"`
	KnowledgeID       string                         `json:"knowledge_id"`
	Query             string                         `json:"query"`
	RetrievalSetting  *ExternalDifyRetrievalSetting  `json:"retrieval_setting,omitempty"`
	MetadataCondition *ExternalDifyMetadataCondition `json:"metadata_condition,omitempty"`
	TimeoutSeconds    int                            `json:"timeout_seconds,omitempty"`
	AllowedDomains    []string                       `json:"allowed_domains,omitempty"`
	AllowPrivate      bool                           `json:"-"`
}

// ExternalDifyKBRecord is a single retrieved knowledge chunk returned by a Dify-compatible endpoint.
type ExternalDifyKBRecord struct {
	Content  string         `json:"content"`
	Score    float64        `json:"score"`
	Title    string         `json:"title"`
	Metadata map[string]any `json:"metadata,omitempty"`
}

// ExternalDifyKBResponse represents the parsed `/retrieval` response payload.
type ExternalDifyKBResponse struct {
	Records []ExternalDifyKBRecord `json:"records"`
}

// QueryExternalDifyKB queries an external Dify-compatible knowledge base endpoint
// (`POST <endpoint>/retrieval`) through FDBase's netsec SSRF-hardened HTTP client,
// enforcing timeout bounds, response size caps, redirect credential stripping, and Bearer redaction.
func QueryExternalDifyKB(ctx context.Context, req ExternalDifyKBRequest) (ExternalDifyKBResponse, error) {
	endpoint := strings.TrimSpace(req.Endpoint)
	if endpoint == "" {
		return ExternalDifyKBResponse{}, errors.New("external dify kb: endpoint is required")
	}
	knowledgeID := strings.TrimSpace(req.KnowledgeID)
	if knowledgeID == "" {
		return ExternalDifyKBResponse{}, errors.New("external dify kb: knowledge_id is required")
	}
	query := strings.TrimSpace(req.Query)
	if query == "" {
		return ExternalDifyKBResponse{}, errors.New("external dify kb: query is required")
	}

	targetURL := buildExternalDifyRetrievalURL(endpoint)
	parsedURL, err := validateWebhookURL(ctx, targetURL, req.AllowPrivate)
	if err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: %w", err)
	}
	if len(req.AllowedDomains) > 0 {
		host := normalizeHost(parsedURL.Hostname())
		if !MatchAllowedDomains(host, req.AllowedDomains) {
			return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: %w: host %q is not in allowed_domains", ErrCredentialDomainBlocked, host)
		}
	}

	apiKey := strings.TrimSpace(req.APIKey)
	redactions := make([]string, 0, 2)
	if len(apiKey) >= 4 {
		redactions = append(redactions, apiKey)
		if !strings.HasPrefix(strings.ToLower(apiKey), "bearer ") {
			redactions = append(redactions, "Bearer "+apiKey)
		}
	}

	setting := ExternalDifyRetrievalSetting{TopK: 5}
	if req.RetrievalSetting != nil {
		if req.RetrievalSetting.TopK > 0 {
			setting.TopK = req.RetrievalSetting.TopK
		}
		if req.RetrievalSetting.ScoreThreshold > 0 {
			setting.ScoreThreshold = req.RetrievalSetting.ScoreThreshold
		}
	}
	if setting.TopK > 50 {
		setting.TopK = 50
	}

	payload := map[string]any{
		"knowledge_id":      knowledgeID,
		"query":             query,
		"retrieval_setting": setting,
	}
	if req.MetadataCondition != nil && len(req.MetadataCondition.Conditions) > 0 {
		payload["metadata_condition"] = req.MetadataCondition
	}
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: marshal request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, parsedURL.String(), bytes.NewReader(bodyBytes))
	if err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: build request: %s", redactSecrets(err.Error(), redactions))
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")

	injectedKeys := make([]string, 0, 1)
	if apiKey != "" {
		authVal := apiKey
		if !strings.HasPrefix(strings.ToLower(authVal), "bearer ") {
			authVal = "Bearer " + authVal
		}
		httpReq.Header.Set("Authorization", authVal)
		injectedKeys = append(injectedKeys, "Authorization")
	}

	timeout := defaultExternalDifyKBTimeout
	if req.TimeoutSeconds > 0 {
		timeout = time.Duration(req.TimeoutSeconds) * time.Second
		if timeout > maxExternalDifyKBTimeout {
			timeout = maxExternalDifyKBTimeout
		}
	}

	client := newHardenedHTTPv2Client(req.AllowPrivate, timeout, apiKey != "", req.AllowedDomains, injectedKeys)
	resp, err := client.Do(httpReq)
	if err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: request failed: %s", redactSecrets(err.Error(), redactions))
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxExternalDifyKBResponseSize+1))
	if err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: read response: %s", redactSecrets(err.Error(), redactions))
	}
	if len(rawResp) > maxExternalDifyKBResponseSize {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: response exceeds maximum allowed size of %d bytes", maxExternalDifyKBResponseSize)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(redactSecrets(string(rawResp), redactions))
		if len(snippet) > 256 {
			snippet = snippet[:256]
		}
		var difyErr struct {
			ErrorCode int    `json:"error_code"`
			ErrorMsg  string `json:"error_msg"`
		}
		if json.Unmarshal(rawResp, &difyErr) == nil && (difyErr.ErrorCode != 0 || difyErr.ErrorMsg != "") {
			msg := redactSecrets(strings.TrimSpace(difyErr.ErrorMsg), redactions)
			return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: remote returned HTTP %d (error_code=%d): %s", resp.StatusCode, difyErr.ErrorCode, msg)
		}
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: remote returned HTTP %d: %s", resp.StatusCode, snippet)
	}

	var parsed ExternalDifyKBResponse
	if err := json.Unmarshal(rawResp, &parsed); err != nil {
		return ExternalDifyKBResponse{}, fmt.Errorf("external dify kb: decode response: %s", redactSecrets(err.Error(), redactions))
	}
	if parsed.Records == nil {
		parsed.Records = []ExternalDifyKBRecord{}
	}
	// Redact any accidental reflection of Bearer credential inside returned record snippets.
	if len(redactions) > 0 {
		for i := range parsed.Records {
			parsed.Records[i].Content = redactSecrets(parsed.Records[i].Content, redactions)
			parsed.Records[i].Title = redactSecrets(parsed.Records[i].Title, redactions)
		}
	}
	return parsed, nil
}

func buildExternalDifyRetrievalURL(endpoint string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(endpoint), "/")
	if strings.HasSuffix(strings.ToLower(trimmed), "/retrieval") {
		return trimmed
	}
	return trimmed + "/retrieval"
}
