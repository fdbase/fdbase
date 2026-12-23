package httpx

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// ErrorStatusMapper returns an HTTP status code (>0) for module-specific sentinel errors,
// or 0 if the error is not recognized by this mapper.
type ErrorStatusMapper func(err error) int

// CodedErrorMapper maps a module-specific sentinel error to an HTTP status code (>0)
// and an optional stable machine-readable error code.
// Returning status <= 0 and an empty code indicates the error is not recognized.
// When status > 0 and code is empty, MapErrCode falls back to the status-derived code.
type CodedErrorMapper func(err error) (status int, code string)

// HTTPStatusError is an optional interface that domain errors may implement to self-describe
// their HTTP status code without coupling httpx to Layer 3 modules.
type HTTPStatusError interface {
	error
	HTTPStatus() int
}

// CodedError is an optional interface that domain errors may implement to self-describe
// their stable machine-readable error code without coupling httpx to Layer 3 modules.
type CodedError interface {
	error
	ErrorCode() string
}

type registeredErrorMapper struct {
	id uint64
	fn CodedErrorMapper
}

var (
	errMappersMu sync.RWMutex
	errMapperSeq uint64
	errMappers   []registeredErrorMapper
)

// RegisterErrorMapper registers a module-specific error-to-HTTP-status mapper.
// Each internal/api/<module> package calls this from init() so httpx and internal/server
// never need to import optional modules directly.
func RegisterErrorMapper(fn ErrorStatusMapper) {
	if fn == nil {
		return
	}
	RegisterCodedErrorMapper(func(err error) (int, string) {
		return fn(err), ""
	})
}

// RegisterCodedErrorMapper registers a module-specific error-to-(HTTP status, error code) mapper
// and returns an idempotent unregister function.
// Mappers are evaluated in registration order after built-in Layer 1/2 sentinels;
// the first mapper recognizing an error wins.
func RegisterCodedErrorMapper(fn CodedErrorMapper) func() {
	if fn == nil {
		return func() {}
	}
	errMappersMu.Lock()
	errMapperSeq++
	id := errMapperSeq
	next := make([]registeredErrorMapper, len(errMappers)+1)
	copy(next, errMappers)
	next[len(errMappers)] = registeredErrorMapper{id: id, fn: fn}
	errMappers = next
	errMappersMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			errMappersMu.Lock()
			filtered := make([]registeredErrorMapper, 0, len(errMappers))
			for _, m := range errMappers {
				if m.id != id {
					filtered = append(filtered, m)
				}
			}
			errMappers = filtered
			errMappersMu.Unlock()
		})
	}
}

func snapshotErrorMappers() []registeredErrorMapper {
	errMappersMu.RLock()
	mappers := errMappers
	errMappersMu.RUnlock()
	return mappers
}

// MapErrStatus maps core, platform, and registered module sentinel errors to HTTP status codes.
func MapErrStatus(err error) int {
	if err == nil {
		return http.StatusOK
	}
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		return ge.HTTPStatus()
	}
	switch {
	case errors.Is(err, auth.ErrAlreadyInitialized):
		return http.StatusGone
	case errors.Is(err, auth.ErrInvalidCredentials),
		errors.Is(err, auth.ErrUserDisabled),
		errors.Is(err, auth.ErrUnauthorized),
		errors.Is(err, auth.ErrInvalidChallenge),
		errors.Is(err, auth.ErrOIDCInvalidToken),
		errors.Is(err, gateway.ErrRunTokenInvalid),
		errors.Is(err, gateway.ErrRunTokenExpired),
		errors.Is(err, gateway.ErrRunTokenRevoked),
		errors.Is(err, bridge.ErrInvalidSignature),
		errors.Is(err, bridge.ErrTimestampOutOfWindow):
		return http.StatusUnauthorized
	case errors.Is(err, auth.ErrForbidden),
		errors.Is(err, auth.ErrCSRFMismatch),
		errors.Is(err, auth.ErrPasswordChangeRequired),
		errors.Is(err, auth.ErrOIDCProviderDisabled),
		errors.Is(err, auth.ErrOIDCProvisionDisabled),
		errors.Is(err, approvals.ErrSelfApprovalForbidden),
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked):
		return http.StatusForbidden
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return http.StatusPaymentRequired
	case errors.Is(err, gateway.ErrPIIBlocked):
		return http.StatusUnprocessableEntity
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return http.StatusTooManyRequests
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return http.StatusNotFound
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, approvals.ErrAlreadyDecided),
		errors.Is(err, approvals.ErrExpired),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return http.StatusConflict
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrPasswordNotConfigured),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return http.StatusBadRequest
	case errors.Is(err, auth.ErrOIDCVaultRequired),
		errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return http.StatusServiceUnavailable
	}

	for _, m := range snapshotErrorMappers() {
		if status, _ := m.fn(err); status > 0 {
			return status
		}
	}
	var hse HTTPStatusError
	if errors.As(err, &hse) && hse != nil {
		if status := hse.HTTPStatus(); status > 0 {
			return status
		}
	}
	return http.StatusInternalServerError
}

