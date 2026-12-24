package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/realchendahuang/fdbase/server/internal/platform/llmproviders"
)

// 29 frozen machine error codes defined by docs/INTELLIGENCE_FABRIC.md §5.3.2.
// Never rename or remove these constants; frontend i18n keys directly map err.<CODE>.
const (
	// Validation errors (8)
	ErrCodeInvalidBaseURL       = "INVALID_BASE_URL"
	ErrCodeInvalidAPI           = "INVALID_API"
	ErrCodeInvalidModel         = "INVALID_MODEL"
	ErrCodeInvalidCompat        = "INVALID_COMPAT"
	ErrCodeInvalidReasoning     = "INVALID_REASONING"
	ErrCodeInvalidHeaders       = "INVALID_HEADERS"
	ErrCodeInvalidPasteInput    = "INVALID_PASTE_INPUT"
	ErrCodeInvalidFallbackChain = "INVALID_FALLBACK_CHAIN"

	// Storage & concurrency errors (5)
	ErrCodeProviderNotFound      = "PROVIDER_NOT_FOUND"
	ErrCodeAliasNotFound         = "ALIAS_NOT_FOUND"
	ErrCodeSettingsConflict      = "SETTINGS_CONFLICT"
	ErrCodeSaveVerifyFailed      = "SAVE_VERIFY_FAILED"
	ErrCodeCredentialWriteFailed = "CREDENTIAL_WRITE_FAILED"

	// Probe & discovery errors (9)
	ErrCodeProbeHTTP            = "PROBE_HTTP"
	ErrCodeProbeRedirect        = "PROBE_REDIRECT"
	ErrCodeProbeFailed          = "PROBE_FAILED"
	ErrCodeProbeBodyTooLarge    = "PROBE_BODY_TOO_LARGE"
	ErrCodeProbeTimeout         = "PROBE_TIMEOUT"
	ErrCodeDiscoverEmpty        = "DISCOVER_EMPTY"
	ErrCodeDiscoverNotJSON      = "DISCOVER_NOT_JSON"
	ErrCodeDiscoverHTTP         = "DISCOVER_HTTP"
	ErrCodeDiscoverBodyTooLarge = "DISCOVER_BODY_TOO_LARGE"

	// Auth, governance & secure routing errors (7)
	ErrCodeAuthInvalid        = "AUTH_INVALID"
	ErrCodeModelNotFound      = "MODEL_NOT_FOUND"
	ErrCodeQuotaExceeded      = "QUOTA_EXCEEDED"
	ErrCodeRateLimited        = "RATE_LIMITED"
	ErrCodeSSRFBlocked        = "SSRF_BLOCKED"
	ErrCodePIIBlocked         = "PII_BLOCKED"
	ErrCodeLocalOnlyViolation = "LOCAL_ONLY_VIOLATION"
)

// Additional sentinel errors for idiomatic errors.Is checks across control plane callers.
var (
	ErrSettingsConflict = errors.New("gateway: settings revision conflict")
	ErrRateLimited      = errors.New("gateway: rate limited")
	ErrQuotaExceeded    = errors.New("gateway: quota exceeded")
	ErrPIIBlocked       = errors.New("gateway: request blocked by PII guard")
	ErrSSRFBlocked      = errors.New("gateway: upstream blocked by SSRF policy")
)

var frozenErrorCodes = []string{
	ErrCodeInvalidBaseURL,
	ErrCodeInvalidAPI,
	ErrCodeInvalidModel,
	ErrCodeInvalidCompat,
	ErrCodeInvalidReasoning,
	ErrCodeInvalidHeaders,
	ErrCodeInvalidPasteInput,
	ErrCodeInvalidFallbackChain,

	ErrCodeProviderNotFound,
	ErrCodeAliasNotFound,
	ErrCodeSettingsConflict,
	ErrCodeSaveVerifyFailed,
	ErrCodeCredentialWriteFailed,

	ErrCodeProbeHTTP,
	ErrCodeProbeRedirect,
	ErrCodeProbeFailed,
	ErrCodeProbeBodyTooLarge,
	ErrCodeProbeTimeout,
	ErrCodeDiscoverEmpty,
	ErrCodeDiscoverNotJSON,
	ErrCodeDiscoverHTTP,
	ErrCodeDiscoverBodyTooLarge,

	ErrCodeAuthInvalid,
	ErrCodeModelNotFound,
	ErrCodeQuotaExceeded,
	ErrCodeRateLimited,
	ErrCodeSSRFBlocked,
	ErrCodePIIBlocked,
	ErrCodeLocalOnlyViolation,
}

