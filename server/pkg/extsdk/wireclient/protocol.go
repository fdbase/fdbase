// Package wireclient provides the official Go client SDK for FDBase ext/wire v2
// out-of-process plugins over Reverse WebSocket, Unix Domain Socket, and Streamable HTTP.
//
// It depends solely on the Go standard library, pkg/extsdk, and github.com/coder/websocket,
// with zero internal/* or database dependencies.
package wireclient

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"time"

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

	// DefaultMaxFrameBytes caps a single framed JSON-RPC 2.0 message (16 MiB).
	DefaultMaxFrameBytes uint32 = 16 << 20

	// Default timing and concurrency limits.
	DefaultReadTimeout           = 10 * time.Second
	DefaultWriteTimeout          = 5 * time.Second
	DefaultHandshakeTimeout      = 5 * time.Second
	DefaultHeartbeatInterval     = 15 * time.Second
	DefaultMaxConcurrentRequests = 64
	DefaultOutboundQueueSize     = 128
	DefaultReconnectInitial      = 200 * time.Millisecond
	DefaultReconnectMax          = 10 * time.Second
)

// Canonical ext/wire v2 RPC method names.
const (
	MethodPluginRegister  = "plugin.register"
	MethodPluginHealth    = "plugin.health"
	MethodToolList        = "tool.list"
	MethodToolInvoke      = "tool.invoke"
	MethodToolCall        = "tool.call"
	MethodResourceResolve = "resource.resolve"
	MethodSearchQuery     = "search.query"
	MethodEventDeliver    = "event.deliver"
	MethodHTTPInvoke         = "http.invoke"
	MethodCommandInvoke      = "command.invoke"
	MethodConnectorSyncBatch = "connector.sync_batch"
	MethodConnectorWriteback = "connector.writeback"
	MethodActionExecute      = "action.execute"
	MethodOntologyQuery      = "ontology.query"
	MethodOntologyGet        = "ontology.get"
	MethodOntologyMutate     = "ontology.mutate"
	MethodEventPublish       = "event.publish"
	MethodApprovalCreate     = "approval.create"
	MethodApprovalDecided    = "approval.decided"
	MethodSpaceLifecycle     = "space.lifecycle"
	MethodRPCCancel          = "rpc.cancel"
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
}

// RegisterParams is the handshake payload sent by a plugin via `plugin.register`.
type RegisterParams struct {
	PluginSlug          string              `json:"plugin_slug,omitempty"`
	Slug                string              `json:"slug,omitempty"`
	Version             string              `json:"version,omitempty"`
	Transport           string              `json:"transport,omitempty"`
	Capabilities        []string            `json:"capabilities,omitempty"`
	Adapters            []string            `json:"adapters,omitempty"`
	AdapterCapabilities map[string][]string `json:"adapter_capabilities,omitempty"`
	Tools               []extsdk.ToolSpec   `json:"tools,omitempty"`
	SearchProvider      string              `json:"search_provider,omitempty"`
	ResourceProviders   []string            `json:"resource_providers,omitempty"`
	Manifest            *extsdk.ManifestV2  `json:"manifest,omitempty"`
	LegacyManifest      *extsdk.Manifest    `json:"legacy_manifest,omitempty"`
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
type HTTPInvokeParams struct {
	Principal extsdk.Principal  `json:"principal,omitempty"`
	Method    string            `json:"method"`
	Path      string            `json:"path"`
	Query     string            `json:"query,omitempty"`
	Headers   map[string]string `json:"headers,omitempty"`
	Body      json.RawMessage   `json:"body,omitempty"`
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

// TextResponse builds an HTTPInvokeResult carrying a UTF-8 text payload in BodyText
// (e.g. text/calendar RFC 5545 ICS, text/csv, or embedded HTML/JS/CSS assets).
func TextResponse(status int, contentType, text string) HTTPInvokeResult {
	if contentType == "" {
		contentType = "text/plain; charset=utf-8"
	}
	return HTTPInvokeResult{
		StatusCode: status,
		Headers:    map[string]string{"Content-Type": contentType},
		BodyText:   text,
	}
}

// BytesResponse builds an HTTPInvokeResult carrying a base64-encoded binary payload in BodyBase64
// (e.g. embedded fonts, images, or binary assets).
func BytesResponse(status int, contentType string, data []byte) HTTPInvokeResult {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	return HTTPInvokeResult{
		StatusCode: status,
		Headers:    map[string]string{"Content-Type": contentType},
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
