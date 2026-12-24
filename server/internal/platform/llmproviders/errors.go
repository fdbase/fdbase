package llmproviders

import (
	"errors"
	"fmt"
	"strings"
)

// DefaultAnthropicVersion is the default Anthropic API version header applied when
// callers do not supply an explicit anthropic-version header.
const DefaultAnthropicVersion = "2023-06-01"

// Machine error codes emitted by L2 provider protocol translation, paste parsing,
// model discovery, and connectivity probing. These match the frozen gateway codes
// defined by docs/INTELLIGENCE_FABRIC.md §5.3.2.
const (
	ErrCodeInvalidBaseURL       = "INVALID_BASE_URL"
	ErrCodeInvalidAPI           = "INVALID_API"
	ErrCodeInvalidModel         = "INVALID_MODEL"
	ErrCodeInvalidCompat        = "INVALID_COMPAT"
	ErrCodeInvalidReasoning     = "INVALID_REASONING"
	ErrCodeInvalidHeaders       = "INVALID_HEADERS"
	ErrCodeInvalidPasteInput    = "INVALID_PASTE_INPUT"
	ErrCodeInvalidFallbackChain = "INVALID_FALLBACK_CHAIN"

	ErrCodeProbeHTTP            = "PROBE_HTTP"
	ErrCodeProbeRedirect        = "PROBE_REDIRECT"
	ErrCodeProbeFailed          = "PROBE_FAILED"
	ErrCodeProbeBodyTooLarge    = "PROBE_BODY_TOO_LARGE"
	ErrCodeProbeTimeout         = "PROBE_TIMEOUT"
	ErrCodeDiscoverEmpty        = "DISCOVER_EMPTY"
	ErrCodeDiscoverNotJSON      = "DISCOVER_NOT_JSON"
	ErrCodeDiscoverHTTP         = "DISCOVER_HTTP"
	ErrCodeDiscoverBodyTooLarge = "DISCOVER_BODY_TOO_LARGE"

	ErrCodeAuthInvalid   = "AUTH_INVALID"
	ErrCodeModelNotFound = "MODEL_NOT_FOUND"
	ErrCodeRateLimited   = "RATE_LIMITED"
	ErrCodeSSRFBlocked   = "SSRF_BLOCKED"
)

// Error is the structured error returned by llmproviders protocol adapters,
// paste parsers, model discovery, and provider probes. L1 core/gateway maps it
// losslessly into *gateway.GatewayError.
type Error struct {
	OK      bool           `json:"ok"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Params  map[string]any `json:"params,omitempty"`
	Detail  string         `json:"detail,omitempty"`

	Status int
	Cause  error
}

// NewError creates a structured provider Error with the given machine code and message.
func NewError(code, message string) *Error {
	return &Error{
		OK:      false,
		Code:    code,
		Message: message,
	}
}

// WithParams attaches structured interpolation parameters (e.g. status, host).
func (e *Error) WithParams(params map[string]any) *Error {
	if e == nil {
		return nil
	}
	if len(params) > 0 {
		cp := make(map[string]any, len(params))
		for k, v := range params {
			cp[k] = v
		}
		e.Params = cp
	}
	return e
}

// WithDetail attaches non-sensitive diagnostic details for troubleshooting.
func (e *Error) WithDetail(detail string) *Error {
	if e == nil {
		return nil
	}
	e.Detail = detail
	return e
}

// WithCause wraps an underlying error for errors.Is / errors.As matching.
func (e *Error) WithCause(err error) *Error {
	if e == nil {
		return nil
	}
	e.Cause = err
	return e
}

// WithStatus explicitly overrides the HTTP status code.
func (e *Error) WithStatus(status int) *Error {
	if e == nil {
		return nil
	}
	e.Status = status
	return e
}

// Error implements the error interface.
func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return fmt.Sprintf("gateway [%s]: %s", e.Code, e.Message)
	}
	return fmt.Sprintf("gateway [%s]", e.Code)
}

// Unwrap returns the underlying cause error if present.
func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

// Is allows errors.Is matching against another *Error with the same Code.
func (e *Error) Is(target error) bool {
	if e == nil || target == nil {
		return false
	}
	if te, ok := target.(*Error); ok && te.Code != "" && te.Code == e.Code {
		return true
	}
	return false
}

// AsError extracts a *Error from err when present.
func AsError(err error) (*Error, bool) {
	if err == nil {
		return nil, false
	}
	var pe *Error
	if errors.As(err, &pe) {
		pe.OK = false
		return pe, true
	}
	return nil, false
}

// MaskAPIKey returns a redacted display mask (e.g. "sk-***xxxx") and never exposes the full secret.
// For comma/newline-separated key pools, masks the primary key.
func MaskAPIKey(plain string) string {
	s := strings.TrimSpace(plain)
	if s == "" {
		return ""
	}
	keys := SplitAPIKeys(s)
	if len(keys) > 1 {
		return maskSingleKey(keys[0])
	}
	if len(keys) == 1 {
		s = keys[0]
	}
	return maskSingleKey(s)
}

func maskSingleKey(s string) string {
	if s == "" {
		return ""
	}
	if len(s) <= 4 {
		return "****"
	}
	if strings.HasPrefix(s, "sk-") {
		if len(s) <= 7 {
			return "sk-***"
		}
		return "sk-***" + s[len(s)-4:]
	}
	if len(s) <= 6 {
		return "***"
	}
	return "***" + s[len(s)-4:]
}