// FrozenErrorCodes returns a copy of all 29 frozen gateway machine error codes.
func FrozenErrorCodes() []string {
	out := make([]string, len(frozenErrorCodes))
	copy(out, frozenErrorCodes)
	return out
}

// GatewayError is the canonical JSON error envelope returned by gateway management,
// probe, discovery, paste-parse, and secure routing endpoints.
type GatewayError struct {
	OK      bool           `json:"ok"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Params  map[string]any `json:"params,omitempty"`
	Detail  string         `json:"detail,omitempty"`

	status int
	cause  error
}

// NewGatewayError creates a structured GatewayError with the given frozen code and message.
func NewGatewayError(code, message string) *GatewayError {
	return &GatewayError{
		OK:      false,
		Code:    code,
		Message: message,
	}
}

// WithParams attaches structured interpolation parameters (e.g. status, host, revision).
func (e *GatewayError) WithParams(params map[string]any) *GatewayError {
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
func (e *GatewayError) WithDetail(detail string) *GatewayError {
	if e == nil {
		return nil
	}
	e.Detail = detail
	return e
}

// WithCause wraps an underlying error for errors.Is / errors.As matching.
func (e *GatewayError) WithCause(err error) *GatewayError {
	if e == nil {
		return nil
	}
	e.cause = err
	return e
}

// WithStatus explicitly overrides the HTTP status code returned by HTTPStatus().
func (e *GatewayError) WithStatus(status int) *GatewayError {
	if e == nil {
		return nil
	}
	e.status = status
	return e
}

// Error implements the error interface.
func (e *GatewayError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return fmt.Sprintf("gateway [%s]: %s", e.Code, e.Message)
	}
	return fmt.Sprintf("gateway [%s]", e.Code)
}

// Unwrap returns the underlying sentinel or wrapped error so existing callers using
// errors.Is(err, ErrInvalid / ErrNotFound / ErrConflict / ErrLocalOnlyViolation / ...) keep working.
func (e *GatewayError) Unwrap() error {
	if e == nil {
		return nil
	}
	if e.cause != nil {
		return e.cause
	}
	return sentinelForCode(e.Code)
}

// Is allows errors.Is(err, target) to match both the explicit cause and the canonical sentinel for e.Code.
func (e *GatewayError) Is(target error) bool {
	if e == nil || target == nil {
		return false
	}
	if sentinel := sentinelForCode(e.Code); sentinel != nil && errors.Is(sentinel, target) {
		return true
	}
	if te, ok := target.(*GatewayError); ok && te.Code != "" && te.Code == e.Code {
		return true
	}
	return false
}

// HTTPStatus maps the frozen machine error code to its standard HTTP status code.
func (e *GatewayError) HTTPStatus() int {
	if e == nil {
		return http.StatusOK
	}
	if e.status > 0 {
		return e.status
	}
	return HTTPStatusForCode(e.Code)
}

// HTTPStatusForCode returns the canonical HTTP status code for a frozen machine error code.
func HTTPStatusForCode(code string) int {
	switch code {
	case ErrCodeInvalidBaseURL,
		ErrCodeInvalidAPI,
		ErrCodeInvalidModel,
		ErrCodeInvalidCompat,
		ErrCodeInvalidReasoning,
		ErrCodeInvalidHeaders,
		ErrCodeInvalidPasteInput,
		ErrCodeInvalidFallbackChain:
		return http.StatusBadRequest

	case ErrCodeProviderNotFound,
		ErrCodeAliasNotFound,
		ErrCodeModelNotFound:
		return http.StatusNotFound

	case ErrCodeSettingsConflict:
		return http.StatusConflict

	case ErrCodeAuthInvalid:
		return http.StatusUnauthorized

	case ErrCodeSSRFBlocked,
		ErrCodeLocalOnlyViolation:
		return http.StatusForbidden

	case ErrCodePIIBlocked:
		return http.StatusUnprocessableEntity

	case ErrCodeQuotaExceeded:
		return http.StatusPaymentRequired

	case ErrCodeRateLimited:
		return http.StatusTooManyRequests

	case ErrCodeProbeTimeout:
		return http.StatusGatewayTimeout

	case ErrCodeProbeHTTP,
		ErrCodeProbeRedirect,
		ErrCodeProbeFailed,
		ErrCodeProbeBodyTooLarge,
		ErrCodeDiscoverEmpty,
		ErrCodeDiscoverNotJSON,
		ErrCodeDiscoverHTTP,
		ErrCodeDiscoverBodyTooLarge:
		return http.StatusBadGateway

	case ErrCodeSaveVerifyFailed,
		ErrCodeCredentialWriteFailed:
		return http.StatusInternalServerError

	default:
		return http.StatusInternalServerError
	}
}

func sentinelForCode(code string) error {
	switch code {
	case ErrCodeInvalidBaseURL,
		ErrCodeInvalidAPI,
		ErrCodeInvalidModel,
		ErrCodeInvalidCompat,
		ErrCodeInvalidReasoning,
		ErrCodeInvalidHeaders,
		ErrCodeInvalidPasteInput,
		ErrCodeInvalidFallbackChain:
		return ErrInvalid
	case ErrCodeProviderNotFound, ErrCodeAliasNotFound:
		return ErrNotFound
	case ErrCodeModelNotFound:
		return ErrModelNotFound
	case ErrCodeSettingsConflict:
		return ErrSettingsConflict
	case ErrCodeLocalOnlyViolation:
		return ErrLocalOnlyViolation
	case ErrCodeRateLimited:
		return ErrRateLimited
	case ErrCodeQuotaExceeded:
		return ErrQuotaExceeded
	case ErrCodePIIBlocked:
		return ErrPIIBlocked
	case ErrCodeSSRFBlocked:
		return ErrSSRFBlocked
	default:
		return nil
	}
}

// AsGatewayError extracts a *GatewayError from err, or wraps known gateway sentinel errors
// into their canonical *GatewayError representation.
func AsGatewayError(err error) (*GatewayError, bool) {
	if err == nil {
		return nil, false
	}
	var ge *GatewayError
	if errors.As(err, &ge) {
		ge.OK = false
		return ge, true
	}
	var pe *llmproviders.Error
	if errors.As(err, &pe) {
		return providerErrorToGatewayError(pe), true
	}
	switch {
	case errors.Is(err, ErrLocalOnlyViolation):
		return NewGatewayError(ErrCodeLocalOnlyViolation, err.Error()).WithCause(err), true
	case errors.Is(err, ErrSettingsConflict):
		return NewGatewayError(ErrCodeSettingsConflict, err.Error()).WithCause(err), true
	case errors.Is(err, ErrModelNotFound):
		return NewGatewayError(ErrCodeModelNotFound, err.Error()).WithCause(err), true
	case errors.Is(err, ErrRateLimited):
		return NewGatewayError(ErrCodeRateLimited, err.Error()).WithCause(err), true
	case errors.Is(err, ErrQuotaExceeded):
		return NewGatewayError(ErrCodeQuotaExceeded, err.Error()).WithCause(err), true
	case errors.Is(err, ErrPIIBlocked):
		return NewGatewayError(ErrCodePIIBlocked, err.Error()).WithCause(err), true
	case errors.Is(err, ErrSSRFBlocked):
		return NewGatewayError(ErrCodeSSRFBlocked, err.Error()).WithCause(err), true
	case errors.Is(err, ErrNotFound):
		return NewGatewayError(ErrCodeProviderNotFound, err.Error()).WithCause(err), true
	case errors.Is(err, ErrConflict):
		return NewGatewayError(ErrCodeSettingsConflict, err.Error()).WithCause(err), true
	case errors.Is(err, ErrInvalid):
		return NewGatewayError(ErrCodeInvalidAPI, err.Error()).WithCause(err), true
	default:
		return nil, false
	}
}

// WriteError writes err as a canonical JSON GatewayError envelope with its mapped HTTP status code.
func WriteError(w http.ResponseWriter, err error) {
	if w == nil || err == nil {
		return
	}
	ge, ok := AsGatewayError(err)
	if !ok {
		ge = NewGatewayError(ErrCodeProbeFailed, err.Error()).WithStatus(http.StatusInternalServerError)
	}
	ge.OK = false
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(ge.HTTPStatus())
	_ = json.NewEncoder(w).Encode(ge)
}
