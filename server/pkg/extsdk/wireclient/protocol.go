// Package wireclient provides the official Go client SDK for FDBase ext/wire v2
// out-of-process plugins over Reverse WebSocket, Unix Domain Socket, and Streamable HTTP.
//
// It depends solely on the Go standard library, pkg/extsdk, and github.com/coder/websocket,
// with zero internal/* or database dependencies.
package wireclient

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strconv"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// JSONRPCVersion is the wire protocol JSON-RPC envelope version.
	JSONRPCVersion = "2.0"

	// WireProtocolVersion identifies the FDBase unified out-of-process wire protocol v2.
	WireProtocolVersion = "fdbase.wire/v2"

	// HeaderPluginToken is the HTTP header carrying the plugin authentication token.
	HeaderPluginToken = "X-FDBase-Plugin-Token"

	// HeaderWireSession identifies an active Streamable HTTP wire v2 session.
	HeaderWireSession = "X-FDBase-Wire-Session"

	// HeaderIdempotencyKey carries the request idempotency token across http.invoke & http.stream.open.
	HeaderIdempotencyKey = "X-Idempotency-Key"

	// Zero-secret sidecar bootstrap HMAC authentication headers.
	HeaderSidecarBootstrapSig   = "X-FDBase-Bootstrap-Signature"
	HeaderSidecarBootstrapTS    = "X-FDBase-Bootstrap-Timestamp"
	HeaderSidecarBootstrapNonce = "X-FDBase-Bootstrap-Nonce"

	// DefaultMaxFrameBytes caps a single framed JSON-RPC 2.0 message (16 MiB).
	DefaultMaxFrameBytes uint32 = 16 << 20

	// Default timing and concurrency limits.
	DefaultReadTimeout           = 10 * time.Second
	DefaultWriteTimeout          = 5 * time.Second
	DefaultHandshakeTimeout      = 5 * time.Second
	DefaultHeartbeatInterval     = 15 * time.Second
	DefaultStreamIdleTimeout     = 45 * time.Second
	DefaultMaxConcurrentRequests = 64
	DefaultOutboundQueueSize     = 128
	DefaultReconnectInitial      = 200 * time.Millisecond
	DefaultReconnectMax          = 10 * time.Second
)

// Canonical ext/wire v2 RPC method names.
const (
	MethodPluginRegister     = "plugin.register"
	MethodPluginHealth       = "plugin.health"
	MethodToolList           = "tool.list"
	MethodToolInvoke         = "tool.invoke"
	MethodResourceResolve    = "resource.resolve"
	MethodSearchQuery        = "search.query"
	MethodEventDeliver       = "event.deliver"
	MethodHTTPInvoke         = "http.invoke"
	MethodHTTPStreamOpen     = "http.stream.open"
	MethodHTTPStreamChunk    = "http.stream.chunk"
	MethodHTTPStreamClose    = "http.stream.close"
	MethodCommandInvoke      = "command.invoke"
	MethodConnectorSyncBatch = "connector.sync_batch"
	MethodConnectorWriteback = "connector.writeback"
	MethodActionExecute      = "action.execute"
	MethodOntologyQuery      = "ontology.query"
	MethodOntologyGet        = "ontology.get"
	MethodOntologyMutate     = "ontology.mutate"
	MethodEventPublish            = "event.publish"
	MethodApprovalCreate          = "approval.create"
	MethodApprovalDecided         = "approval.decided"
	MethodSpaceLifecycle          = "space.lifecycle"
	MethodRPCCancel               = "rpc.cancel"
	MethodConnectorDiscoverSchema = extsdk.WireMethodConnectorDiscoverSchema
	MethodEventEmit               = extsdk.WireMethodEventEmit
	MethodTriggerEnable           = extsdk.WireMethodTriggerEnable
	MethodTriggerDisable          = extsdk.WireMethodTriggerDisable
	MethodTriggerPoll             = extsdk.WireMethodTriggerPoll
	MethodToolOptions             = extsdk.WireMethodToolOptions
	MethodHostKVGet               = extsdk.WireMethodHostKVGet
	MethodHostKVSet               = extsdk.WireMethodHostKVSet
	MethodHostKVDelete            = extsdk.WireMethodHostKVDelete
	MethodHostFileUploadInline    = extsdk.WireMethodHostFileUploadInline
	MethodHostFilePresignUpload   = extsdk.WireMethodHostFilePresignUpload
	MethodHostFileCommit          = extsdk.WireMethodHostFileCommit
	MethodHostLLMInvoke           = extsdk.WireMethodHostLLMInvoke
	MethodHostCredentialRefresh   = extsdk.WireMethodHostCredentialRefresh
	MethodHostVaultPut            = extsdk.WireMethodHostVaultPut
	MethodHostVaultGet            = extsdk.WireMethodHostVaultGet
	MethodHostVaultDelete         = extsdk.WireMethodHostVaultDelete
	MethodHostDBQuery             = extsdk.WireMethodHostDBQuery
	MethodHostDBExec              = extsdk.WireMethodHostDBExec
	MethodHostDBTxBatch           = extsdk.WireMethodHostDBTxBatch
	MethodHostOntologyQuery       = extsdk.WireMethodHostOntologyQuery
	MethodHostOntologyGet         = extsdk.WireMethodHostOntologyGet
	MethodHostOntologyMutate      = extsdk.WireMethodHostOntologyMutate
	MethodHostCASPutStream        = extsdk.WireMethodHostCASPutStream
)

