package connectors

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	defaultRESTTimeout       = 30 * time.Second
	maxRESTResponseBodyBytes = 16 << 20 // 16 MiB streaming ceiling
)

// RestAPIDriver is a built-in pure-Go paginated JSON/REST connector driver protected by
// L1 platform/netsec SSRF rules, egressDomains allowlisting, and Vault secret injection.
type RestAPIDriver struct {
	policy  netsec.Policy
	timeout time.Duration
}

// NewRestAPIDriver creates an SSRF-protected REST API connector driver.
func NewRestAPIDriver(policy netsec.Policy) *RestAPIDriver {
	return &RestAPIDriver{
		policy:  policy,
		timeout: defaultRESTTimeout,
	}
}

func (d *RestAPIDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverRestAPI
}

func (d *RestAPIDriver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	endpoint := configString(src.Config, "endpoint")
	if endpoint == "" {
		endpoint = configString(src.Config, "base_url")
	}
	u, err := ValidateEndpointURL(endpoint, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	// Build paginated query parameters.
	q := u.Query()
	cursorParam := configString(src.Config, "cursor_param")
	if cursorParam == "" {
		cursorParam = "cursor"
	}
	limitParam := configString(src.Config, "limit_param")
	if limitParam == "" {
		limitParam = "limit"
	}
	if req.SyncMode == extsdk.SyncModeIncrementalCursor && req.Cursor != nil {
		cur := strings.TrimSpace(req.Cursor.Value)
		if cur == "" {
			cur = strings.TrimSpace(req.Cursor.OpaqueToken)
		}
		if cur != "" {
			q.Set(cursorParam, cur)
		}
	}
	if req.BatchSize > 0 {
		q.Set(limitParam, strconv.Itoa(req.BatchSize))
	}
	u.RawQuery = q.Encode()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("%w: build rest request: %v", ErrInvalidInput, err)
	}
	httpReq.Header.Set("Accept", "application/json")
	applyRESTSecrets(httpReq, src.Config, secrets)

	client := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	resp, err := client.Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("rest_api sync request failed: %v", err), Err: err}
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := netsec.ReadBodyCapped(resp.Body, maxRESTResponseBodyBytes)
	if readErr != nil {
		return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("rest_api response read failed: %v", readErr), Err: readErr}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode >= 500
		return nil, &DriverError{
			Retryable: retryable,
			Message:   fmt.Sprintf("rest_api sync returned HTTP %d", resp.StatusCode),
		}
	}

	return parseRESTSyncPayload(body, src, req)
}

func (d *RestAPIDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}
	wbURL := configString(src.Config, "writeback_url")
	if wbURL == "" {
		base := strings.TrimRight(configString(src.Config, "endpoint"), "/")
		if base == "" {
			base = strings.TrimRight(configString(src.Config, "base_url"), "/")
		}
		if base != "" {
			wbURL = base + "/writebacks/" + url.PathEscape(req.Operation)
		}
	}
	u, err := ValidateEndpointURL(wbURL, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	method := strings.ToUpper(configString(src.Config, "writeback_method"))
	if method == "" {
		method = http.MethodPost
	}
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
	default:
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: unsupported writeback_method %q", ErrInvalidInput, method)}
	}

	bodyBytes, err := json.Marshal(map[string]any{
		"request_id":  req.RequestID,
		"operation":   req.Operation,
		"approval_id": req.ApprovalID,
		"action_id":   req.ActionID,
		"actor_id":    req.ActorID,
		"payload":     req.Payload,
	})
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: err}
	}

	httpReq, err := http.NewRequestWithContext(ctx, method, u.String(), bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: err}
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	httpReq.Header.Set("Idempotency-Key", req.RequestID)
	if req.ApprovalID != "" {
		httpReq.Header.Set("X-FDBase-Approval-ID", req.ApprovalID)
	}
	applyRESTSecrets(httpReq, src.Config, secrets)

	client := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	resp, err := client.Do(httpReq)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("rest_api writeback request failed: %v", err), Err: err}
	}
	defer func() { _ = resp.Body.Close() }()

	respBody, _ := netsec.ReadBodyCapped(resp.Body, 2<<20)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		retryable := resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusRequestTimeout || resp.StatusCode >= 500
		return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   fmt.Sprintf("rest_api writeback returned HTTP %d", resp.StatusCode),
				Retryable: retryable,
			}, &DriverError{
				Retryable: retryable,
				Message:   fmt.Sprintf("rest_api writeback returned HTTP %d", resp.StatusCode),
			}
	}

	var parsed map[string]any
	if len(bytes.TrimSpace(respBody)) > 0 {
		_ = json.Unmarshal(respBody, &parsed)
	}
	extRef := ""
	if parsed != nil {
		for _, k := range []string{"external_ref", "id", "reference"} {
			if v, ok := parsed[k]; ok && v != nil {
				extRef = strings.TrimSpace(fmt.Sprintf("%v", v))
				if extRef != "" {
					break
				}
			}
		}
	}
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: extRef,
		Result:      parsed,
		CompletedAt: time.Now().UTC(),
	}, nil
}