// gatewayStatusError implements huma.StatusError + huma.ContentTypeFilter so Huma serializes
// gateway errors into the frozen JSON envelope {ok:false, code, message, params, detail}.
type gatewayStatusError struct {
	OK      bool           `json:"ok"`
	Code    string         `json:"code"`
	Message string         `json:"message"`
	Params  map[string]any `json:"params,omitempty"`
	Detail  string         `json:"detail,omitempty"`

	status int
}

func (e *gatewayStatusError) GetStatus() int {
	if e == nil || e.status <= 0 {
		return http.StatusInternalServerError
	}
	return e.status
}

func (e *gatewayStatusError) Error() string {
	if e == nil {
		return ""
	}
	return e.Message
}

func (e *gatewayStatusError) ContentType(_ string) string {
	return "application/json"
}

func GatewayErrorToHuma(ge *gateway.GatewayError) error {
	if ge == nil {
		return nil
	}
	return &gatewayStatusError{
		OK:      false,
		Code:    ge.Code,
		Message: ge.Message,
		Params:  ge.Params,
		Detail:  ge.Detail,
		status:  ge.HTTPStatus(),
	}
}

// ProblemError extends Huma's RFC 9457 ErrorModel with a stable machine-readable error code
// so frontends can map domain errors to localized human copy without parsing raw Go error strings.
type ProblemError struct {
	huma.ErrorModel
	Code string `json:"code,omitempty"`
}

// NewCodedError creates an RFC 9457 ProblemError carrying an explicit HTTP status,
// stable machine-readable code (falling back to mapStatusToErrCode when empty),
// and diagnostic detail while preserving 100% Huma StatusError/ContentTypeFilter compatibility.
func NewCodedError(status int, code string, detail string) error {
	if status <= 0 {
		status = http.StatusInternalServerError
	}
	trimmedCode := strings.TrimSpace(code)
	if trimmedCode == "" {
		trimmedCode = mapStatusToErrCode(status)
	}
	return &ProblemError{
		ErrorModel: huma.ErrorModel{
			Title:  http.StatusText(status),
			Status: status,
			Detail: detail,
		},
		Code: trimmedCode,
	}
}

// MapErrCode maps core, platform, gateway, and registered module errors to stable machine-readable error codes.
func MapErrCode(err error) string {
	if err == nil {
		return ""
	}
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil && strings.TrimSpace(ge.Code) != "" {
		return strings.TrimSpace(ge.Code)
	}
	switch {
	case errors.Is(err, auth.ErrAlreadyInitialized):
		return "ALREADY_INITIALIZED"
	case errors.Is(err, auth.ErrInvalidCredentials):
		return "AUTH_INVALID_CREDENTIALS"
	case errors.Is(err, auth.ErrUserDisabled):
		return "AUTH_USER_DISABLED"
	case errors.Is(err, auth.ErrUnauthorized),
		errors.Is(err, auth.ErrInvalidChallenge),
		errors.Is(err, auth.ErrOIDCInvalidToken),
		errors.Is(err, gateway.ErrRunTokenInvalid),
		errors.Is(err, gateway.ErrRunTokenExpired),
		errors.Is(err, gateway.ErrRunTokenRevoked),
		errors.Is(err, bridge.ErrInvalidSignature),
		errors.Is(err, bridge.ErrTimestampOutOfWindow):
		return "AUTH_UNAUTHORIZED"
	case errors.Is(err, auth.ErrPasswordChangeRequired):
		return "AUTH_PASSWORD_CHANGE_REQUIRED"
	case errors.Is(err, auth.ErrCSRFMismatch):
		return "AUTH_CSRF_MISMATCH"
	case errors.Is(err, auth.ErrOIDCProviderDisabled),
		errors.Is(err, auth.ErrOIDCProvisionDisabled):
		return "AUTH_OIDC_DISABLED"
	case errors.Is(err, approvals.ErrSelfApprovalForbidden):
		return "APPROVAL_SELF_APPROVAL_FORBIDDEN"
	case errors.Is(err, auth.ErrForbidden),
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked):
		return "FORBIDDEN"
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return "QUOTA_EXCEEDED"
	case errors.Is(err, gateway.ErrPIIBlocked):
		return "PII_BLOCKED"
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return "RATE_LIMITED"
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return "NOT_FOUND"
	case errors.Is(err, approvals.ErrAlreadyDecided):
		return "APPROVAL_ALREADY_DECIDED"
	case errors.Is(err, approvals.ErrExpired):
		return "APPROVAL_EXPIRED"
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return "CONFLICT"
	case errors.Is(err, auth.ErrPasswordNotConfigured):
		return "AUTH_PASSWORD_NOT_CONFIGURED"
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return "INVALID_INPUT"
	case errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return "DATABASE_REQUIRED"
	case errors.Is(err, auth.ErrOIDCVaultRequired):
		return "SERVICE_UNAVAILABLE"
	}

	for _, m := range snapshotErrorMappers() {
		status, code := m.fn(err)
		trimmed := strings.TrimSpace(code)
		if trimmed != "" {
			return trimmed
		}
		if status > 0 {
			return mapStatusToErrCode(status)
		}
	}
	var ce CodedError
	if errors.As(err, &ce) && ce != nil {
		if trimmed := strings.TrimSpace(ce.ErrorCode()); trimmed != "" {
			return trimmed
		}
	}
	return mapStatusToErrCode(MapErrStatus(err))
}

