package wire

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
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

	// MaxInlineFileBytes caps `host.file.upload_inline` decoded payloads at 4 MiB
	// so Base64-encoded JSON-RPC frames remain safely under DefaultMaxFrameBytes (16 MiB).
	MaxInlineFileBytes = extsdk.WireMaxInlineFileBytes
)

// The canonical universal ext/wire v2 RPC primitives.
const (
	MethodPluginRegister     = "plugin.register"
	MethodPluginHealth       = "plugin.health"
	MethodToolList           = "tool.list"
	MethodToolInvoke         = "tool.invoke"
	MethodToolCall           = "tool.call"
	MethodToolOptions        = extsdk.WireMethodToolOptions
	MethodResourceResolve    = "resource.resolve"
	MethodSearchQuery        = "search.query"
	MethodEventDeliver       = "event.deliver"
	MethodEventEmit               = extsdk.WireMethodEventEmit
	MethodTriggerEnable           = extsdk.WireMethodTriggerEnable
	MethodTriggerDisable          = extsdk.WireMethodTriggerDisable
	MethodTriggerPoll             = extsdk.WireMethodTriggerPoll
	MethodHTTPInvoke              = "http.invoke"
	MethodConnectorDiscoverSchema = extsdk.MethodConnectorDiscoverSchema
	MethodConnectorSyncBatch      = "connector.sync_batch"
	MethodConnectorWriteback      = "connector.writeback"
	MethodActionExecute           = "action.execute"
	MethodOntologyQuery           = "ontology.query"
	MethodOntologyGet             = "ontology.get"
	MethodOntologyMutate          = "ontology.mutate"
	MethodEventPublish            = "event.publish"
	MethodApprovalCreate          = "approval.create"
	MethodApprovalDecided         = "approval.decided"
	MethodSpaceLifecycle          = "space.lifecycle"
	MethodRPCCancel               = "rpc.cancel"

	// Plugin -> Host security-gated Host-RPC primitives.
	MethodHostKVGet             = extsdk.WireMethodHostKVGet
	MethodHostKVSet             = extsdk.WireMethodHostKVSet
	MethodHostKVDelete          = extsdk.WireMethodHostKVDelete
	MethodHostFileUploadInline  = extsdk.WireMethodHostFileUploadInline
	MethodHostFilePresignUpload = extsdk.WireMethodHostFilePresignUpload
	MethodHostFileCommit        = extsdk.WireMethodHostFileCommit
	MethodHostLLMInvoke         = extsdk.WireMethodHostLLMInvoke
	MethodHostCredentialRefresh = extsdk.WireMethodHostCredentialRefresh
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

// CanonicalPrimitives returns the universal ext/wire v2 methods.
func CanonicalPrimitives() []string {
	return []string{
		MethodPluginRegister,
		MethodPluginHealth,
		MethodToolList,
		MethodToolInvoke,
		MethodToolCall,
		MethodToolOptions,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodEventEmit,
		MethodTriggerEnable,
		MethodTriggerDisable,
		MethodTriggerPoll,
		MethodHTTPInvoke,
		MethodConnectorDiscoverSchema,
		MethodConnectorSyncBatch,
		MethodConnectorWriteback,
		MethodConnectorIngestWebhook,
		MethodActionExecute,
		MethodOntologyQuery,
		MethodOntologyGet,
		MethodOntologyMutate,
		MethodEventPublish,
		MethodApprovalCreate,
		MethodApprovalDecided,
		MethodSpaceLifecycle,
		MethodRPCCancel,
		MethodHostKVGet,
		MethodHostKVSet,
		MethodHostKVDelete,
		MethodHostFileUploadInline,
		MethodHostFilePresignUpload,
		MethodHostFileCommit,
		MethodHostLLMInvoke,
		MethodHostCredentialRefresh,
	}
}

// SupportedMethods returns a fresh copy of all canonical ext/wire v2 methods.
func SupportedMethods() []string {
	return CanonicalPrimitives()
}

// IsHostRPCMethod reports whether method is a plugin -> host Host-RPC or event.emit method
// routed through Hub's HostRPCGateway.
func IsHostRPCMethod(method string) bool {
	switch method {
	case MethodEventEmit,
		MethodHostKVGet,
		MethodHostKVSet,
		MethodHostKVDelete,
		MethodHostFileUploadInline,
		MethodHostFilePresignUpload,
		MethodHostFileCommit,
		MethodHostLLMInvoke,
		MethodHostCredentialRefresh:
		return true
	default:
		return false
	}
}

// IsSupportedMethod reports whether method is one of the canonical wire v2 primitives
// or belongs to the backward-compatible `channel.*` or `node.*` namespaces.
func IsSupportedMethod(method string) bool {
	switch method {
	case MethodPluginRegister,
		MethodPluginHealth,
		MethodToolList,
		MethodToolInvoke,
		MethodToolCall,
		MethodToolOptions,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodEventEmit,
		MethodTriggerEnable,
		MethodTriggerDisable,
		MethodTriggerPoll,
		MethodHTTPInvoke,
		MethodConnectorDiscoverSchema,
		MethodConnectorSyncBatch,
		MethodConnectorWriteback,
		MethodConnectorIngestWebhook,
		MethodActionExecute,
		MethodOntologyQuery,
		MethodOntologyGet,
		MethodOntologyMutate,
		MethodEventPublish,
		MethodApprovalCreate,
		MethodApprovalDecided,
		MethodSpaceLifecycle,
		MethodRPCCancel,
		MethodHostKVGet,
		MethodHostKVSet,
		MethodHostKVDelete,
		MethodHostFileUploadInline,
		MethodHostFilePresignUpload,
		MethodHostFileCommit,
		MethodHostLLMInvoke,
		MethodHostCredentialRefresh:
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

var (
	canonicalHeaderPluginToken = http.CanonicalHeaderKey(HeaderPluginToken)
	canonicalHeaderWireSession = http.CanonicalHeaderKey(HeaderWireSession)
)

func getHeaderFast(h http.Header, canonicalKey, rawKey string) string {
	if h == nil {
		return ""
	}
	if vals := h[canonicalKey]; len(vals) > 0 {
		return vals[0]
	}
	if rawKey != canonicalKey {
		if vals := h[rawKey]; len(vals) > 0 {
			return vals[0]
		}
	}
	return ""
}

// ExtractPluginToken extracts a plugin auth secret from X-FDBase-Plugin-Token or Authorization: Bearer.
func ExtractPluginToken(r *http.Request) string {
	if r == nil {
		return ""
	}
	if tok := strings.TrimSpace(getHeaderFast(r.Header, canonicalHeaderPluginToken, HeaderPluginToken)); tok != "" {
		return tok
	}
	if vals := r.Header["Authorization"]; len(vals) > 0 {
		if auth := strings.TrimSpace(vals[0]); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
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

// unmarshalFrame fast-decodes common JSON-RPC 2.0 wire frames without reflection or copying
// params/result payloads, falling back to encoding/json.Unmarshal for any complex, error,
// attachment, escaped, or invalid input so decoding semantics remain 100% identical.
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

func scanSimpleJSONStringBytes(b []byte, i int) (val []byte, next int, ok bool) {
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
	case MethodToolCall:
		return MethodToolCall
	case MethodResourceResolve:
		return MethodResourceResolve
	case MethodSearchQuery:
		return MethodSearchQuery
	case MethodEventDeliver:
		return MethodEventDeliver
	case MethodHTTPInvoke:
		return MethodHTTPInvoke
	case MethodConnectorDiscoverSchema:
		return MethodConnectorDiscoverSchema
	case MethodConnectorSyncBatch:
		return MethodConnectorSyncBatch
	case MethodConnectorWriteback:
		return MethodConnectorWriteback
	case MethodConnectorIngestWebhook:
		return MethodConnectorIngestWebhook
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
	case MethodToolOptions:
		return MethodToolOptions
	case MethodEventEmit:
		return MethodEventEmit
	case MethodTriggerEnable:
		return MethodTriggerEnable
	case MethodTriggerDisable:
		return MethodTriggerDisable
	case MethodTriggerPoll:
		return MethodTriggerPoll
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
	default:
		return string(b)
	}
}

func scanJSONUint64(b []byte, i int) (val uint64, next int, ok bool) {
	if i >= len(b) {
		return 0, 0, false
	}
	c := b[i]
	if c < '0' || c > '9' {
		return 0, 0, false
	}
	if c == '0' {
		// Leading zero must be single digit (e.g. 0), not 01 or 0.5.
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

func scanJSONRawValue(b []byte, i int) (start, end int, ok bool) {
	if i >= len(b) {
		return 0, 0, false
	}
	start = i
	switch b[i] {
	case '{', '[':
		depth := 0
		for i < len(b) {
			c := b[i]
			switch c {
			case '"':
				i++
				for i < len(b) {
					sc := b[i]
					if sc == '"' {
						break
					}
					if sc == '\\' {
						i += 2
						continue
					}
					i++
				}
				if i >= len(b) {
					return 0, 0, false
				}
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					end = i + 1
					if !json.Valid(b[start:end]) {
						return 0, 0, false
					}
					return start, end, true
				}
			}
			i++
		}
		return 0, 0, false
	case '"':
		i++
		escaped := false
		for i < len(b) {
			c := b[i]
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				end = i + 1
				if !json.Valid(b[start:end]) {
					return 0, 0, false
				}
				return start, end, true
			}
			i++
		}
		return 0, 0, false
	default:
		for i < len(b) {
			switch b[i] {
			case ',', '}', ']', ' ', '\t', '\r', '\n':
				end = i
				if end == start || !json.Valid(b[start:end]) {
					return 0, 0, false
				}
				return start, end, true
			}
			i++
		}
		return 0, 0, false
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
			s, e, ok := scanJSONRawValue(raw, i)
			if !ok {
				return false
			}
			out.Params = raw[s:e]
			i = e
		case "result":
			if seenMask&16 != 0 {
				return false
			}
			seenMask |= 16
			s, e, ok := scanJSONRawValue(raw, i)
			if !ok {
				return false
			}
			out.Result = raw[s:e]
			i = e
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

// HTTPInvokeParams is the wire v2 RPC payload for `http.invoke` (plugin HTTP route invocation).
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

// ConnectorDiscoverSchemaParams is the wire v2 RPC payload for `connector.discover_schema`.
type ConnectorDiscoverSchemaParams struct {
	Principal extsdk.Principal             `json:"principal,omitempty"`
	Request   extsdk.DiscoverSchemaRequest `json:"request"`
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

// OntologyQueryParams is the wire v2 RPC payload for `ontology.query`.
type OntologyQueryParams struct {
	Request extsdk.OntologyQueryRequest `json:"request"`
}

// OntologyGetParams is the wire v2 RPC payload for `ontology.get`.
type OntologyGetParams struct {
	Request extsdk.OntologyGetRequest `json:"request"`
}

// OntologyMutateParams is the wire v2 RPC payload for `ontology.mutate`.
type OntologyMutateParams struct {
	Request extsdk.OntologyMutateRequest `json:"request"`
}

// EventPublishParams is the wire v2 RPC payload for plugin -> host `event.publish`.
type EventPublishParams struct {
	Request extsdk.EventPublishRequest `json:"request"`
}

// ApprovalCreateParams is the wire v2 RPC payload for plugin -> host `approval.create`.
type ApprovalCreateParams struct {
	Request extsdk.ApprovalCreateRequest `json:"request"`
}

// ApprovalDecidedParams is the wire v2 RPC payload for host -> plugin `approval.decided`.
type ApprovalDecidedParams struct {
	Notification extsdk.ApprovalDecidedNotification `json:"notification"`
}

// SpaceLifecycleParams is the wire v2 RPC payload for host -> plugin `space.lifecycle`.
type SpaceLifecycleParams struct {
	Event extsdk.SpaceLifecycleEvent `json:"event"`
}
