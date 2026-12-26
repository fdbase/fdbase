package wire

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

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

	// ControlLaneMaxBytes is the frame-size threshold (16 KiB) separating the high-priority
	// Control Fast-Lane from the chunked Data-Lane in dual-lane Peer outbound scheduling.
	ControlLaneMaxBytes = 16 << 10

	// DataLaneChunkBytes is the canonical 64 KiB chunk size for http.stream_chunk & CAS streaming.
	DataLaneChunkBytes = 64 << 10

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
	MethodToolOptions        = extsdk.WireMethodToolOptions
	MethodResourceResolve    = "resource.resolve"
	MethodSearchQuery        = "search.query"
	MethodEventDeliver       = "event.deliver"
	MethodEventEmit               = extsdk.WireMethodEventEmit
	MethodTriggerEnable           = extsdk.WireMethodTriggerEnable
	MethodTriggerDisable          = extsdk.WireMethodTriggerDisable
	MethodTriggerPoll             = extsdk.WireMethodTriggerPoll
	MethodHTTPInvoke              = "http.invoke"
	MethodHTTPStreamOpen          = "http.stream.open"
	MethodHTTPStreamChunk         = "http.stream.chunk"
	MethodHTTPStreamClose         = "http.stream.close"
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
	MethodChannelInbound          = "channel.inbound"
	MethodChannelOutbound         = "channel.outbound"
	MethodChannelPing             = "channel.ping"

	// Plugin -> Host security-gated Host-RPC primitives.
	MethodHostKVGet             = extsdk.WireMethodHostKVGet
	MethodHostKVSet             = extsdk.WireMethodHostKVSet
	MethodHostKVDelete          = extsdk.WireMethodHostKVDelete
	MethodHostFileUploadInline  = extsdk.WireMethodHostFileUploadInline
	MethodHostFilePresignUpload = extsdk.WireMethodHostFilePresignUpload
	MethodHostFileCommit        = extsdk.WireMethodHostFileCommit
	MethodHostLLMInvoke         = extsdk.WireMethodHostLLMInvoke
	MethodHostCredentialRefresh = extsdk.WireMethodHostCredentialRefresh
	MethodHostDBQuery           = "host.db.query"
	MethodHostDBExec            = "host.db.exec"
	MethodHostDBTxBatch         = "host.db.tx_batch"
	MethodHostSecretGet         = "host.secret.get"
	MethodHostVaultPut          = "host.vault.put_secret"
	MethodHostVaultGet          = "host.vault.get_secret"
	MethodHostVaultDelete       = "host.vault.delete_secret"
	MethodHostOntologyQuery     = "host.ontology.query"
	MethodHostOntologyGet       = "host.ontology.get"
	MethodHostOntologyMutate    = "host.ontology.mutate"
	MethodHostCASPutStream      = "host.cas.put_stream"
	MethodHostCASPresign        = "host.cas.presign"
	MethodHostCASOpenFD         = "host.cas.open_fd"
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
		MethodToolOptions,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodEventEmit,
		MethodTriggerEnable,
		MethodTriggerDisable,
		MethodTriggerPoll,
		MethodHTTPInvoke,
		MethodHTTPStreamOpen,
		MethodHTTPStreamChunk,
		MethodHTTPStreamClose,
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
		MethodChannelInbound,
		MethodChannelOutbound,
		MethodChannelPing,
		MethodHostKVGet,
		MethodHostKVSet,
		MethodHostKVDelete,
		MethodHostFileUploadInline,
		MethodHostFilePresignUpload,
		MethodHostFileCommit,
		MethodHostLLMInvoke,
		MethodHostCredentialRefresh,
		MethodHostDBQuery,
		MethodHostDBExec,
		MethodHostDBTxBatch,
		MethodHostSecretGet,
		MethodHostVaultPut,
		MethodHostVaultGet,
		MethodHostVaultDelete,
		MethodHostOntologyQuery,
		MethodHostOntologyGet,
		MethodHostOntologyMutate,
		MethodHostCASPutStream,
		MethodHostCASPresign,
		MethodHostCASOpenFD,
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
		MethodHostCredentialRefresh,
		MethodHostDBQuery,
		MethodHostDBExec,
		MethodHostDBTxBatch,
		MethodHostSecretGet,
		MethodHostVaultPut,
		MethodHostVaultGet,
		MethodHostVaultDelete,
		MethodHostOntologyQuery,
		MethodHostOntologyGet,
		MethodHostOntologyMutate,
		MethodHostCASPutStream,
		MethodHostCASPresign,
		MethodHostCASOpenFD:
		return true
	default:
		return false
	}
}

// IsSupportedMethod reports whether method is one of the canonical wire v2 primitives.
func IsSupportedMethod(method string) bool {
	switch method {
	case MethodPluginRegister,
		MethodPluginHealth,
		MethodToolList,
		MethodToolInvoke,
		MethodToolOptions,
		MethodResourceResolve,
		MethodSearchQuery,
		MethodEventDeliver,
		MethodEventEmit,
		MethodTriggerEnable,
		MethodTriggerDisable,
		MethodTriggerPoll,
		MethodHTTPInvoke,
		MethodHTTPStreamOpen,
		MethodHTTPStreamChunk,
		MethodHTTPStreamClose,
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
		MethodChannelInbound,
		MethodChannelOutbound,
		MethodChannelPing,
		MethodHostKVGet,
		MethodHostKVSet,
		MethodHostKVDelete,
		MethodHostFileUploadInline,
		MethodHostFilePresignUpload,
		MethodHostFileCommit,
		MethodHostLLMInvoke,
		MethodHostCredentialRefresh,
		MethodHostDBQuery,
		MethodHostDBExec,
		MethodHostDBTxBatch,
		MethodHostSecretGet,
		MethodHostVaultPut,
		MethodHostVaultGet,
		MethodHostVaultDelete,
		MethodHostOntologyQuery,
		MethodHostOntologyGet,
		MethodHostOntologyMutate,
		MethodHostCASPutStream,
		MethodHostCASPresign,
		MethodHostCASOpenFD:
		return true
	}
	return false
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
	Traceparent string          `json:"traceparent,omitempty"`
}

