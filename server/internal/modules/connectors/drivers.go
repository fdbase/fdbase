package connectors

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Driver executes projection batch reads and optional external writebacks for a ConnectorDriverKind.
type Driver interface {
	Kind() extsdk.ConnectorDriverKind
	SyncBatch(ctx context.Context, src *ConnectorSource, secrets map[string]string, principal extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error)
	Writeback(ctx context.Context, src *ConnectorSource, secrets map[string]string, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
}

// WebhookDriver is optionally implemented by drivers that verify inbound webhooks and normalize CDC records.
type WebhookDriver interface {
	IngestWebhook(ctx context.Context, src *ConnectorSource, secrets map[string]string, principal extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error)
}

// SyncSession represents a run-scoped reusable upstream connection or HTTP keep-alive client.
// Drivers implementing SessionDriver avoid dialing fresh TCP/TLS/PG connections on every batch.
type SyncSession interface {
	SyncBatch(ctx context.Context, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error)
	Close(ctx context.Context) error
}

// SessionDriver is an optional interface implemented by Drivers that support run-scoped
// session reuse across multiple SyncBatch calls within a single TriggerSync run.
type SessionDriver interface {
	Driver
	OpenSyncSession(ctx context.Context, src *ConnectorSource, secrets map[string]string, principal extsdk.Principal) (SyncSession, error)
}

// WritebackSession represents a batch-scoped reusable pooled client/connection for a single
// connector source. Implementations MUST be safe for concurrent Writeback calls from bounded workers.
type WritebackSession interface {
	Writeback(ctx context.Context, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error)
	Close(ctx context.Context) error
}

// WritebackSessionDriver is an optional interface implemented by Drivers that support
// reusing a single pooled client/connection across a grouped batch of concurrent writebacks.
type WritebackSessionDriver interface {
	Driver
	OpenWritebackSession(ctx context.Context, src *ConnectorSource, secrets map[string]string) (WritebackSession, error)
}

// DriverError wraps an upstream driver error with explicit retryability metadata.
type DriverError struct {
	Retryable bool
	Message   string
	Err       error
}

func (e *DriverError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Err != nil {
		return e.Err.Error()
	}
	return "connector driver error"
}

func (e *DriverError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Err
}

// IsRetryableDriverError reports whether err should be retried by the writeback outbox worker.
func IsRetryableDriverError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, ErrEgressDenied) ||
		errors.Is(err, ErrInvalidInput) || errors.Is(err, ErrWritebackUnsupported) ||
		errors.Is(err, ErrStaleETag) || errors.Is(err, ErrSyncPaused) ||
		errors.Is(err, ErrWebhookUnauthorized) || errors.Is(err, ErrWebhookReplay) ||
		errors.Is(err, ErrAutoApproveDenied) || errors.Is(err, ErrAutoApprovePayloadTooLarge) {
		return false
	}
	var de *DriverError
	if errors.As(err, &de) {
		return de.Retryable
	}
	return true
}

// ValidateEgressDomain enforces that targetHost matches at least one entry in allowedDomains
// when allowedDomains is non-empty. Supports exact match ("api.erp.example.com") and leading
// wildcard ("*.erp.example.com").
func ValidateEgressDomain(targetHost string, allowedDomains []string) error {
	if len(allowedDomains) == 0 {
		return nil
	}
	host := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(targetHost), "."))
	if host == "" {
		return fmt.Errorf("%w: target host is empty", ErrEgressDenied)
	}
	for _, raw := range allowedDomains {
		pat := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if pat == "" {
			continue
		}
		if pat == host {
			return nil
		}
		if strings.HasPrefix(pat, "*.") {
			suffix := pat[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return nil
			}
		}
	}
	return fmt.Errorf("%w: host %q is not in egress_domains %v", ErrEgressDenied, host, allowedDomains)
}

// ValidateEndpointURL enforces both L1 platform/netsec SSRF rules and connector egressDomains.
func ValidateEndpointURL(rawURL string, policy netsec.Policy, egressDomains []string) (*url.URL, error) {
	u, err := policy.ValidateURL(rawURL)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if err := ValidateEgressDomain(u.Hostname(), egressDomains); err != nil {
		return nil, err
	}
	return u, nil
}

var volatileChecksumKeys = map[string]bool{
	"synced_at":       true,
	"source_checksum": true,
	"sync_run_id":     true,
	"fetched_at":      true,
	"origin_tag":      true,
	"_origin_tag":     true,
	"source_etag":     true,
}