func applyRESTSecrets(req *http.Request, cfg map[string]any, secrets map[string]string) {
	if len(secrets) == 0 {
		return
	}
	if tok := strings.TrimSpace(secrets["bearer_token"]); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	} else if u := strings.TrimSpace(secrets["basic_username"]); u != "" {
		raw := u + ":" + secrets["basic_password"]
		req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(raw)))
	}
	if apiKey := strings.TrimSpace(secrets["api_key"]); apiKey != "" {
		headerName := configString(cfg, "api_key_header")
		if headerName == "" {
			headerName = "X-API-Key"
		}
		req.Header.Set(headerName, apiKey)
	}
}

func parseRESTSyncPayload(body []byte, src *ConnectorSource, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return &extsdk.SyncBatchResponse{Records: []extsdk.ProjectedRecord{}}, nil
	}

	itemsField := configString(src.Config, "items_field")
	if itemsField == "" {
		itemsField = "items"
	}
	pkField := configString(src.Config, "pk_field")
	if pkField == "" {
		pkField = "id"
	}
	cursorField := src.CursorColumn
	if cursorField == "" {
		cursorField = configString(src.Config, "cursor_field")
	}
	if cursorField == "" {
		cursorField = "updated_at"
	}
	nextCursorField := configString(src.Config, "next_cursor_field")
	if nextCursorField == "" {
		nextCursorField = "next_cursor"
	}
	deletedField := configString(src.Config, "deleted_field")
	if deletedField == "" {
		deletedField = "deleted"
	}

	var rawItems []map[string]any
	var nextCursorVal string
	var hasMore bool

	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &rawItems); err != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("invalid rest_api JSON array: %v", err), Err: err}
		}
	} else {
		var envelope map[string]any
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("invalid rest_api JSON object: %v", err), Err: err}
		}
		rawList := envelope[itemsField]
		if rawList == nil {
			rawList = envelope["data"]
		}
		if rawList == nil {
			rawList = envelope["records"]
		}
		if arr, ok := rawList.([]any); ok {
			rawItems = make([]map[string]any, 0, len(arr))
			for _, el := range arr {
				if m, ok := el.(map[string]any); ok {
					rawItems = append(rawItems, m)
				}
			}
		}
		if nc, ok := envelope[nextCursorField]; ok && nc != nil {
			nextCursorVal = strings.TrimSpace(fmt.Sprintf("%v", nc))
		}
		if hm, ok := envelope["has_more"].(bool); ok {
			hasMore = hm
		}
	}

	now := time.Now().UTC()
	sourceSystem := "rest_api:" + src.Slug
	records := make([]extsdk.ProjectedRecord, 0, len(rawItems))
	deletedCount := 0
	maxCursor := ""

	for i, item := range rawItems {
		pkVal := ""
		if v, ok := item[pkField]; ok && v != nil {
			pkVal = strings.TrimSpace(fmt.Sprintf("%v", v))
		}
		if pkVal == "" {
			return nil, &DriverError{
				Retryable: false,
				Message:   fmt.Sprintf("rest_api item[%d] missing primary key field %q", i, pkField),
			}
		}
		deleted, _ := item[deletedField].(bool)
		if deleted {
			deletedCount++
		}
		if cv, ok := item[cursorField]; ok && cv != nil {
			cs := strings.TrimSpace(fmt.Sprintf("%v", cv))
			if cs > maxCursor {
				maxCursor = cs
			}
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: pkVal,
			Data:     item,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       pkVal,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(item, deleted),
			},
		})
	}

	effectiveCursor := nextCursorVal
	if effectiveCursor == "" {
		effectiveCursor = maxCursor
	}
	var nextCursor *extsdk.SyncCursor
	if effectiveCursor != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorField,
			Value:       effectiveCursor,
			OpaqueToken: nextCursorVal,
			UpdatedAt:   now,
		}
	}
	return &extsdk.SyncBatchResponse{
		Records:    records,
		NextCursor: nextCursor,
		HasMore:    hasMore,
		Stats: &extsdk.SyncBatchStats{
			Fetched: len(records),
			Deleted: deletedCount,
		},
	}, nil
}
