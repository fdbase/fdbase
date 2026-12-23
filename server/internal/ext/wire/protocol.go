package wire

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// JSONRPCVersion is the wire protocol envelope version.
	JSONRPCVersion = "2.0"

	// WireProtocolVersion identifies the FDBase unified out-of-process wire protocol v2.
	WireProtocolVersion = "fdbase.wire/v2"

	// HeaderPluginToken is the preferred bearer header for Reverse WS plugin authentication.
	HeaderPluginToken = "X-FDBase-Plugin-Token"

	// DefaultMaxFrameBytes caps a single framed JSON-RPC 2.0 message (16 MiB).
	// Large binary payloads should use AttachmentRef URIs / stream URLs instead.
	DefaultMaxFrameBytes = 16 << 20
)

// The canonical universal ext/wire v2 RPC primitives.
const (
	MethodPluginRegister  = "plugin.register"
	MethodPluginHealth    = "plugin.health"
	MethodToolList        = "tool.list"
	MethodToolInvoke      = "tool.invoke"
	MethodToolCall        = "tool.call"
	MethodResourceResolve = "resource.resolve"
	MethodSearchQuery     = "search.query"
	MethodEventDeliver    = "event.deliver"
	MethodRPCCancel       = "rpc.cancel"
)

// Backward-compatible channel.* and node.* namespace methods supported natively on wire v2.
const (
	MethodChannelRegister = "channel.register"
	MethodChannelInbound  = "channel.inbound"
	MethodChannelOutbound = "channel.outbound"
	MethodChannelHealth   = "channel.health"
	MethodChannelPing     = "channel.ping"

	MethodNodeRegister  = "node.register"
	MethodNodeHealth    = "node.health"
	MethodNodeExec      = "node.exec"
	MethodNodeHeartbeat = "node.heartbeat"
)

// Standard JSON-RPC 2.0 error codes plus cancellation code.
const (
	CodeParseError     = -32700
	CodeInvalidRequest = -32600
	CodeMethodNotFound = -32601
	CodeInvalidParams  = -32602
	CodeInternalError  = -32603
	CodeCanceled       = -32800
)

var canonicalPrimitives = map[string]bool{
	MethodPluginRegister:  true,
	MethodPluginHealth:    true,
	MethodToolList:        true,
	MethodToolInvoke:      true,
	MethodToolCall:        true,
	MethodResourceResolve: true,
	MethodSearchQuery:     true,
	MethodEventDeliver:    true,
	MethodRPCCancel:       true,
}

// CanonicalPrimitives returns the universal ext/wire v2 methods.
func CanonicalPrimitives() []string {
	return []string{
		MethodPluginRegister,
		MethodPluginHealth,
		MethodToolList,
		MethodToolInvoke,
		MethodToolCall,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodRPCCancel,
	}
}

// IsSupportedMethod reports whether method is one of the 8 canonical wire v2 primitives
// or belongs to the backward-compatible `channel.*` or `node.*` namespaces.
func IsSupportedMethod(method string) bool {
	switch method {
	case MethodPluginRegister,
		MethodPluginHealth,
		MethodToolList,
		MethodToolInvoke,
		MethodToolCall,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodRPCCancel:
		return true
	}
	if strings.HasPrefix(method, "channel.") && len(method) > len("channel.") {
		return true
	}
	if strings.HasPrefix(method, "node.") && len(method) > len("node.") {
		return true
	}
	return false
}

// NormalizeMethod maps legacy channel.*/node.* lifecycle aliases onto canonical wire v2 primitives
// while preserving domain-specific namespace methods unchanged.
func NormalizeMethod(method string) string {
	switch method {
	case MethodChannelRegister, MethodNodeRegister:
		return MethodPluginRegister
	case MethodChannelHealth, MethodNodeHealth:
		return MethodPluginHealth
	default:
		return method
	}
}

// ExtractPluginToken extracts a plugin auth secret from X-FDBase-Plugin-Token or Authorization: Bearer.
func ExtractPluginToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := strings.TrimSpace(r.Header.Get(HeaderPluginToken)); tok != "" {
		return tok
	}
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			return strings.TrimSpace(auth[7:])
		}
	}
	return ""
}

// RPCError is a JSON-RPC 2.0 structured error object.
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("wire rpc error %d: %s", e.Code, e.Message)
}

// AttachmentRef passes large binary payloads (PDFs, audio, media) out-of-band via
// fdb:// URIs, short-lived pre-signed stream URLs, or local UDS read-only paths,
// avoiding 33% Base64 inflation and frame size caps.
type AttachmentRef struct {
	URI       string    `json:"uri,omitempty"`
	StreamURL string    `json:"stream_url,omitempty"`
	UDSPath   string    `json:"uds_path,omitempty"`
	MimeType  string    `json:"mime_type,omitempty"`
	SizeBytes int64     `json:"size_bytes,omitempty"`
	SHA256    string    `json:"sha256,omitempty"`
	ExpiresAt time.Time `json:"expires_at,omitempty"`
}

// Frame is the single-pass Framed JSON-RPC 2.0 wire envelope shared across Reverse WS and UDS.
// It uses a monotonic uint64 ID (zero UUID heap allocations) and raw JSON message pass-through
// (eliminating double JSON marshaling).
type Frame struct {
	JSONRPC     string          `json:"jsonrpc"`
	ID          uint64          `json:"id,omitempty"`
	Method      string          `json:"method,omitempty"`
	Params      json.RawMessage `json:"params,omitempty"`
	Result      json.RawMessage `json:"result,omitempty"`
	Error       *RPCError       `json:"error,omitempty"`
	Attachments []AttachmentRef `json:"attachments,omitempty"`
}

// marshalFrame fast-encodes common JSON-RPC 2.0 request/response frames without
// reflection overhead while preserving exact json.Marshal validation semantics.
func marshalFrame(f Frame) ([]byte, error) {
	if f.Error != nil || len(f.Attachments) > 0 || f.JSONRPC != JSONRPCVersion || !isSimpleASCIIJSONString(f.Method) {
		return json.Marshal(f)
	}
	if len(f.Params) > 0 && !json.Valid(f.Params) {
		return json.Marshal(f)
	}
	if len(f.Result) > 0 && !json.Valid(f.Result) {
		return json.Marshal(f)
	}

	est := 24 + len(f.Method) + len(f.Params) + len(f.Result)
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
	buf := make([]byte, 0, est)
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
	buf = append(buf, '}')
	return buf, nil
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

// RegisterParams is the payload for `plugin.register` (and `channel.register`/`node.register`).
type RegisterParams struct {
	PluginSlug          string              `json:"plugin_slug,omitempty"`
	Slug                string              `json:"slug,omitempty"` // Backward-compat alias for legacy channel.register.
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

// ResolvedSlug returns the normalized plugin slug from PluginSlug or legacy Slug.
func (p RegisterParams) ResolvedSlug() string {
	if s := strings.TrimSpace(p.PluginSlug); s != "" {
		return s
	}
	return strings.TrimSpace(p.Slug)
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

// RegisterResult acknowledges a successful `plugin.register` handshake.
type RegisterResult struct {
	Accepted        bool   `json:"accepted"`
	PluginSlug      string `json:"plugin_slug"`
	ProtocolVersion string `json:"protocol_version"`
}

// HealthReportParams is the optional heartbeat/status payload sent by a plugin via `plugin.health`
// (or legacy aliases `channel.health` / `node.health`).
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

// CancelParams is the payload for `rpc.cancel` notifications.
type CancelParams struct {
	ID     uint64 `json:"id"`
	Reason string `json:"reason,omitempty"`
}