var (
	checksumPrefixFalse = []byte(`{"deleted":false,"payload":`)
	checksumPrefixTrue  = []byte(`{"deleted":true,"payload":`)
	checksumEmptyObj    = []byte(`{}`)
	checksumSuffix      = []byte(`}`)
)

// ComputeRecordChecksum computes a deterministic, normalized SHA-256 hex digest over a record
// payload after stripping volatile sync metadata keys so identical logical states short-circuit cleanly.
func ComputeRecordChecksum(payload map[string]any, deleted bool) string {
	norm := normalizeChecksumMap(payload, 0)
	b, err := json.Marshal(struct {
		Deleted bool           `json:"deleted"`
		Payload map[string]any `json:"payload"`
	}{
		Deleted: deleted,
		Payload: norm,
	})
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func normalizeChecksumMap(in map[string]any, depth int) map[string]any {
	out := make(map[string]any, len(in))
	if in == nil || depth > 16 {
		return out
	}
	for k, v := range in {
		if depth == 0 && volatileChecksumKeys[strings.ToLower(strings.TrimSpace(k))] {
			continue
		}
		out[k] = normalizeChecksumValue(v, depth+1)
	}
	return out
}

func normalizeChecksumValue(v any, depth int) any {
	if v == nil || depth > 16 {
		return nil
	}
	switch val := v.(type) {
	case map[string]any:
		return normalizeChecksumMap(val, depth)
	case []any:
		cp := make([]any, len(val))
		for i, item := range val {
			cp[i] = normalizeChecksumValue(item, depth+1)
		}
		return cp
	case json.Number:
		if f, err := val.Float64(); err == nil {
			return f
		}
		return val.String()
	case int:
		return float64(val)
	case int32:
		return float64(val)
	case int64:
		return float64(val)
	case uint:
		return float64(val)
	case uint64:
		return float64(val)
	case float32:
		return float64(val)
	default:
		return v
	}
}

func scrubSecrets(msg string, secrets map[string]string) string {
	return extsdk.ScrubSecrets(msg, secrets)
}

// ComputeRecordChecksumRaw computes a deterministic SHA-256 hex digest directly over raw JSON
// payload bytes without Unmarshal->Marshal overhead. Matches ComputeRecordChecksum output
// when rawJSON is canonical JSON marshaled from a map.
func ComputeRecordChecksumRaw(rawJSON []byte, deleted bool) string {
	prefix := checksumPrefixFalse
	if deleted {
		prefix = checksumPrefixTrue
	}
	trimmed := bytes.TrimSpace(rawJSON)
	if len(trimmed) == 0 {
		trimmed = checksumEmptyObj
	}
	totalLen := len(prefix) + len(trimmed) + len(checksumSuffix)
	var sum [sha256.Size]byte
	if totalLen <= 4096 {
		var stackBuf [4096]byte
		n := copy(stackBuf[:], prefix)
		n += copy(stackBuf[n:], trimmed)
		n += copy(stackBuf[n:], checksumSuffix)
		sum = sha256.Sum256(stackBuf[:n])
	} else {
		h := sha256.New()
		h.Write(prefix)
		h.Write(trimmed)
		h.Write(checksumSuffix)
		h.Sum(sum[:0])
	}
	return hex.EncodeToString(sum[:])
}

// scanTopLevelJSONObject scans top-level key/value pairs of a JSON object without
// allocating map[string]any or decoding nested values. keyRaw includes surrounding quotes;
// val is the raw JSON token slice for that key. Returning false stops scanning early.
func scanTopLevelJSONObject(raw []byte, visit func(keyRaw []byte, hasEscape bool, val []byte) bool) error {
	n := len(raw)
	i := skipJSONSpace(raw, 0)
	if i >= n || raw[i] != '{' {
		return errors.New("not a JSON object")
	}
	i = skipJSONSpace(raw, i+1)
	if i < n && raw[i] == '}' {
		return nil
	}
	for i < n {
		if raw[i] != '"' {
			return errors.New("expected JSON string key")
		}
		keyStart := i
		keyEnd, hasEscape, err := scanJSONString(raw, i)
		if err != nil {
			return err
		}
		i = skipJSONSpace(raw, keyEnd)
		if i >= n || raw[i] != ':' {
			return errors.New("expected ':' after JSON key")
		}
		i = skipJSONSpace(raw, i+1)
		if i >= n {
			return errors.New("unexpected end of JSON value")
		}
		valStart := i
		valEnd, err := scanJSONValue(raw, i)
		if err != nil {
			return err
		}
		if !visit(raw[keyStart:keyEnd], hasEscape, raw[valStart:valEnd]) {
			return nil
		}
		i = skipJSONSpace(raw, valEnd)
		if i >= n {
			return errors.New("unexpected end of JSON object")
		}
		if raw[i] == '}' {
			return nil
		}
		if raw[i] != ',' {
			return errors.New("expected ',' or '}' in JSON object")
		}
		i = skipJSONSpace(raw, i+1)
	}
	return errors.New("unterminated JSON object")
}

func matchJSONKey(keyRaw []byte, hasEscape bool, target string) bool {
	if !hasEscape {
		inner := keyRaw[1 : len(keyRaw)-1]
		return len(inner) == len(target) && string(inner) == target
	}
	var unescaped string
	if err := json.Unmarshal(keyRaw, &unescaped); err != nil {
		return false
	}
	return unescaped == target
}

func extractTopLevelJSONString(raw []byte, targetKey string) string {
	if len(raw) == 0 || targetKey == "" {
		return ""
	}
	var out string
	_ = scanTopLevelJSONObject(raw, func(keyRaw []byte, hasEscape bool, val []byte) bool {
		if matchJSONKey(keyRaw, hasEscape, targetKey) {
			if s, ok := jsonScalarToString(val); ok {
				out = s
			}
			return false
		}
		return true
	})
	return out
}

func jsonScalarToString(val []byte) (string, bool) {
	v := bytes.TrimSpace(val)
	if len(v) == 0 || bytes.Equal(v, []byte("null")) {
		return "", false
	}
	if v[0] == '"' {
		if len(v) < 2 || v[len(v)-1] != '"' {
			return "", false
		}
		if bytes.IndexByte(v, '\\') < 0 {
			return strings.TrimSpace(string(v[1 : len(v)-1])), true
		}
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return "", false
		}
		return strings.TrimSpace(s), true
	}
	return strings.TrimSpace(string(v)), true
}

