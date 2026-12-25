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
	"sync/atomic"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/storage"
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
	errMappersMu   sync.Mutex
	errMapperSeq   uint64
	errMappersPtr  atomic.Pointer[[]registeredErrorMapper]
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
	var cur []registeredErrorMapper
	if p := errMappersPtr.Load(); p != nil {
		cur = *p
	}
	next := make([]registeredErrorMapper, len(cur)+1)
	copy(next, cur)
	next[len(cur)] = registeredErrorMapper{id: id, fn: fn}
	errMappersPtr.Store(&next)
	errMappersMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			errMappersMu.Lock()
			if p := errMappersPtr.Load(); p != nil {
				cur := *p
				filtered := make([]registeredErrorMapper, 0, len(cur))
				for _, m := range cur {
					if m.id != id {
						filtered = append(filtered, m)
					}
				}
				errMappersPtr.Store(&filtered)
			}
			errMappersMu.Unlock()
		})
	}
}

func snapshotErrorMappers() []registeredErrorMapper {
	p := errMappersPtr.Load()
	if p == nil {
		return nil
	}
	return *p
}

// mapErrStatusAndCode maps err in a single pass to both its HTTP status code and stable error code.
func mapErrStatusAndCode(err error) (int, string) {
	if err == nil {
		return http.StatusOK, ""
	}
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		status := ge.HTTPStatus()
		if code := strings.TrimSpace(ge.Code); code != "" {
			return status, code
		}
		return status, mapStatusToErrCode(status)
	}
	switch {
	case errors.Is(err, auth.ErrAlreadyInitialized):
		return http.StatusGone, "ALREADY_INITIALIZED"
	case errors.Is(err, auth.ErrInvalidCredentials):
		return http.StatusUnauthorized, "AUTH_INVALID_CREDENTIALS"
	case errors.Is(err, auth.ErrUserDisabled):
		return http.StatusUnauthorized, "AUTH_USER_DISABLED"
	case errors.Is(err, auth.ErrUnauthorized),
		errors.Is(err, auth.ErrInvalidChallenge),
		errors.Is(err, auth.ErrOIDCInvalidToken),
		errors.Is(err, gateway.ErrRunTokenInvalid),
		errors.Is(err, gateway.ErrRunTokenExpired),
		errors.Is(err, gateway.ErrRunTokenRevoked),
		errors.Is(err, bridge.ErrInvalidSignature),
		errors.Is(err, bridge.ErrTimestampOutOfWindow):
		return http.StatusUnauthorized, "AUTH_UNAUTHORIZED"
	case errors.Is(err, auth.ErrPasswordChangeRequired):
		return http.StatusForbidden, "AUTH_PASSWORD_CHANGE_REQUIRED"
	case errors.Is(err, auth.ErrCSRFMismatch):
		return http.StatusForbidden, "AUTH_CSRF_MISMATCH"
	case errors.Is(err, auth.ErrOIDCProviderDisabled),
		errors.Is(err, auth.ErrOIDCProvisionDisabled):
		return http.StatusForbidden, "AUTH_OIDC_DISABLED"
	case errors.Is(err, approvals.ErrSelfApprovalForbidden):
		return http.StatusForbidden, "APPROVAL_SELF_APPROVAL_FORBIDDEN"
	case errors.Is(err, auth.ErrForbidden),
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked),
		errors.Is(err, netsec.ErrSSRFBlocked):
		return http.StatusForbidden, "FORBIDDEN"
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return http.StatusPaymentRequired, "QUOTA_EXCEEDED"
	case errors.Is(err, gateway.ErrPIIBlocked):
		return http.StatusUnprocessableEntity, "PII_BLOCKED"
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return http.StatusTooManyRequests, "RATE_LIMITED"
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return http.StatusNotFound, "NOT_FOUND"
	case errors.Is(err, approvals.ErrAlreadyDecided):
		return http.StatusConflict, "APPROVAL_ALREADY_DECIDED"
	case errors.Is(err, approvals.ErrExpired):
		return http.StatusConflict, "APPROVAL_EXPIRED"
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return http.StatusConflict, "CONFLICT"
	case errors.Is(err, auth.ErrPasswordNotConfigured):
		return http.StatusBadRequest, "AUTH_PASSWORD_NOT_CONFIGURED"
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return http.StatusBadRequest, "INVALID_INPUT"
	case errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return http.StatusServiceUnavailable, "DATABASE_REQUIRED"
	case errors.Is(err, auth.ErrOIDCVaultRequired):
		return http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE"
	}

	resolvedStatus := 0
	resolvedCode := ""
	for _, m := range snapshotErrorMappers() {
		st, cd := m.fn(err)
		if resolvedStatus == 0 && st > 0 {
			resolvedStatus = st
		}
		if resolvedCode == "" {
			if trimmed := strings.TrimSpace(cd); trimmed != "" {
				resolvedCode = trimmed
			} else if st > 0 {
				resolvedCode = mapStatusToErrCode(st)
			}
		}
		if resolvedStatus > 0 && resolvedCode != "" {
			return resolvedStatus, resolvedCode
		}
	}
	if resolvedStatus == 0 {
		var hse HTTPStatusError
		if errors.As(err, &hse) && hse != nil {
			if st := hse.HTTPStatus(); st > 0 {
				resolvedStatus = st
			}
		}
	}
	if resolvedStatus == 0 {
		resolvedStatus = http.StatusInternalServerError
	}
	if resolvedCode == "" {
		var ce CodedError
		if errors.As(err, &ce) && ce != nil {
			if trimmed := strings.TrimSpace(ce.ErrorCode()); trimmed != "" {
				resolvedCode = trimmed
			}
		}
	}
	if resolvedCode == "" {
		resolvedCode = mapStatusToErrCode(resolvedStatus)
	}
	return resolvedStatus, resolvedCode
}

