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
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/modules/samples"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// ErrorStatusMapper returns an HTTP status code (>0) for module-specific sentinel errors,
// or 0 if the error is not recognized by this mapper.
type ErrorStatusMapper func(err error) int

var (
	errMappersMu sync.RWMutex
	errMappers   []ErrorStatusMapper
)

// RegisterErrorMapper registers a module-specific error-to-HTTP-status mapper.
// Each internal/api/<module> package calls this from init() so httpx and internal/server
// never need to import optional modules directly.
func RegisterErrorMapper(fn ErrorStatusMapper) {
	if fn == nil {
		return
	}
	errMappersMu.Lock()
	errMappers = append(errMappers, fn)
	errMappersMu.Unlock()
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
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked),
		errors.Is(err, conversations.ErrLocalOnlyViolation),
		errors.Is(err, tables.ErrForbidden):
		return http.StatusForbidden
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return http.StatusPaymentRequired
	case errors.Is(err, gateway.ErrPIIBlocked):
		return http.StatusUnprocessableEntity
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return http.StatusTooManyRequests
	case errors.Is(err, conversations.ErrHITLTimeout):
		return http.StatusGatewayTimeout
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, conversations.ErrNotFound),
		errors.Is(err, kb.ErrSpaceNotFound),
		errors.Is(err, kb.ErrFileNotFound),
		errors.Is(err, kb.ErrUploadNotFound),
		errors.Is(err, kb.ErrSheetNotFound),
		errors.Is(err, tables.ErrNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, samples.ErrUnknownKit),
		errors.Is(err, channels.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return http.StatusNotFound
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, conversations.ErrConflict),
		errors.Is(err, kb.ErrPathConflict),
		errors.Is(err, tables.ErrConflict),
		errors.Is(err, tables.ErrVersionConflict),
		errors.Is(err, tables.ErrFieldHasDependents),
		errors.Is(err, tables.ErrIndexLimitExceeded),
		errors.Is(err, tables.ErrRecordLocked),
		errors.Is(err, approvals.ErrAlreadyDecided),
		errors.Is(err, approvals.ErrExpired),
		errors.Is(err, channels.ErrConflict),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return http.StatusConflict
	case errors.Is(err, kb.ErrDiskFull),
		errors.Is(err, kb.ErrQuotaExceeded):
		return http.StatusInsufficientStorage
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, kb.ErrPathEscape),
		errors.Is(err, kb.ErrIsDir),
		errors.Is(err, kb.ErrTooLarge),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrPasswordNotConfigured),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, conversations.ErrInvalid),
		errors.Is(err, kb.ErrInvalidPath),
		errors.Is(err, kb.ErrInvalidSpaceSlug),
		errors.Is(err, kb.ErrInvalidPartIndex),
		errors.Is(err, kb.ErrInvalidInput),
		errors.Is(err, kb.ErrUploadIncomplete),
		errors.Is(err, kb.ErrUploadSizeMismatch),
		errors.Is(err, kb.ErrPartTooLarge),
		errors.Is(err, kb.ErrUnsupportedFormat),
		errors.Is(err, kb.ErrUnsafeRefineryURL),
		errors.Is(err, tables.ErrInvalid),
		errors.Is(err, tables.ErrCellValueTooLarge),
		errors.Is(err, tables.ErrCyclicFormula),
		errors.Is(err, tables.ErrFormulaInvalid),
		errors.Is(err, tables.ErrFormulaTooComplex),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, samples.ErrInvalidInput),
		errors.Is(err, channels.ErrInvalidInput),
		errors.Is(err, channels.ErrRiskAckRequired),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return http.StatusBadRequest
	case errors.Is(err, kb.ErrExternalRefineryFailed):
		return http.StatusBadGateway
	case errors.Is(err, conversations.ErrAdmissionDenied),
		errors.Is(err, auth.ErrOIDCVaultRequired),
		errors.Is(err, channels.ErrVaultRequired),
		errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return http.StatusServiceUnavailable
	}

	errMappersMu.RLock()
	mappers := errMappers
	errMappersMu.RUnlock()
	for _, fn := range mappers {
		if status := fn(err); status > 0 {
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

// MapErrCode maps core, platform, and gateway errors to stable machine-readable error codes.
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
	case errors.Is(err, auth.ErrForbidden),
		errors.Is(err, gateway.ErrLocalOnlyViolation),
		errors.Is(err, gateway.ErrSSRFBlocked),
		errors.Is(err, conversations.ErrLocalOnlyViolation),
		errors.Is(err, tables.ErrForbidden):
		return "FORBIDDEN"
	case errors.Is(err, gateway.ErrQuotaExceeded):
		return "QUOTA_EXCEEDED"
	case errors.Is(err, gateway.ErrPIIBlocked):
		return "PII_BLOCKED"
	case errors.Is(err, gateway.ErrRateLimited),
		errors.Is(err, auth.ErrRateLimited):
		return "RATE_LIMITED"
	case errors.Is(err, conversations.ErrHITLTimeout):
		return "APPROVAL_TIMEOUT"
	case errors.Is(err, storage.ErrNotFound),
		errors.Is(err, os.ErrNotExist),
		errors.Is(err, auth.ErrNotFound),
		errors.Is(err, gateway.ErrNotFound),
		errors.Is(err, gateway.ErrModelNotFound),
		errors.Is(err, conversations.ErrNotFound),
		errors.Is(err, kb.ErrSpaceNotFound),
		errors.Is(err, kb.ErrFileNotFound),
		errors.Is(err, kb.ErrUploadNotFound),
		errors.Is(err, kb.ErrSheetNotFound),
		errors.Is(err, tables.ErrNotFound),
		errors.Is(err, approvals.ErrNotFound),
		errors.Is(err, samples.ErrUnknownKit),
		errors.Is(err, channels.ErrNotFound),
		errors.Is(err, coreops.ErrNotFound),
		errors.Is(err, platformjobs.ErrJobNotFound):
		return "NOT_FOUND"
	case errors.Is(err, tables.ErrVersionConflict):
		return "VERSION_CONFLICT"
	case errors.Is(err, tables.ErrFieldHasDependents):
		return "FIELD_HAS_DEPENDENTS"
	case errors.Is(err, tables.ErrRecordLocked):
		return "RECORD_LOCKED"
	case errors.Is(err, approvals.ErrAlreadyDecided):
		return "APPROVAL_ALREADY_DECIDED"
	case errors.Is(err, approvals.ErrExpired):
		return "APPROVAL_EXPIRED"
	case errors.Is(err, storage.ErrConflict),
		errors.Is(err, auth.ErrConflict),
		errors.Is(err, gateway.ErrConflict),
		errors.Is(err, gateway.ErrSettingsConflict),
		errors.Is(err, conversations.ErrConflict),
		errors.Is(err, kb.ErrPathConflict),
		errors.Is(err, tables.ErrConflict),
		errors.Is(err, tables.ErrIndexLimitExceeded),
		errors.Is(err, channels.ErrConflict),
		errors.Is(err, bridge.ErrDuplicateDelivery),
		errors.Is(err, platformjobs.ErrNotDiscarded),
		errors.Is(err, platformjobs.ErrDuplicateJob):
		return "CONFLICT"
	case errors.Is(err, kb.ErrDiskFull),
		errors.Is(err, kb.ErrQuotaExceeded):
		return "STORAGE_FULL"
	case errors.Is(err, kb.ErrTooLarge),
		errors.Is(err, kb.ErrPartTooLarge),
		errors.Is(err, tables.ErrCellValueTooLarge):
		return "PAYLOAD_TOO_LARGE"
	case errors.Is(err, kb.ErrUnsupportedFormat):
		return "UNSUPPORTED_FORMAT"
	case errors.Is(err, tables.ErrCyclicFormula),
		errors.Is(err, tables.ErrFormulaInvalid),
		errors.Is(err, tables.ErrFormulaTooComplex):
		return "FORMULA_INVALID"
	case errors.Is(err, channels.ErrRiskAckRequired):
		return "RISK_ACK_REQUIRED"
	case errors.Is(err, auth.ErrPasswordNotConfigured):
		return "AUTH_PASSWORD_NOT_CONFIGURED"
	case errors.Is(err, storage.ErrInvalid),
		errors.Is(err, kb.ErrPathEscape),
		errors.Is(err, kb.ErrIsDir),
		errors.Is(err, auth.ErrInvalidInput),
		errors.Is(err, auth.ErrOIDCInvalidState),
		errors.Is(err, gateway.ErrInvalid),
		errors.Is(err, conversations.ErrInvalid),
		errors.Is(err, kb.ErrInvalidPath),
		errors.Is(err, kb.ErrInvalidSpaceSlug),
		errors.Is(err, kb.ErrInvalidPartIndex),
		errors.Is(err, kb.ErrInvalidInput),
		errors.Is(err, kb.ErrUploadIncomplete),
		errors.Is(err, kb.ErrUploadSizeMismatch),
		errors.Is(err, kb.ErrUnsafeRefineryURL),
		errors.Is(err, tables.ErrInvalid),
		errors.Is(err, approvals.ErrInvalidInput),
		errors.Is(err, samples.ErrInvalidInput),
		errors.Is(err, channels.ErrInvalidInput),
		errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidInput),
		errors.Is(err, platformjobs.ErrInvalidChannel):
		return "INVALID_INPUT"
	case errors.Is(err, kb.ErrExternalRefineryFailed):
		return "UPSTREAM_UNAVAILABLE"
	case errors.Is(err, coreops.ErrDatabaseRequired),
		errors.Is(err, platformjobs.ErrNilPool),
		errors.Is(err, platformjobs.ErrNilTx),
		errors.Is(err, platformjobs.ErrPoolClosed):
		return "DATABASE_REQUIRED"
	case errors.Is(err, conversations.ErrAdmissionDenied),
		errors.Is(err, auth.ErrOIDCVaultRequired),
		errors.Is(err, channels.ErrVaultRequired):
		return "SERVICE_UNAVAILABLE"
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