func skipJSONSpace(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONString(b []byte, start int) (end int, hasEscape bool, err error) {
	n := len(b)
	if start >= n || b[start] != '"' {
		return 0, false, errors.New("expected '\"'")
	}
	for i := start + 1; i < n; i++ {
		switch b[i] {
		case '\\':
			hasEscape = true
			i++
			if i >= n {
				return 0, true, errors.New("unterminated JSON escape")
			}
		case '"':
			return i + 1, hasEscape, nil
		}
	}
	return 0, hasEscape, errors.New("unterminated JSON string")
}

func scanJSONValue(b []byte, start int) (int, error) {
	n := len(b)
	if start >= n {
		return 0, errors.New("unexpected end of JSON")
	}
	switch b[start] {
	case '"':
		end, _, err := scanJSONString(b, start)
		return end, err
	case '{', '[':
		depth := 1
		for i := start + 1; i < n; {
			switch b[i] {
			case '"':
				end, _, err := scanJSONString(b, i)
				if err != nil {
					return 0, err
				}
				i = end
			case '{', '[':
				depth++
				i++
			case '}', ']':
				depth--
				i++
				if depth == 0 {
					return i, nil
				}
			default:
				i++
			}
		}
		return 0, errors.New("unterminated JSON container")
	default:
		i := start
		for i < n {
			switch b[i] {
			case ' ', '\t', '\r', '\n', ',', '}', ']':
				if i == start {
					return 0, errors.New("empty JSON value")
				}
				return i, nil
			default:
				i++
			}
		}
		return i, nil
	}
}
func configString(cfg map[string]any, key string) string {
	if cfg == nil {
		return ""
	}
	v, ok := cfg[key]
	if !ok || v == nil {
		return ""
	}
	s, ok := v.(string)
	if ok {
		return strings.TrimSpace(s)
	}
	return strings.TrimSpace(fmt.Sprintf("%v", v))
}

func configInt(cfg map[string]any, key string, fallback int) int {
	if cfg == nil {
		return fallback
	}
	v, ok := cfg[key]
	if !ok || v == nil {
		return fallback
	}
	switch n := v.(type) {
	case int:
		return n
	case int64:
		return int(n)
	case float64:
		return int(n)
	default:
		return fallback
	}
}

func configBool(cfg map[string]any, key string) bool {
	if cfg == nil {
		return false
	}
	v, ok := cfg[key]
	if !ok || v == nil {
		return false
	}
	b, ok := v.(bool)
	return ok && b
}