func mapStatusToErrCode(status int) string {
	switch status {
	case http.StatusUnauthorized:
		return "AUTH_UNAUTHORIZED"
	case http.StatusForbidden:
		return "FORBIDDEN"
	case http.StatusNotFound:
		return "NOT_FOUND"
	case http.StatusConflict:
		return "CONFLICT"
	case http.StatusRequestEntityTooLarge:
		return "PAYLOAD_TOO_LARGE"
	case http.StatusTooManyRequests:
		return "RATE_LIMITED"
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		return "INVALID_INPUT"
	case http.StatusBadGateway, http.StatusGatewayTimeout:
		return "UPSTREAM_UNAVAILABLE"
	case http.StatusServiceUnavailable:
		return "SERVICE_UNAVAILABLE"
	case http.StatusInsufficientStorage:
		return "STORAGE_FULL"
	default:
		return "INTERNAL_ERROR"
	}
}

func MapErr(err error) error {
	if err == nil {
		return nil
	}
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		return GatewayErrorToHuma(ge)
	}
	status := MapErrStatus(err)
	return &ProblemError{
		ErrorModel: huma.ErrorModel{
			Title:  http.StatusText(status),
			Status: status,
			Detail: err.Error(),
		},
		Code: MapErrCode(err),
	}
}

func MapGatewayErr(err error) error {
	if err == nil {
		return nil
	}
	if ge, ok := gateway.AsGatewayError(err); ok {
		return GatewayErrorToHuma(ge)
	}
	return MapErr(err)
}

func WriteRawErr(w http.ResponseWriter, err error) {
	status := MapErrStatus(err)
	code := MapErrCode(err)
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, msg)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	payload := map[string]string{"error": msg}
	if code != "" {
		payload["code"] = code
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func WriteHumaOrPlainErr(w http.ResponseWriter, err error) {
	var se huma.StatusError
	status := http.StatusInternalServerError
	if errors.As(err, &se) {
		status = se.GetStatus()
	}
	code := ""
	var pe *ProblemError
	if errors.As(err, &pe) && pe != nil {
		code = strings.TrimSpace(pe.Code)
	}
	if code == "" && err != nil {
		code = mapStatusToErrCode(status)
	}
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, msg)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	payload := map[string]string{"error": msg}
	if code != "" {
		payload["code"] = code
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func WriteJSONStatusError(w http.ResponseWriter, status int, msg string) {
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, msg)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg, "detail": msg})
}

const (
	maxCapturedServerErrorBodyBytes = 2048
	maxLoggedServerErrorChars       = 512
)

type serverErrorRecorderKey struct{}

type errorMessageSetter interface {
	SetErrorMessage(msg string)
}

type serverErrorResponseWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool

	mu     sync.Mutex
	errMsg string
	buf    bytes.Buffer
}

func (w *serverErrorResponseWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *serverErrorResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	if w.status >= http.StatusInternalServerError && w.Header().Get("Content-Encoding") == "" {
		w.mu.Lock()
		if w.errMsg == "" && w.buf.Len() < maxCapturedServerErrorBodyBytes {
			rem := maxCapturedServerErrorBodyBytes - w.buf.Len()
			if len(p) > rem {
				_, _ = w.buf.Write(p[:rem])
			} else {
				_, _ = w.buf.Write(p)
			}
		}
		w.mu.Unlock()
	}
	return w.ResponseWriter.Write(p)
}

func (w *serverErrorResponseWriter) SetErrorMessage(msg string) {
	msg = truncateServerErrorMessage(msg)
	if msg == "" {
		return
	}
	w.mu.Lock()
	if w.errMsg == "" {
		w.errMsg = msg
	}
	w.mu.Unlock()
}

