package connectors

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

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

const fixedWidthRFC3339NanoUTC = "2006-01-02T15:04:05.000000000Z"

// formatConnectorTimestamp formats t in fixed-width 9-digit fractional UTC RFC3339Nano
// so timestamps are both valid RFC3339Nano and strictly monotonic when compared.
func formatConnectorTimestamp(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(fixedWidthRFC3339NanoUTC)
}

func parseConnectorTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

// compareConnectorTimestamps compares two RFC3339/RFC3339Nano timestamps chronologically
// (avoiding the lexical bug where "10:00:00.5Z" < "10:00:00Z" because '.' < 'Z').
// Empty strings sort before non-empty timestamps; unparseable strings fall back to lexical order.
func compareConnectorTimestamps(a, b string) int {
	a = strings.TrimSpace(a)
	b = strings.TrimSpace(b)
	if a == b {
		return 0
	}
	if a == "" {
		return -1
	}
	if b == "" {
		return 1
	}
	ta, okA := parseConnectorTimestamp(a)
	tb, okB := parseConnectorTimestamp(b)
	if okA && okB {
		switch {
		case ta.Before(tb):
			return -1
		case ta.After(tb):
			return 1
		default:
			return 0
		}
	}
	return strings.Compare(a, b)
}