// Standard JSON-RPC 2.0 error codes plus wire v2 cancellation code.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603
	CodeCanceled       = -32800
)

// RPCError is a JSON-RPC 2.0 structured error object.
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

// Error implements the error interface.
func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("wire rpc error %d: %s", e.Code, e.Message)
}

// AttachmentRef passes large binary payloads out-of-band via fdb:// URIs,
// short-lived pre-signed stream URLs, or local UDS paths.
type AttachmentRef struct {
	URI       string    `json:"uri,omitempty"`
	StreamURL string    `json:"stream_url,omitempty"`
	UDSPath   string    `json:"uds_path,omitempty"`
	MimeType  string    `json:"mime_type,omitempty"`
	SizeBytes int64     `json:"size_bytes,omitempty"`
	SHA256    string    `json:"sha256,omitempty"`
	ExpiresAt time.Time `json:"expires_at,omitempty"`
}

// Frame is the single-pass Framed JSON-RPC 2.0 wire envelope shared across
// Reverse WebSocket, Unix Domain Socket, and Streamable HTTP transports.
type Frame struct {
	JSONRPC     string          `json:"jsonrpc"`
	ID          uint64          `json:"id,omitempty"`
	Method      string          `json:"method,omitempty"`
	Params      json.RawMessage `json:"params,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Error       *RPCError       `json:"error,omitempty"`
	Attachments []AttachmentRef `json:"attachments,omitempty"`
	Traceparent string          `json:"traceparent,omitempty"`
}

// RegisterParams is the handshake payload sent by a plugin via `plugin.register`.
type RegisterParams struct {
	PluginSlug          string              `json:"plugin_slug,omitempty"`
	Version             string              `json:"version,omitempty"`
	Transport           string              `json:"transport,omitempty"`
	Capabilities        []string            `json:"capabilities,omitempty"`
	Adapters            []string            `json:"adapters,omitempty"`
	AdapterCapabilities map[string][]string `json:"adapter_capabilities,omitempty"`
	Tools               []extsdk.ToolSpec   `json:"tools,omitempty"`
	SearchProvider      string              `json:"search_provider,omitempty"`
	ResourceProviders   []string            `json:"resource_providers,omitempty"`
	Manifest            *extsdk.ManifestV2  `json:"manifest,omitempty"`
	Metadata            map[string]string   `json:"metadata,omitempty"`
}

// RegisterResult acknowledges a successful `plugin.register` handshake.
type RegisterResult struct {
	Accepted        bool   `json:"accepted"`
	PluginSlug      string `json:"plugin_slug"`
	ProtocolVersion string `json:"protocol_version"`
}

// HealthReportParams is the heartbeat payload sent by a plugin via `plugin.health`.
type HealthReportParams struct {
	PluginSlug string            `json:"plugin_slug,omitempty"`
	Healthy    *bool             `json:"healthy,omitempty"`
	State      string            `json:"state,omitempty"`
	Message    string            `json:"message,omitempty"`
	Details    map[string]string `json:"details,omitempty"`
}

// HealthAckResult acknowledges a plugin-initiated `plugin.health` heartbeat.
type HealthAckResult struct {
	OK         bool      `json:"ok"`
	PluginSlug string    `json:"plugin_slug,omitempty"`
	ReceivedAt time.Time `json:"received_at"`
}

// SearchQueryParams is the wire v2 RPC payload for `search.query`.
type SearchQueryParams struct {
	Principal extsdk.Principal   `json:"principal,omitempty"`
	Query     extsdk.SearchQuery `json:"query"`
}

// ResourceResolveParams is the wire v2 RPC payload for `resource.resolve`.
type ResourceResolveParams struct {
	Principal extsdk.Principal `json:"principal,omitempty"`
	URI       string           `json:"uri"`
}

// EventDeliverParams is the wire v2 RPC payload for `event.deliver`.
type EventDeliverParams struct {
	Event *extsdk.DomainEvent `json:"event"`
}

// HTTPInvokeParams is the wire v2 RPC payload for `http.invoke`.
// JSON request bodies are carried raw in Body; arbitrary binary / multipart request bodies
// are carried losslessly in BodyBase64.
type HTTPInvokeParams struct {
	Principal      extsdk.Principal  `json:"principal,omitempty"`
	Method         string            `json:"method"`
	Path           string            `json:"path"`
	Query          string            `json:"query,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	BodyBase64     string            `json:"body_base64,omitempty"`
	IdempotencyKey string            `json:"idempotency_key,omitempty"`
}