func (w *serverErrorResponseWriter) resolvedErrorMessage() string {
	w.mu.Lock()
	msg := w.errMsg
	raw := w.buf.Bytes()
	w.mu.Unlock()
	if msg != "" {
		return msg
	}
	if extracted := extractErrorSummary(raw); extracted != "" {
		return extracted
	}
	return http.StatusText(w.status)
}

func (w *serverErrorResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *serverErrorResponseWriter) Flush() {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *serverErrorResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("httpx: underlying response writer does not support hijacking")
	}
	return h.Hijack()
}

// ServerErrorLogger logs every HTTP >= 500 response via slog.Error with method, path, status,
// and sanitized error summary (never logging request headers, cookies, query strings, or request bodies).
func ServerErrorLogger() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if next == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rec := &serverErrorResponseWriter{
				ResponseWriter: w,
				status:         http.StatusOK,
			}
			ctx := context.WithValue(r.Context(), serverErrorRecorderKey{}, rec)
			next.ServeHTTP(rec, r.WithContext(ctx))

			if rec.status >= http.StatusInternalServerError {
				slog.Error("http server error",
					"method", r.Method,
					"path", r.URL.Path,
					"status", rec.status,
					"error", rec.resolvedErrorMessage(),
				)
			}
		})
	}
}

type errorBodyCaptureWriter struct {
	http.ResponseWriter
	parent      *serverErrorResponseWriter
	status      int
	wroteHeader bool
	buf         bytes.Buffer
}

func (w *errorBodyCaptureWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *errorBodyCaptureWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	if w.status >= http.StatusInternalServerError && w.buf.Len() < maxCapturedServerErrorBodyBytes {
		rem := maxCapturedServerErrorBodyBytes - w.buf.Len()
		if len(p) > rem {
			_, _ = w.buf.Write(p[:rem])
		} else {
			_, _ = w.buf.Write(p)
		}
	}
	return w.ResponseWriter.Write(p)
}

func (w *errorBodyCaptureWriter) SetErrorMessage(msg string) {
	if w.parent != nil {
		w.parent.SetErrorMessage(msg)
	}
}

func (w *errorBodyCaptureWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *errorBodyCaptureWriter) Flush() {
	if !w.wroteHeader {
		w.status = http.StatusOK
		w.wroteHeader = true
	}
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *errorBodyCaptureWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("httpx: underlying response writer does not support hijacking")
	}
	return h.Hijack()
}

// CaptureServerErrorBody sits inside compression middleware (such as Chi's Compress) so that
// uncompressed JSON/text error details from HTTP >= 500 responses are forwarded to ServerErrorLogger.
func CaptureServerErrorBody() func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		if next == nil {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			parent, _ := r.Context().Value(serverErrorRecorderKey{}).(*serverErrorResponseWriter)
			if parent == nil {
				next.ServeHTTP(w, r)
				return
			}
			capW := &errorBodyCaptureWriter{
				ResponseWriter: w,
				parent:         parent,
				status:         http.StatusOK,
			}
			next.ServeHTTP(capW, r)
			if capW.status >= http.StatusInternalServerError && capW.buf.Len() > 0 {
				if summary := extractErrorSummary(capW.buf.Bytes()); summary != "" {
					parent.SetErrorMessage(summary)
				}
			}
		})
	}
}

func recordOrLogServerError(w http.ResponseWriter, status int, msg string) {
	if attachWriterError(w, msg) {
		return
	}
	errText := truncateServerErrorMessage(msg)
	if errText == "" {
		errText = http.StatusText(status)
	}
	slog.Error("http server error",
		"status", status,
		"error", errText,
	)
}

func attachWriterError(w http.ResponseWriter, msg string) bool {
	type unwrapper interface {
		Unwrap() http.ResponseWriter
	}
	for cur := w; cur != nil; {
		if setter, ok := cur.(errorMessageSetter); ok {
			setter.SetErrorMessage(msg)
			return true
		}
		u, ok := cur.(unwrapper)
		if !ok {
			break
		}
		next := u.Unwrap()
		if next == cur {
			break
		}
		cur = next
	}
	return false
}

func extractErrorSummary(body []byte) string {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(body, &obj) == nil {
		for _, key := range []string{"detail", "error", "message", "title"} {
			if v, ok := obj[key].(string); ok {
				if s := truncateServerErrorMessage(v); s != "" {
					return s
				}
			}
		}
	}
	return truncateServerErrorMessage(trimmed)
}

func truncateServerErrorMessage(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	if len(s) > maxLoggedServerErrorChars {
		return s[:maxLoggedServerErrorChars] + "...(truncated)"
	}
	return s
}