// HTTPStreamChunkParams carries a single ordered streaming frame (`http.stream.chunk`)
// over the Data-Lane for SSE or large asset streaming without 8 MiB heap buffering.
type HTTPStreamChunkParams struct {
	StreamID    string            `json:"stream_id"`
	Seq         uint64            `json:"seq"`
	StatusCode  int               `json:"status_code,omitempty"`
	ContentType string            `json:"content_type,omitempty"`
	Headers     map[string]string `json:"headers,omitempty"`
	ChunkB64    string            `json:"chunk_b64,omitempty"`
	DataText    string            `json:"data_text,omitempty"`
	DataBase64  string            `json:"data_base64,omitempty"`
	Flush       bool              `json:"flush,omitempty"`
	EOF         bool              `json:"eof,omitempty"`
}

const (
	framePoolSmallMax  = 4 << 10          // 4 KiB
	framePoolMediumMax = 16 << 10         // 16 KiB
	framePoolLargeMax  = (64 << 10) + 512 // 64 KiB + JSON-RPC envelope headroom
	framePoolXLMax     = 256 << 10        // 256 KiB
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
	poolIdx int // -1 when not pooled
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
	// Do not return over-grown buffers to a smaller size class pool.
	if cap(item.data) > framePoolMaxCaps[item.poolIdx] {
		return
	}
	*item.poolPtr = item.data[:0]
	frameBufPools[item.poolIdx].Put(item.poolPtr)
}

func frameFastEstimate(f Frame) int {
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
	buf = append(buf, '}')
	return buf
}

func canMarshalFrameFast(f Frame) bool {
	if f.Error != nil || len(f.Attachments) > 0 || f.Traceparent != "" || f.JSONRPC != JSONRPCVersion || !isSimpleASCIIJSONString(f.Method) {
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

// marshalFrame fast-encodes common JSON-RPC 2.0 request/response frames without
// reflection overhead while preserving exact json.Marshal validation semantics.
func marshalFrame(f Frame) ([]byte, error) {
	if !canMarshalFrameFast(f) {
		return json.Marshal(f)
	}
	buf := make([]byte, 0, frameFastEstimate(f))
	return appendFrameFast(buf, f), nil
}

// marshalFramePooled encodes f into a pooled buffer when possible. Callers must call
// releaseFrameBuf once the bytes are written to the underlying transport.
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
	case MethodResourceResolve:
		return MethodResourceResolve
	case MethodSearchQuery:
		return MethodSearchQuery
	case MethodEventDeliver:
		return MethodEventDeliver
	case MethodHTTPInvoke:
		return MethodHTTPInvoke
	case MethodHTTPStreamOpen:
		return MethodHTTPStreamOpen
	case MethodHTTPStreamChunk:
		return MethodHTTPStreamChunk
	case MethodHTTPStreamClose:
		return MethodHTTPStreamClose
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
	case MethodChannelInbound:
		return MethodChannelInbound
	case MethodChannelOutbound:
		return MethodChannelOutbound
	case MethodChannelPing:
		return MethodChannelPing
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
	start = i
	end, ok = scanJSONValueFast(b, i)
	if !ok {
		return 0, 0, false
	}
	return start, end, true
}

// validateJSONFast validates an RFC 8259 JSON value in a single pass with SWAR 8-byte
// string scanning (0 allocations, ~10x-15x faster than encoding/json.Valid). Returns false
// for invalid JSON or deeply nested (>64) structures so callers safely fall back to stdlib.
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
		// 8-byte SWAR fast path for printable ASCII runs without '"' or '\\'.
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

		// Value completed; unwind or advance enclosing containers.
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
			// kindArr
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

// RegisterParams is the payload for `plugin.register`.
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
	PublicRoutes        []string            `json:"public_routes,omitempty"`
	Manifest            *extsdk.ManifestV2  `json:"manifest,omitempty"`
	Metadata            map[string]string   `json:"metadata,omitempty"`
}

// ResolvedSlug returns the normalized plugin slug from PluginSlug.
func (p RegisterParams) ResolvedSlug() string {
	return strings.TrimSpace(p.PluginSlug)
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
	Principal      extsdk.Principal  `json:"principal,omitempty"`
	Method         string            `json:"method"`
	Path           string            `json:"path"`
	Query          string            `json:"query,omitempty"`
	Headers        map[string]string `json:"headers,omitempty"`
	Body           json.RawMessage   `json:"body,omitempty"`
	BodyBase64     string            `json:"body_base64,omitempty"`
	IdempotencyKey string            `json:"idempotency_key,omitempty"`
}

// HTTPStreamOpenParams initiates a streaming HTTP response over wire v2 (`http.stream.open`).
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

// HTTPStreamOpenResult acknowledges an `http.stream.open` call with status and headers.
type HTTPStreamOpenResult struct {
	Accepted   bool              `json:"accepted"`
	StatusCode int               `json:"status_code"`
	Headers    map[string]string `json:"headers,omitempty"`
	Done       bool              `json:"done,omitempty"`
	BodyText   string            `json:"body_text,omitempty"`
	BodyBase64 string            `json:"body_base64,omitempty"`
}

// HTTPStreamCloseParams terminates an open wire v2 HTTP stream (`http.stream.close`).
type HTTPStreamCloseParams struct {
	StreamID string `json:"stream_id"`
	Error    string `json:"error,omitempty"`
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