// DecodeBody extracts the raw HTTP request body bytes from HTTPInvokeParams, preferring lossless
// BodyBase64 when set, and falling back to Body (unwrapping a JSON string envelope for legacy text
// payloads or returning raw JSON bytes).
func (p HTTPInvokeParams) DecodeBody() ([]byte, error) {
	if p.BodyBase64 != "" {
		return base64.StdEncoding.DecodeString(p.BodyBase64)
	}
	if len(p.Body) == 0 {
		return nil, nil
	}
	if p.Body[0] == '"' {
		var s string
		if err := json.Unmarshal(p.Body, &s); err == nil {
			return []byte(s), nil
		}
	}
	cp := make([]byte, len(p.Body))
	copy(cp, p.Body)
	return cp, nil
}

// HTTPStreamOpenParams initiates a streaming HTTP response over wire v2 (`http.stream.open`),
// enabling unbounded Server-Sent Events (`text/event-stream`) and chunked binary downloads
// without single-frame buffering or 15s RPC cutoff.
type HTTPStreamOpenParams struct {
	StreamID       string            `json:"stream_id"`
	Principal      extsdk.Principal  `json:"principal,omitempty"`
	Method         string            `json:"method"`
	Path           string            `json:"path"`
	Query          string            `json:"query,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	BodyBase64     string            `json:"body_base64,omitempty"`
	IdempotencyKey string            `json:"idempotency_key,omitempty"`
}

// DecodeBody extracts the raw HTTP request body bytes from HTTPStreamOpenParams.
func (p HTTPStreamOpenParams) DecodeBody() ([]byte, error) {
	return HTTPInvokeParams{
		Headers:    p.Headers,
		Body:       p.Body,
		BodyBase64: p.BodyBase64,
	}.DecodeBody()
}

// HTTPStreamOpenResult acknowledges an `http.stream.open` call with the initial HTTP status code
// and response headers. When Done is true, the response finishes inline without follow-up chunks.
type HTTPStreamOpenResult struct {
	Accepted   bool              `json:"accepted"`
	StatusCode int               `json:"status_code"`
	Headers    map[string]string `json:"headers,omitempty"`
	Done       bool              `json:"done,omitempty"`
	BodyText   string            `json:"body_text,omitempty"`
	BodyBase64 string            `json:"body_base64,omitempty"`
}

// HTTPStreamChunkParams carries a single ordered response chunk for an open wire v2 HTTP stream
// (`http.stream.chunk`).
type HTTPStreamChunkParams struct {
	StreamID   string `json:"stream_id"`
	Seq        uint64 `json:"seq"`
	DataText   string `json:"data_text,omitempty"`
	DataBase64 string `json:"data_base64,omitempty"`
	Flush      bool   `json:"flush,omitempty"`
}

// HTTPStreamCloseParams terminates an open wire v2 HTTP stream (`http.stream.close`).
// Sent plugin -> host when the stream ends, or host -> plugin when the HTTP client disconnects.
type HTTPStreamCloseParams struct {
	StreamID string `json:"stream_id"`
	Error    string `json:"error,omitempty"`
}

// SidecarBootstrapRequest is sent to `POST /api/v1/ext/wire/bootstrap` authenticated by
// `FDBASE_SIDECAR_BOOTSTRAP_SECRET` HMAC-SHA256 headers for zero-secret sidecar provisioning.
type SidecarBootstrapRequest struct {
	Slug     string             `json:"slug"`
	Manifest *extsdk.ManifestV2 `json:"manifest"`
}

// SidecarBootstrapResponse returns freshly provisioned, least-privilege Wire & PostgreSQL
// app_schema credentials to an allowlisted external sidecar.
type SidecarBootstrapResponse struct {
	Slug              string    `json:"slug"`
	PluginToken       string    `json:"plugin_token"`
	TokenExpiresAt    time.Time `json:"token_expires_at"`
	WireWSEndpoint    string    `json:"wire_ws_endpoint"`
	WireHTTPEndpoint  string    `json:"wire_http_endpoint"`
	SchemaName        string    `json:"schema_name,omitempty"`
	RoleName          string    `json:"role_name,omitempty"`
	ScopedDatabaseURL string    `json:"scoped_database_url,omitempty"`
}

// HTTPInvokeResult is the wire v2 RPC response for `http.invoke`.
// Plugins may return JSON via Body, or non-JSON text/binary transparent payloads
// via BodyBase64 / BodyText paired with an allowlisted Content-Type header.
type HTTPInvokeResult struct {
	StatusCode int               `json:"status_code"`
	Headers    map[string]string `json:"headers,omitempty"`
	Body       json.RawMessage   `json:"body,omitempty"`
	BodyBase64 string            `json:"body_base64,omitempty"`
	BodyText   string            `json:"body_text,omitempty"`
}

// JSONResponse builds an HTTPInvokeResult with an application/json body.
func JSONResponse(status int, payload any) HTTPInvokeResult {
	b, _ := json.Marshal(payload)
	return HTTPInvokeResult{
		StatusCode: status,
		Headers:    map[string]string{"Content-Type": "application/json"},
		Body:       json.RawMessage(b),
	}
}

// TextResponse builds an HTTPInvokeResult carrying a transparent UTF-8 text payload
// (for example, text/calendar ICS, text/csv, or text/html static assets).
func TextResponse(status int, contentType, text string) HTTPInvokeResult {
	hdrs := map[string]string{}
	if contentType != "" {
		hdrs["Content-Type"] = contentType
	}
	return HTTPInvokeResult{
		StatusCode: status,
		Headers:    hdrs,
		BodyText:   text,
	}
}

// BinaryResponse builds an HTTPInvokeResult carrying a base64-encoded binary payload
// (for example, font/woff2, image/png, or application/pdf).
func BinaryResponse(status int, contentType string, data []byte) HTTPInvokeResult {
	hdrs := map[string]string{}
	if contentType != "" {
		hdrs["Content-Type"] = contentType
	}
	return HTTPInvokeResult{
		StatusCode: status,
		Headers:    hdrs,
		BodyBase64: base64.StdEncoding.EncodeToString(data),
	}
}

// CommandInvokeParams is the wire v2 RPC payload for `command.invoke`.
type CommandInvokeParams struct {
	Principal extsdk.Principal `json:"principal,omitempty"`
	Command   string           `json:"command"`
	Args      []string         `json:"args,omitempty"`
	Input     json.RawMessage  `json:"input,omitempty"`
	SpaceSlug string           `json:"space_slug,omitempty"`
}

// CommandInvokeResult is the wire v2 RPC response for `command.invoke`.
type CommandInvokeResult struct {
	OK      bool            `json:"ok"`
	Output  string          `json:"output,omitempty"`
	Data    json.RawMessage `json:"data,omitempty"`
	Error   string          `json:"error,omitempty"`
	ExitErr bool            `json:"exit_err,omitempty"`
}

// CancelParams is the payload for `rpc.cancel` notifications.
type CancelParams struct {
	ID     uint64 `json:"id"`
	Reason string `json:"reason,omitempty"`
}

// ConnectorSyncBatchParams is the wire v2 RPC payload for `connector.sync_batch`.
type ConnectorSyncBatchParams struct {
	Principal extsdk.Principal        `json:"principal,omitempty"`
	Request   extsdk.SyncBatchRequest `json:"request"`
}

// ConnectorWritebackParams is the wire v2 RPC payload for `connector.writeback`.
type ConnectorWritebackParams struct {
	Principal extsdk.Principal        `json:"principal,omitempty"`
	Request   extsdk.WritebackRequest `json:"request"`
}

// ActionExecuteParams is the wire v2 RPC payload for `action.execute`.
type ActionExecuteParams struct {
	Request extsdk.ActionExecuteRequest `json:"request"`
}

const (
	framePoolSmallMax  = 4 << 10
	framePoolMediumMax = 16 << 10
	framePoolLargeMax  = (64 << 10) + 512
	framePoolXLMax     = 256 << 10
)

var framePoolMaxCaps = [4]int{
	framePoolSmallMax,
	framePoolMediumMax,
	framePoolLargeMax,
	framePoolXLMax,
}

var frameBufPools = [4]sync.Pool{
	{New: func() any { b := make([]byte, 0, framePoolSmallMax); return &b }},
	{New: func() any { b := make([]byte, 0, framePoolMediumMax); return &b }},
	{New: func() any { b := make([]byte, 0, framePoolLargeMax); return &b }},
	{New: func() any { b := make([]byte, 0, framePoolXLMax); return &b }},
}

type outboundFrame struct {
	data    []byte
	poolPtr *[]byte
	poolIdx int
}

func acquireFrameBuf(est int) ([]byte, *[]byte, int) {
	var idx int
	switch {
	case est <= framePoolSmallMax:
		idx = 0
	case est <= framePoolMediumMax:
		idx = 1
	case est <= framePoolLargeMax:
		idx = 2
	case est <= framePoolXLMax:
		idx = 3
	default:
		return make([]byte, 0, est), nil, -1
	}
	bp := frameBufPools[idx].Get().(*[]byte)
	return (*bp)[:0], bp, idx
}

func releaseFrameBuf(item outboundFrame) {
	if item.poolIdx < 0 || item.poolIdx >= len(frameBufPools) || item.poolPtr == nil {
		return
	}
	if cap(item.data) > framePoolMaxCaps[item.poolIdx] {
		return
	}
	*item.poolPtr = item.data[:0]
	frameBufPools[item.poolIdx].Put(item.poolPtr)
}

func isSimpleASCIIJSONString(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			return false
		}
	}
	return true
}

func canMarshalFrameFast(f Frame) bool {
	if f.Error != nil || len(f.Attachments) > 0 || f.JSONRPC != JSONRPCVersion || !isSimpleASCIIJSONString(f.Method) || !isSimpleASCIIJSONString(f.Traceparent) {
		return false
	}
	if len(f.Params) > 0 && !validateJSONFast(f.Params) {
		return false
	}
	if len(f.Result) > 0 && !validateJSONFast(f.Result) {
		return false
	}
	return true
}

func frameFastEstimate(f Frame) int {
	est := 24 + len(f.Method) + len(f.Params) + len(f.Result) + len(f.Traceparent)
	if f.ID != 0 {
		est += 26
	}
	if len(f.Method) > 0 {
		est += 12
	}
	if len(f.Params) > 0 {
		est += 10
	}
	if len(f.Result) > 0 {
		est += 10
	}
	if len(f.Traceparent) > 0 {
		est += 18
	}
	return est
}

func appendFrameFast(buf []byte, f Frame) []byte {
	buf = append(buf, `{"jsonrpc":"2.0"`...)
	if f.ID != 0 {
		buf = append(buf, `,"id":`...)
		buf = strconv.AppendUint(buf, f.ID, 10)
	}
	if f.Method != "" {
		buf = append(buf, `,"method":"`...)
		buf = append(buf, f.Method...)
		buf = append(buf, '"')
	}
	if len(f.Params) > 0 {
		buf = append(buf, `,"params":`...)
		buf = append(buf, f.Params...)
	}
	if len(f.Result) > 0 {
		buf = append(buf, `,"result":`...)
		buf = append(buf, f.Result...)
	}
	if f.Traceparent != "" {
		buf = append(buf, `,"traceparent":"`...)
		buf = append(buf, f.Traceparent...)
		buf = append(buf, '"')
	}
	buf = append(buf, '}')
	return buf
}