// MapErrStatus maps core, platform, and registered module sentinel errors to HTTP status codes.
func MapErrStatus(err error) int {
	status, _ := mapErrStatusAndCode(err)
	return status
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
// and optional request_id so frontends can map domain errors to localized human copy
// and correlate 5xx incidents without parsing raw Go error strings.
type ProblemError struct {
	huma.ErrorModel
	Code      string `json:"code,omitempty"`
	RequestID string `json:"request_id,omitempty"`
}

// HTTPStatus implements HTTPStatusError so WriteRawErr and MapErrStatus recognize ProblemError directly.
func (e *ProblemError) HTTPStatus() int {
	if e == nil || e.Status <= 0 {
		return http.StatusInternalServerError
	}
	return e.Status
}

// ErrorCode implements CodedError so WriteRawErr and MapErrCode preserve ProblemError.Code.
func (e *ProblemError) ErrorCode() string {
	if e == nil {
		return ""
	}
	return e.Code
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

// ErrDatabaseRequired returns a standardized 503 DATABASE_REQUIRED ProblemError.
func ErrDatabaseRequired(service string) error {
	return NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", service+" requires PostgreSQL backend")
}

// ErrServiceUnavailable returns a standardized 503 SERVICE_UNAVAILABLE ProblemError.
func ErrServiceUnavailable(service string) error {
	return NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", service+" unavailable")
}

// MapErrCode maps core, platform, gateway, and registered module errors to stable machine-readable error codes.
func MapErrCode(err error) string {
	_, code := mapErrStatusAndCode(err)
	return code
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

func sanitizedServerErrorMessage(status int, reqID string) string {
	base := "internal server error"
	switch status {
	case http.StatusBadGateway:
		base = "bad gateway"
	case http.StatusServiceUnavailable:
		base = "service unavailable"
	case http.StatusGatewayTimeout:
		base = "gateway timeout"
	case http.StatusInsufficientStorage:
		base = "insufficient storage"
	}
	if reqID = strings.TrimSpace(reqID); reqID != "" {
		return fmt.Sprintf("%s (request_id: %s)", base, reqID)
	}
	return base
}

func MapErr(err error) error {
	return MapErrWithContext(context.Background(), err)
}

// MapErrWithContext maps err to an RFC 9457 ProblemError, logging internal 5xx details
// via structured slog (including request_id when present) and returning a sanitized
// client-facing message so raw SQL/table/path internals never leak to HTTP clients.
func MapErrWithContext(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	var ge *gateway.GatewayError
	if errors.As(err, &ge) && ge != nil {
		return GatewayErrorToHuma(ge)
	}
	status, code := mapErrStatusAndCode(err)
	detail := err.Error()
	reqID := ""
	if ctx != nil {
		reqID = strings.TrimSpace(middleware.GetReqID(ctx))
	}
	if status >= http.StatusInternalServerError {
		attrs := []any{
			"status", status,
			"code", code,
			"error", truncateServerErrorMessage(detail),
		}
		if reqID != "" {
			attrs = append(attrs, "request_id", reqID)
		}
		slog.Error("internal server error", attrs...)
		detail = sanitizedServerErrorMessage(status, reqID)
	}
	return &ProblemError{
		ErrorModel: huma.ErrorModel{
			Title:  http.StatusText(status),
			Status: status,
			Detail: detail,
		},
		Code:      code,
		RequestID: reqID,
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

// RawErrorEnvelope is the unified RFC 9457-compatible JSON error payload emitted by
// all raw (non-Huma) error helpers while preserving legacy `error` compatibility for existing clients.
type RawErrorEnvelope struct {
	Title     string `json:"title"`
	Status    int    `json:"status"`
	Detail    string `json:"detail"`
	Error     string `json:"error"`
	Code      string `json:"code,omitempty"`
	RequestID string `json:"request_id,omitempty"`
}

func writeRawErrorEnvelope(w http.ResponseWriter, status int, code, clientMsg, reqID string) {
	if status <= 0 {
		status = http.StatusInternalServerError
	}
	trimmedCode := strings.TrimSpace(code)
	if trimmedCode == "" {
		trimmedCode = mapStatusToErrCode(status)
	}
	title := http.StatusText(status)
	if title == "" {
		title = http.StatusText(http.StatusInternalServerError)
	}
	detail := clientMsg
	if detail == "" {
		detail = title
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(RawErrorEnvelope{
		Title:     title,
		Status:    status,
		Detail:    detail,
		Error:     detail,
		Code:      trimmedCode,
		RequestID: strings.TrimSpace(reqID),
	})
}

func WriteRawErr(w http.ResponseWriter, err error) {
	status, code := mapErrStatusAndCode(err)
	rawMsg := ""
	if err != nil {
		rawMsg = err.Error()
	}
	reqID := extractWriterRequestID(w)
	clientMsg := rawMsg
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, rawMsg)
		var pe *ProblemError
		if !errors.As(err, &pe) || pe == nil || status == http.StatusInternalServerError {
			clientMsg = sanitizedServerErrorMessage(status, reqID)
		}
	}
	writeRawErrorEnvelope(w, status, code, clientMsg, reqID)
}

func WriteHumaOrPlainErr(w http.ResponseWriter, err error) {
	var se huma.StatusError
	status := http.StatusInternalServerError
	code := ""
	var pe *ProblemError
	hasProblem := errors.As(err, &pe) && pe != nil
	if errors.As(err, &se) {
		status = se.GetStatus()
		if hasProblem {
			code = strings.TrimSpace(pe.Code)
		}
		if code == "" && err != nil {
			code = mapStatusToErrCode(status)
		}
	} else {
		status, code = mapErrStatusAndCode(err)
	}
	rawMsg := ""
	if err != nil {
		rawMsg = err.Error()
	}
	reqID := extractWriterRequestID(w)
	clientMsg := rawMsg
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, rawMsg)
		if !hasProblem || status == http.StatusInternalServerError {
			clientMsg = sanitizedServerErrorMessage(status, reqID)
		}
	}
	writeRawErrorEnvelope(w, status, code, clientMsg, reqID)
}

// WriteCodedStatusError writes a unified RFC 9457-compatible JSON error response with an explicit
// HTTP status, stable machine-readable code (falling back to mapStatusToErrCode when empty),
// and caller-supplied client-safe message.
func WriteCodedStatusError(w http.ResponseWriter, status int, code, msg string) {
	if status <= 0 {
		status = http.StatusInternalServerError
	}
	reqID := extractWriterRequestID(w)
	if status >= http.StatusInternalServerError {
		recordOrLogServerError(w, status, msg)
	}
	writeRawErrorEnvelope(w, status, code, msg, reqID)
}

func WriteJSONStatusError(w http.ResponseWriter, status int, msg string) {
	WriteCodedStatusError(w, status, "", msg)
}

const (
	maxCapturedServerErrorBodyBytes = 2048
	maxLoggedServerErrorChars       = 512
)

type serverErrorRecorderKey struct{}

type errorMessageSetter interface {
	SetErrorMessage(msg string)
}

type requestIDGetter interface {
	RequestID() string
}

type serverErrorResponseWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
	requestID   string

	mu     sync.Mutex
	errMsg string
	buf    bytes.Buffer
}

func (w *serverErrorResponseWriter) RequestID() string {
	if w == nil {
		return ""
	}
	return w.requestID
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
			reqID := strings.TrimSpace(middleware.GetReqID(r.Context()))
			rec := &serverErrorResponseWriter{
				ResponseWriter: w,
				status:         http.StatusOK,
				requestID:      reqID,
			}
			ctx := context.WithValue(r.Context(), serverErrorRecorderKey{}, rec)
			next.ServeHTTP(rec, r.WithContext(ctx))

			if rec.status >= http.StatusInternalServerError {
				attrs := []any{
					"method", r.Method,
					"path", r.URL.Path,
					"status", rec.status,
					"error", rec.resolvedErrorMessage(),
				}
				if rec.requestID != "" {
					attrs = append(attrs, "request_id", rec.requestID)
				}
				slog.Error("http server error", attrs...)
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

func (w *errorBodyCaptureWriter) RequestID() string {
	if w.parent != nil {
		return w.parent.RequestID()
	}
	return ""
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
	attrs := []any{
		"status", status,
		"error", errText,
	}
	if reqID := extractWriterRequestID(w); reqID != "" {
		attrs = append(attrs, "request_id", reqID)
	}
	slog.Error("http server error", attrs...)
}

func extractWriterRequestID(w http.ResponseWriter) string {
	type unwrapper interface {
		Unwrap() http.ResponseWriter
	}
	for cur := w; cur != nil; {
		if getter, ok := cur.(requestIDGetter); ok {
			if id := strings.TrimSpace(getter.RequestID()); id != "" {
				return id
			}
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
	if w != nil {
		if id := strings.TrimSpace(w.Header().Get("X-Request-Id")); id != "" {
			return id
		}
	}
	return ""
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
