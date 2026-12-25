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

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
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

var (
	_ SessionDriver          = (*RestAPIDriver)(nil)
	_ WritebackSessionDriver = (*RestAPIDriver)(nil)
)

type restAPIWritebackSession struct {
	driver  *RestAPIDriver
	src     *ConnectorSource
	secrets map[string]string
	client  *http.Client
}

// OpenWritebackSession opens a batch-scoped keep-alive HTTP client safely reused across
// concurrent writeback dispatches for a single REST connector.
func (d *RestAPIDriver) OpenWritebackSession(
	_ context.Context,
	src *ConnectorSource,
	secrets map[string]string,
) (WritebackSession, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	client := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	if tr, ok := client.Transport.(*http.Transport); ok && tr != nil {
		if tr.MaxIdleConnsPerHost < maxWritebackConcurrency {
			tr.MaxIdleConnsPerHost = maxWritebackConcurrency
		}
		if tr.MaxIdleConns < maxWritebackConcurrency*2 {
			tr.MaxIdleConns = maxWritebackConcurrency * 2
		}
	}
	return &restAPIWritebackSession{
		driver:  d,
		src:     src,
		secrets: secrets,
		client:  client,
	}, nil
}

func (s *restAPIWritebackSession) Writeback(ctx context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return s.driver.writebackWithClient(ctx, s.client, s.src, s.secrets, req)
}

func (s *restAPIWritebackSession) Close(_ context.Context) error {
	if s != nil && s.client != nil {
		s.client.CloseIdleConnections()
	}
	return nil
}

type restAPISyncSession struct {
	driver  *RestAPIDriver
	src     *ConnectorSource
	secrets map[string]string
	client  *http.Client
}

// OpenSyncSession opens a run-scoped keep-alive HTTP client reused across paginated REST batches.
func (d *RestAPIDriver) OpenSyncSession(
	_ context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
) (SyncSession, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	endpoint := configString(src.Config, "endpoint")
	if endpoint == "" {
		endpoint = configString(src.Config, "base_url")
	}
	if _, err := ValidateEndpointURL(endpoint, d.policy, src.EgressDomains); err != nil {
		return nil, err
	}
	return &restAPISyncSession{
		driver:  d,
		src:     src,
		secrets: secrets,
		client:  netsec.NewSafeHTTPClient(d.policy, d.timeout),
	}, nil
}

func (s *restAPISyncSession) SyncBatch(ctx context.Context, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return s.driver.syncBatchWithClient(ctx, s.client, s.src, s.secrets, req)
}

func (s *restAPISyncSession) Close(_ context.Context) error {
	if s != nil && s.client != nil {
		s.client.CloseIdleConnections()
	}
	return nil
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
	client := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	defer client.CloseIdleConnections()
	return d.syncBatchWithClient(ctx, client, src, secrets, req)
}

func (d *RestAPIDriver) syncBatchWithClient(
	ctx context.Context,
	client *http.Client,
	src *ConnectorSource,
	secrets map[string]string,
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
	client := netsec.NewSafeHTTPClient(d.policy, d.timeout)
	defer client.CloseIdleConnections()
	return d.writebackWithClient(ctx, client, src, secrets, req)
}

func (d *RestAPIDriver) writebackWithClient(
	ctx context.Context,
	client *http.Client,
	src *ConnectorSource,
	secrets map[string]string,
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

	var (
		rawItems      []json.RawMessage
		fromEnvelope  bool
		nextCursorVal string
		hasMore       bool
	)

	if trimmed[0] == '[' {
		if err := json.Unmarshal(trimmed, &rawItems); err != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("invalid rest_api JSON array: %v", err), Err: err}
		}
	} else {
		fromEnvelope = true
		var envelope map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &envelope); err != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("invalid rest_api JSON object: %v", err), Err: err}
		}
		rawList := envelope[itemsField]
		if len(rawList) == 0 || bytes.Equal(bytes.TrimSpace(rawList), []byte("null")) {
			rawList = envelope["data"]
		}
		if len(rawList) == 0 || bytes.Equal(bytes.TrimSpace(rawList), []byte("null")) {
			rawList = envelope["records"]
		}
		if len(rawList) > 0 && bytes.TrimSpace(rawList)[0] == '[' {
			_ = json.Unmarshal(rawList, &rawItems)
		}
		if ncRaw, ok := envelope[nextCursorField]; ok {
			if s, ok := jsonScalarToString(ncRaw); ok {
				nextCursorVal = s
			}
		}
		if hmRaw, ok := envelope["has_more"]; ok {
			_ = json.Unmarshal(hmRaw, &hasMore)
		}
	}

	now := time.Now().UTC()
	sourceSystem := "rest_api:" + src.Slug
	records := make([]extsdk.ProjectedRecord, 0, len(rawItems))
	deletedCount := 0
	maxCursor := ""

	for i, rawItem := range rawItems {
		itemBytes := bytes.TrimSpace(rawItem)
		if len(itemBytes) == 0 || itemBytes[0] != '{' {
			if fromEnvelope {
				// Preserve legacy envelope behavior: ignore non-object entries.
				continue
			}
			if bytes.Equal(itemBytes, []byte("null")) {
				return nil, &DriverError{
					Retryable: false,
					Message:   fmt.Sprintf("rest_api item[%d] missing primary key field %q", i, pkField),
				}
			}
			return nil, &DriverError{
				Retryable: false,
				Message:   fmt.Sprintf("invalid rest_api JSON array: item[%d] is not a JSON object", i),
			}
		}

		var (
			pkVal   string
			curVal  string
			deleted bool
		)
		if scanErr := scanTopLevelJSONObject(itemBytes, func(keyRaw []byte, hasEscape bool, val []byte) bool {
			if matchJSONKey(keyRaw, hasEscape, pkField) {
				if s, ok := jsonScalarToString(val); ok {
					pkVal = s
				}
			}
			if matchJSONKey(keyRaw, hasEscape, cursorField) {
				if s, ok := jsonScalarToString(val); ok {
					curVal = s
				}
			}
			if matchJSONKey(keyRaw, hasEscape, deletedField) {
				deleted = bytes.Equal(bytes.TrimSpace(val), []byte("true"))
			}
			return true
		}); scanErr != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("invalid rest_api item[%d]: %v", i, scanErr), Err: scanErr}
		}

		if pkVal == "" {
			return nil, &DriverError{
				Retryable: false,
				Message:   fmt.Sprintf("rest_api item[%d] missing primary key field %q", i, pkField),
			}
		}
		if deleted {
			deletedCount++
		}
		if curVal > maxCursor {
			maxCursor = curVal
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: pkVal,
			RawJSON:  itemBytes,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       pkVal,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(itemBytes, deleted),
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