func marshalFrame(f Frame) ([]byte, error) {
	if !canMarshalFrameFast(f) {
		return json.Marshal(f)
	}
	buf := make([]byte, 0, frameFastEstimate(f))
	return appendFrameFast(buf, f), nil
}

func marshalFramePooled(f Frame) (outboundFrame, error) {
	if !canMarshalFrameFast(f) {
		raw, err := json.Marshal(f)
		if err != nil {
			return outboundFrame{poolIdx: -1}, err
		}
		return outboundFrame{data: raw, poolIdx: -1}, nil
	}
	buf, bp, idx := acquireFrameBuf(frameFastEstimate(f))
	buf = appendFrameFast(buf, f)
	return outboundFrame{data: buf, poolPtr: bp, poolIdx: idx}, nil
}

func unmarshalFrame(raw []byte, dst *Frame) error {
	if dst == nil {
		return json.Unmarshal(raw, dst)
	}
	if unmarshalFrameFast(raw, dst) {
		return nil
	}
	*dst = Frame{}
	return json.Unmarshal(raw, dst)
}

func skipJSONWS(b []byte, i int) int {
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

func scanSimpleJSONStringBytes(b []byte, i int) ([]byte, int, bool) {
	if i >= len(b) || b[i] != '"' {
		return nil, 0, false
	}
	i++
	start := i
	for i < len(b) {
		c := b[i]
		if c == '"' {
			return b[start:i], i + 1, true
		}
		if c < 0x20 || c == '\\' || c >= 0x80 {
			return nil, 0, false
		}
		i++
	}
	return nil, 0, false
}

func internWireString(b []byte) string {
	switch string(b) {
	case JSONRPCVersion:
		return JSONRPCVersion
	case MethodPluginRegister:
		return MethodPluginRegister
	case MethodPluginHealth:
		return MethodPluginHealth
	case MethodToolList:
		return MethodToolList
	case MethodToolInvoke:
		return MethodToolInvoke
	case MethodResourceResolve:
		return MethodResourceResolve
	case MethodSearchQuery:
		return MethodSearchQuery
	case MethodEventDeliver:
		return MethodEventDeliver
	case MethodHTTPInvoke:
		return MethodHTTPInvoke
	case MethodCommandInvoke:
		return MethodCommandInvoke
	case MethodConnectorSyncBatch:
		return MethodConnectorSyncBatch
	case MethodConnectorWriteback:
		return MethodConnectorWriteback
	case MethodConnectorIngestWebhook:
		return MethodConnectorIngestWebhook
	case MethodConnectorDiscoverSchema:
		return MethodConnectorDiscoverSchema
	case MethodActionExecute:
		return MethodActionExecute
	case MethodOntologyQuery:
		return MethodOntologyQuery
	case MethodOntologyGet:
		return MethodOntologyGet
	case MethodOntologyMutate:
		return MethodOntologyMutate
	case MethodEventPublish:
		return MethodEventPublish
	case MethodApprovalCreate:
		return MethodApprovalCreate
	case MethodApprovalDecided:
		return MethodApprovalDecided
	case MethodSpaceLifecycle:
		return MethodSpaceLifecycle
	case MethodRPCCancel:
		return MethodRPCCancel
	case MethodEventEmit:
		return MethodEventEmit
	case MethodTriggerEnable:
		return MethodTriggerEnable
	case MethodTriggerDisable:
		return MethodTriggerDisable
	case MethodTriggerPoll:
		return MethodTriggerPoll
	case MethodToolOptions:
		return MethodToolOptions
	case MethodHostKVGet:
		return MethodHostKVGet
	case MethodHostKVSet:
		return MethodHostKVSet
	case MethodHostKVDelete:
		return MethodHostKVDelete
	case MethodHostFileUploadInline:
		return MethodHostFileUploadInline
	case MethodHostFilePresignUpload:
		return MethodHostFilePresignUpload
	case MethodHostFileCommit:
		return MethodHostFileCommit
	case MethodHostLLMInvoke:
		return MethodHostLLMInvoke
	case MethodHostCredentialRefresh:
		return MethodHostCredentialRefresh
	case MethodHostVaultPut:
		return MethodHostVaultPut
	case MethodHostVaultGet:
		return MethodHostVaultGet
	case MethodHostVaultDelete:
		return MethodHostVaultDelete
	case MethodHostDBQuery:
		return MethodHostDBQuery
	case MethodHostDBExec:
		return MethodHostDBExec
	case MethodHostDBTxBatch:
		return MethodHostDBTxBatch
	case MethodHostOntologyQuery:
		return MethodHostOntologyQuery
	case MethodHostOntologyGet:
		return MethodHostOntologyGet
	case MethodHostOntologyMutate:
		return MethodHostOntologyMutate
	case MethodHostCASPutStream:
		return MethodHostCASPutStream
	default:
		return string(b)
	}
}

func scanJSONUint64(b []byte, i int) (uint64, int, bool) {
	if i >= len(b) {
		return 0, 0, false
	}
	c := b[i]
	if c < '0' || c > '9' {
		return 0, 0, false
	}
	if c == '0' {
		i++
		if i < len(b) && ((b[i] >= '0' && b[i] <= '9') || b[i] == '.' || b[i] == 'e' || b[i] == 'E') {
			return 0, 0, false
		}
		return 0, i, true
	}
	var n uint64
	for i < len(b) {
		c = b[i]
		if c < '0' || c > '9' {
			break
		}
		d := uint64(c - '0')
		if n > (^uint64(0)-d)/10 {
			return 0, 0, false
		}
		n = n*10 + d
		i++
	}
	if i < len(b) && (b[i] == '.' || b[i] == 'e' || b[i] == 'E') {
		return 0, 0, false
	}
	return n, i, true
}

func validateJSONFast(b []byte) bool {
	i := skipJSONWS(b, 0)
	if i >= len(b) {
		return false
	}
	end, ok := scanJSONValueFast(b, i)
	if !ok {
		return false
	}
	return skipJSONWS(b, end) == len(b)
}

func scanJSONStringFast(b []byte, i int) (int, bool) {
	n := len(b)
	if i >= n || b[i] != '"' {
		return 0, false
	}
	i++
	for i < n {
		for i+8 <= n {
			v := binary.LittleEndian.Uint64(b[i:])
			if (v & 0x8080808080808080) != 0 {
				break
			}
			hasCtrl := (v - 0x2020202020202020) & ^v & 0x8080808080808080
			xq := v ^ 0x2222222222222222
			hasQuote := (xq - 0x0101010101010101) & ^xq & 0x8080808080808080
			xb := v ^ 0x5c5c5c5c5c5c5c5c
			hasSlash := (xb - 0x0101010101010101) & ^xb & 0x8080808080808080
			if (hasCtrl | hasQuote | hasSlash) != 0 {
				break
			}
			i += 8
		}
		if i >= n {
			return 0, false
		}
		c := b[i]
		if c == '"' {
			return i + 1, true
		}
		if c < 0x20 {
			return 0, false
		}
		if c == '\\' {
			i++
			if i >= n {
				return 0, false
			}
			switch b[i] {
			case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
				i++
			case 'u':
				if i+4 >= n {
					return 0, false
				}
				for j := 1; j <= 4; j++ {
					hc := b[i+j]
					if !((hc >= '0' && hc <= '9') || (hc >= 'a' && hc <= 'f') || (hc >= 'A' && hc <= 'F')) {
						return 0, false
					}
				}
				i += 5
			default:
				return 0, false
			}
			continue
		}
		if c >= 0x80 {
			r, sz := utf8.DecodeRune(b[i:])
			if r == utf8.RuneError && sz == 1 {
				return 0, false
			}
			i += sz
			continue
		}
		i++
	}
	return 0, false
}

func scanJSONNumberFast(b []byte, i int) (int, bool) {
	n := len(b)
	if i < n && b[i] == '-' {
		i++
	}
	if i >= n {
		return 0, false
	}
	if b[i] == '0' {
		i++
		if i < n && b[i] >= '0' && b[i] <= '9' {
			return 0, false
		}
	} else if b[i] >= '1' && b[i] <= '9' {
		i++
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	} else {
		return 0, false
	}
	if i < n && b[i] == '.' {
		i++
		if i >= n || b[i] < '0' || b[i] > '9' {
			return 0, false
		}
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	}
	if i < n && (b[i] == 'e' || b[i] == 'E') {
		i++
		if i < n && (b[i] == '+' || b[i] == '-') {
			i++
		}
		if i >= n || b[i] < '0' || b[i] > '9' {
			return 0, false
		}
		for i < n && b[i] >= '0' && b[i] <= '9' {
			i++
		}
	}
	return i, true
}

func scanJSONValueFast(b []byte, i int) (int, bool) {
	const (
		kindObj byte = 1
		kindArr byte = 2
	)
	var stack [64]byte
	depth := 0
	n := len(b)

	for {
		if i >= n {
			return 0, false
		}
		switch b[i] {
		case '{':
			if depth >= len(stack) {
				return 0, false
			}
			i = skipJSONWS(b, i+1)
			if i >= n {
				return 0, false
			}
			if b[i] == '}' {
				i++
			} else {
				stack[depth] = kindObj
				depth++
				next, ok := scanJSONStringFast(b, i)
				if !ok {
					return 0, false
				}
				i = skipJSONWS(b, next)
				if i >= n || b[i] != ':' {
					return 0, false
				}
				i = skipJSONWS(b, i+1)
				continue
			}
		case '[':
			if depth >= len(stack) {
				return 0, false
			}
			i = skipJSONWS(b, i+1)
			if i >= n {
				return 0, false
			}
			if b[i] == ']' {
				i++
			} else {
				stack[depth] = kindArr
				depth++
				continue
			}
		case '"':
			next, ok := scanJSONStringFast(b, i)
			if !ok {
				return 0, false
			}
			i = next
		case 't':
			if i+4 > n || b[i+1] != 'r' || b[i+2] != 'u' || b[i+3] != 'e' {
				return 0, false
			}
			i += 4
		case 'f':
			if i+5 > n || b[i+1] != 'a' || b[i+2] != 'l' || b[i+3] != 's' || b[i+4] != 'e' {
				return 0, false
			}
			i += 5
		case 'n':
			if i+4 > n || b[i+1] != 'u' || b[i+2] != 'l' || b[i+3] != 'l' {
				return 0, false
			}
			i += 4
		default:
			next, ok := scanJSONNumberFast(b, i)
			if !ok {
				return 0, false
			}
			i = next
		}

		for {
			if depth == 0 {
				return i, true
			}
			i = skipJSONWS(b, i)
			if i >= n {
				return 0, false
			}
			if stack[depth-1] == kindObj {
				if b[i] == ',' {
					i = skipJSONWS(b, i+1)
					next, ok := scanJSONStringFast(b, i)
					if !ok {
						return 0, false
					}
					i = skipJSONWS(b, next)
					if i >= n || b[i] != ':' {
						return 0, false
					}
					i = skipJSONWS(b, i+1)
					break
				}
				if b[i] == '}' {
					depth--
					i++
					continue
				}
				return 0, false
			}
			if b[i] == ',' {
				i = skipJSONWS(b, i+1)
				break
			}
			if b[i] == ']' {
				depth--
				i++
				continue
			}
			return 0, false
		}
	}
}

func unmarshalFrameFast(raw []byte, dst *Frame) bool {
	n := len(raw)
	i := skipJSONWS(raw, 0)
	if i >= n || raw[i] != '{' {
		return false
	}
	i = skipJSONWS(raw, i+1)
	var out Frame
	if i < n && raw[i] == '}' {
		i = skipJSONWS(raw, i+1)
		if i != n {
			return false
		}
		*dst = out
		return true
	}

	var seenMask uint8
	for {
		key, next, ok := scanSimpleJSONStringBytes(raw, i)
		if !ok {
			return false
		}
		i = skipJSONWS(raw, next)
		if i >= n || raw[i] != ':' {
			return false
		}
		i = skipJSONWS(raw, i+1)
		if i >= n {
			return false
		}

		switch string(key) {
		case "jsonrpc":
			if seenMask&1 != 0 {
				return false
			}
			seenMask |= 1
			v, nextPos, ok := scanSimpleJSONStringBytes(raw, i)
			if !ok {
				return false
			}
			out.JSONRPC = internWireString(v)
			i = nextPos
		case "id":
			if seenMask&2 != 0 {
				return false
			}
			seenMask |= 2
			v, nextPos, ok := scanJSONUint64(raw, i)
			if !ok {
				return false
			}
			out.ID = v
			i = nextPos
		case "method":
			if seenMask&4 != 0 {
				return false
			}
			seenMask |= 4
			v, nextPos, ok := scanSimpleJSONStringBytes(raw, i)
			if !ok {
				return false
			}
			out.Method = internWireString(v)
			i = nextPos
		case "params":
			if seenMask&8 != 0 {
				return false
			}
			seenMask |= 8
			e, ok := scanJSONValueFast(raw, i)
			if !ok {
				return false
			}
			out.Params = raw[i:e]
			i = e
		case "result":
			if seenMask&16 != 0 {
				return false
			}
			seenMask |= 16
			e, ok := scanJSONValueFast(raw, i)
			if !ok {
				return false
			}
			out.Result = raw[i:e]
			i = e
		case "traceparent":
			if seenMask&32 != 0 {
				return false
			}
			seenMask |= 32
			v, nextPos, ok := scanSimpleJSONStringBytes(raw, i)
			if !ok {
				return false
			}
			out.Traceparent = string(v)
			i = nextPos
		default:
			return false
		}

		i = skipJSONWS(raw, i)
		if i >= n {
			return false
		}
		if raw[i] == ',' {
			i = skipJSONWS(raw, i+1)
			continue
		}
		if raw[i] == '}' {
			i = skipJSONWS(raw, i+1)
			if i != n {
				return false
			}
			*dst = out
			return true
		}
		return false
	}
}
