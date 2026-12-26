package wire

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultHostMaxDepth             = extsdk.WireMaxEventDepth
	defaultHostMaxPresignFileBytes  = 100 << 20 // 100 MiB
	defaultHostPresignTTL           = 5 * time.Minute
	maxHostPresignTTL               = 15 * time.Minute
	defaultHostEventRatePerMinute   = 120
	defaultToolOptionsTimeout       = 5 * time.Second
	defaultCredentialRefreshTimeout = 15 * time.Second
	maxHostKVScopeKeyLen            = 128
	maxPendingPresignEntries        = 4096
	defaultHostLLMMaxTokensCap      = 32768
)

// HostRunTokenClaims is the verified identity & policy envelope extracted from a short-lived RunToken.
type HostRunTokenClaims struct {
	RunID       string
	OrgID       string
	UserID      string
	SpaceID     string
	ModelPolicy string
	Scopes      []string
	Depth       int
}

// HostRunTokenVerifier validates a short-lived RunToken and returns its verified claims.
type HostRunTokenVerifier func(token string) (HostRunTokenClaims, error)

// HostKVEntry is the storage record returned by HostKVStore.
type HostKVEntry struct {
	Key       string
	Value     []byte
	ExpiresAt *time.Time
	UpdatedAt time.Time
}

// HostKVStore abstracts space-isolated plugin KV persistence (backed by workflow_plugin_kv).
type HostKVStore interface {
	Get(ctx context.Context, orgID, spaceID, pluginSlug, key string) (*HostKVEntry, bool, error)
	Set(ctx context.Context, orgID, spaceID, pluginSlug, key string, value []byte, ttl time.Duration) (*HostKVEntry, error)
	Delete(ctx context.Context, orgID, spaceID, pluginSlug, key string) (bool, error)
}

// HostLLMRequest carries a verified, depth-bounded LLM completion request routed to core/gateway.
type HostLLMRequest struct {
	PluginSlug     string
	OrgID          string
	SpaceID        string
	UserID         string
	RunID          string
	ModelPolicy    string
	ModelHint      string
	Messages       []extsdk.WireHostLLMMessage
	ResponseSchema map[string]any
	JSONMode       bool
	MaxTokens      int
	Temperature    *float64
	Depth          int
}

// HostLLMInvoker executes a policy-enforced LLM request via core/gateway.
type HostLLMInvoker interface {
	Invoke(ctx context.Context, req HostLLMRequest) (*extsdk.WireHostLLMInvokeResult, error)
}

// HostCredentialRefresher refreshes an OAuth2 credential inside L1 and returns ONLY short-lived access_token + expires_at.
type HostCredentialRefresher interface {
	Refresh(ctx context.Context, orgID, spaceID, credentialRef string, force bool) (*extsdk.WireHostCredentialRefreshResult, error)
}

// HostRPCConfig configures the security-gated HostRPCGateway for ext/wire v2.
type HostRPCConfig struct {
	EventBus              drivers.EventBus
	BlobStore             drivers.BlobStore
	LocalBlobDir          string
	VerifyRunToken        HostRunTokenVerifier
	KV                  HostKVStore
	LLM                 HostLLMInvoker
	Credentials         HostCredentialRefresher
	AppDB               HostDBExecutor
	Vault               HostVaultStore
	Ontology            HostOntologyBridge
	ResolveDefaultOrgID func(ctx context.Context) string
	PresignCASURL       func(ctx context.Context, method, blobKey, sha256Hex, mimeType string, ttl time.Duration) (string, error)
	MaxDepth            int
	MaxInlineFileBytes    int
	MaxPresignFileBytes   int64
	MaxEventRatePerMinute int
	PresignTTL            time.Duration
	PresignUploadURL      func(ctx context.Context, blobKey, mimeType string, ttl time.Duration) (string, error)
	Now                   func() time.Time
}

type pendingUploadEntry struct {
	UploadID       string
	PluginSlug     string
	OrgID          string
	SpaceID        string
	BlobKey        string
	Filename       string
	MimeType       string
	ExpectedSize   int64
	ExpectedSHA256 string
	ExpiresAt      time.Time
}

// HostRPCGateway enforces identity, namespace, scope, quota, size, recursion-depth, and
// singleflight security boundaries for all plugin -> host ext/wire v2 RPCs.
type HostRPCGateway struct {
	cfg HostRPCConfig

	blobMu       sync.Mutex
	blobStore    drivers.BlobStore
	ownedBlobCAS bool

	rateMu     sync.Mutex
	eventTimes map[string][]time.Time

	uploadMu       sync.Mutex
	pendingUploads map[string]pendingUploadEntry

	credSF singleflight.Group
}

// NewHostRPCGateway constructs a security-gated HostRPCGateway with hardened defaults.
func NewHostRPCGateway(cfg HostRPCConfig) *HostRPCGateway {
	if cfg.MaxDepth <= 0 {
		cfg.MaxDepth = defaultHostMaxDepth
	}
	if cfg.MaxInlineFileBytes <= 0 || cfg.MaxInlineFileBytes > MaxInlineFileBytes {
		cfg.MaxInlineFileBytes = MaxInlineFileBytes
	}
	if cfg.MaxPresignFileBytes <= 0 {
		cfg.MaxPresignFileBytes = defaultHostMaxPresignFileBytes
	}
	if cfg.MaxEventRatePerMinute <= 0 {
		cfg.MaxEventRatePerMinute = defaultHostEventRatePerMinute
	}
	if cfg.PresignTTL <= 0 {
		cfg.PresignTTL = defaultHostPresignTTL
	}
	if cfg.PresignTTL > maxHostPresignTTL {
		cfg.PresignTTL = maxHostPresignTTL
	}
	if cfg.Now == nil {
		cfg.Now = func() time.Time { return time.Now().UTC() }
	}
	return &HostRPCGateway{
		cfg:            cfg,
		blobStore:      cfg.BlobStore,
		eventTimes:     make(map[string][]time.Time),
		pendingUploads: make(map[string]pendingUploadEntry),
	}
}

// Close releases any lazily-opened local CAS BlobStore owned by the gateway.
func (g *HostRPCGateway) Close() error {
	if g == nil {
		return nil
	}
	g.blobMu.Lock()
	bs := g.blobStore
	owned := g.ownedBlobCAS
	g.blobStore = nil
	g.ownedBlobCAS = false
	g.blobMu.Unlock()
	if owned && bs != nil {
		return bs.Close()
	}
	return nil
}

// HandlePeerRPC validates the calling peer's active registration and dispatches a plugin -> host RPC.
func (g *HostRPCGateway) HandlePeerRPC(
	ctx context.Context,
	hub *Hub,
	peer *Peer,
	method string,
	rawParams json.RawMessage,
	_ []AttachmentRef,
) (json.RawMessage, []AttachmentRef, error) {
	if g == nil {
		return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "host rpc gateway unavailable"}
	}
	slug, regMeta, rpcErr := verifyRegisteredPeer(hub, peer)
	if rpcErr != nil {
		return nil, nil, rpcErr
	}

	switch method {
	case MethodEventEmit:
		res, err := g.handleEventEmit(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostKVGet:
		res, err := g.handleKVGet(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostKVSet:
		res, err := g.handleKVSet(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostKVDelete:
		res, err := g.handleKVDelete(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostFileUploadInline:
		res, err := g.handleFileUploadInline(ctx, slug, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostFilePresignUpload:
		res, err := g.handleFilePresignUpload(ctx, slug, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostFileCommit:
		res, err := g.handleFileCommit(ctx, slug, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostLLMInvoke:
		res, err := g.handleLLMInvoke(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostCredentialRefresh:
		res, err := g.handleCredentialRefresh(ctx, slug, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostDBQuery:
		res, err := g.handleDBQuery(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostDBExec:
		res, err := g.handleDBExec(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostDBTxBatch:
		res, err := g.handleDBTxBatch(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostSecretGet, MethodHostVaultPut, MethodHostVaultGet, MethodHostVaultDelete:
		res, err := g.handleVaultRPC(ctx, slug, regMeta, method, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostOntologyQuery, MethodHostOntologyGet, MethodHostOntologyMutate:
		raw, err := g.handleOntologyRPC(ctx, slug, regMeta, method, rawParams)
		if err != nil {
			return nil, nil, err
		}
		return raw, nil, nil
	case MethodHostCASPutStream:
		res, err := g.handleCASPutStream(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostCASPresign:
		res, err := g.handleCASPresign(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	case MethodHostCASOpenFD:
		res, err := g.handleCASOpenFD(ctx, slug, regMeta, rawParams)
		return marshalHostRPCResult(res, err)
	default:
		return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: fmt.Sprintf("unhandled host rpc method %q", method)}
	}
}

func marshalHostRPCResult(res any, err error) (json.RawMessage, []AttachmentRef, error) {
	if err != nil {
		return nil, nil, err
	}
	raw, mErr := json.Marshal(res)
	if mErr != nil {
		return nil, nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("marshal host rpc response: %v", mErr)}
	}
	return raw, nil, nil
}

func verifyRegisteredPeer(hub *Hub, peer *Peer) (string, RegisterParams, *RPCError) {
	if hub == nil || peer == nil || peer.IsClosed() {
		return "", RegisterParams{}, &RPCError{Code: CodeInvalidRequest, Message: "plugin must be connected and registered"}
	}
	slug := strings.TrimSpace(peer.PluginSlug())
	if slug == "" {
		return "", RegisterParams{}, &RPCError{Code: CodeInvalidRequest, Message: "plugin must register before calling host rpc"}
	}
	active, ok := hub.GetPeer(slug)
	if !ok || active != peer {
		return "", RegisterParams{}, &RPCError{Code: CodeInvalidRequest, Message: "unregistered or superseded peer cannot invoke host rpc"}
	}
	meta, _ := hub.PeerRegistration(slug)
	return slug, meta, nil
}

func (g *HostRPCGateway) verifyTokenAndScope(runToken, requestedSpaceID, requiredScope string) (HostRunTokenClaims, string, *RPCError) {
	tok := strings.TrimSpace(runToken)
	if tok == "" {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInvalidParams, Message: "run_token is required"}
	}
	if g.cfg.VerifyRunToken == nil {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInternalError, Message: "run token verifier is not configured"}
	}
	claims, err := g.cfg.VerifyRunToken(tok)
	if err != nil {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("invalid run_token: %v", err)}
	}
	claims.OrgID = strings.TrimSpace(claims.OrgID)
	claims.SpaceID = strings.TrimSpace(claims.SpaceID)
	if claims.OrgID == "" {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInvalidRequest, Message: "run_token missing org_id"}
	}
	if !tokenHasScope(claims.Scopes, requiredScope) {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("run_token lacks required scope %q", requiredScope)}
	}
	reqSpace := strings.TrimSpace(requestedSpaceID)
	if reqSpace != "" && claims.SpaceID != "" && reqSpace != claims.SpaceID {
		return HostRunTokenClaims{}, "", &RPCError{Code: CodeInvalidRequest, Message: "space_id does not match run_token scope"}
	}
	effSpace := claims.SpaceID
	if effSpace == "" {
		effSpace = reqSpace
	}
	return claims, effSpace, nil
}

func tokenHasScope(scopes []string, required string) bool {
	if required == "" {
		return true
	}
	if len(scopes) == 0 {
		return false
	}
	for _, s := range scopes {
		s = strings.TrimSpace(s)
		if s == "*" || s == required {
			return true
		}
		if strings.HasSuffix(s, ":*") && strings.HasPrefix(required, s[:len(s)-1]) {
			return true
		}
	}
	return false
}

func (g *HostRPCGateway) checkEventRateLimit(slug string, now time.Time) bool {
	g.rateMu.Lock()
	defer g.rateMu.Unlock()
	cutoff := now.Add(-time.Minute)
	hist := g.eventTimes[slug]
	keep := hist[:0]
	for _, ts := range hist {
		if ts.After(cutoff) {
			keep = append(keep, ts)
		}
	}
	if len(keep) >= g.cfg.MaxEventRatePerMinute {
		g.eventTimes[slug] = keep
		return false
	}
	g.eventTimes[slug] = append(keep, now)
	return true
}

func (g *HostRPCGateway) handleEventEmit(
	ctx context.Context,
	slug string,
	regMeta RegisterParams,
	rawParams json.RawMessage,
) (*extsdk.WireEventEmitResult, error) {
	var p extsdk.WireEventEmitParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid event.emit params"}
	}
	if err := extsdk.ValidateWireEventTypeForPlugin(slug, p.EventType); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	// If the plugin declared ManifestV2.Events.Emits, enforce it strictly.
	if regMeta.Manifest != nil && regMeta.Manifest.Events != nil && len(regMeta.Manifest.Events.Emits) > 0 {
		allowed := false
		for _, pat := range regMeta.Manifest.Events.Emits {
			if extsdk.MatchEventPattern(strings.TrimSpace(pat), p.EventType) {
				allowed = true
				break
			}
		}
		if !allowed {
			return nil, &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("event_type %q is not declared in manifest events.emits", p.EventType)}
		}
	}
	if p.Depth < 0 || p.Depth >= g.cfg.MaxDepth {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("event depth %d exceeds max_depth %d", p.Depth, g.cfg.MaxDepth)}
	}
	if len(p.Payload) > 0 && !json.Valid(p.Payload) {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "event payload must be valid JSON"}
	}
	if uri := strings.TrimSpace(p.SubjectURI); uri != "" {
		if _, err := extsdk.ParseURI(uri); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("invalid subject_uri: %v", err)}
		}
	}

	orgID := strings.TrimSpace(p.OrgID)
	spaceID := strings.TrimSpace(p.SpaceID)
	depth := p.Depth
	if strings.TrimSpace(p.RunToken) != "" {
		claims, effSpace, rpcErr := g.verifyTokenAndScope(p.RunToken, spaceID, "event:emit")
		if rpcErr != nil {
			return nil, rpcErr
		}
		if orgID != "" && orgID != claims.OrgID {
			return nil, &RPCError{Code: CodeInvalidRequest, Message: "org_id does not match run_token"}
		}
		orgID = claims.OrgID
		spaceID = effSpace
		if claims.Depth > depth {
			depth = claims.Depth
		}
		if depth >= g.cfg.MaxDepth {
			return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("event depth %d exceeds max_depth %d", depth, g.cfg.MaxDepth)}
		}
	}

	now := g.cfg.Now().UTC()
	if !g.checkEventRateLimit(slug, now) {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: "event.emit rate limit exceeded for plugin"}
	}
	if g.cfg.EventBus == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "event bus unavailable"}
	}

	eventID := randomHexID("evt")
	// Preserve payload and wrap dedupe_key/depth only when absent so downstream trigger_type='event' workflows receive clean data.
	eventData := p.Payload
	if len(bytes.TrimSpace(eventData)) == 0 {
		eventData = json.RawMessage(`{}`)
	}
	if p.DedupeKey != "" || depth > 0 {
		var obj map[string]any
		if json.Unmarshal(eventData, &obj) == nil && obj != nil {
			if p.DedupeKey != "" {
				if _, exists := obj["dedupe_key"]; !exists {
					obj["dedupe_key"] = p.DedupeKey
				}
			}
			if depth > 0 {
				obj["_depth"] = depth
			}
			if encoded, err := json.Marshal(obj); err == nil {
				eventData = encoded
			}
		}
	}

	evt := drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          eventID,
		Type:        strings.TrimSpace(p.EventType),
		Source:      "ext:" + slug,
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  strings.TrimSpace(p.SubjectURI),
		Time:        now,
		Data:        eventData,
	}
	if err := g.cfg.EventBus.Publish(ctx, evt); err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("publish event: %v", err)}
	}
	return &extsdk.WireEventEmitResult{
		Accepted:  true,
		EventID:   eventID,
		EventType: evt.Type,
		EmittedAt: now,
	}, nil
}

func buildScopedKVKey(scopeKey, key string) (string, *RPCError) {
	key = strings.TrimSpace(key)
	if key == "" || len(key) > 384 || strings.IndexByte(key, 0) >= 0 {
		return "", &RPCError{Code: CodeInvalidParams, Message: "invalid kv key"}
	}
	scopeKey = strings.TrimSpace(scopeKey)
	if scopeKey == "" {
		return key, nil
	}
	if len(scopeKey) > maxHostKVScopeKeyLen || strings.Contains(scopeKey, "..") || strings.IndexByte(scopeKey, 0) >= 0 {
		return "", &RPCError{Code: CodeInvalidParams, Message: "invalid kv scope_key"}
	}
	return scopeKey + ":" + key, nil
}

func (g *HostRPCGateway) handleKVGet(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*extsdk.WireHostKVResult, error) {
	var p extsdk.WireHostKVParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.kv.get params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, "", p.SpaceID, "host:kv")
	if rpcErr != nil {
		return nil, rpcErr
	}
	fullKey, rpcErr := buildScopedKVKey(p.ScopeKey, p.Key)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if g.cfg.KV == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "plugin kv store unavailable"}
	}
	entry, found, err := g.cfg.KV.Get(ctx, claims.OrgID, spaceID, slug, fullKey)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	if !found || entry == nil {
		return &extsdk.WireHostKVResult{Found: false, Key: strings.TrimSpace(p.Key)}, nil
	}
	updated := entry.UpdatedAt.UTC()
	return &extsdk.WireHostKVResult{
		Found:     true,
		Key:       strings.TrimSpace(p.Key),
		ValueB64:  base64.StdEncoding.EncodeToString(entry.Value),
		SizeBytes: len(entry.Value),
		ExpiresAt: entry.ExpiresAt,
		UpdatedAt: &updated,
	}, nil
}

func (g *HostRPCGateway) handleKVSet(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*extsdk.WireHostKVResult, error) {
	var p extsdk.WireHostKVParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.kv.set params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, "", p.SpaceID, "host:kv")
	if rpcErr != nil {
		return nil, rpcErr
	}
	fullKey, rpcErr := buildScopedKVKey(p.ScopeKey, p.Key)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if p.TTLSec < 0 {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "ttl_sec must be >= 0"}
	}
	if base64.StdEncoding.DecodedLen(len(p.ValueB64)) > extsdk.WireMaxKVValueBytes+3 {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("kv value exceeds %d bytes limit", extsdk.WireMaxKVValueBytes)}
	}
	val, err := base64.StdEncoding.DecodeString(p.ValueB64)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "value_b64 must be valid base64"}
	}
	if len(val) > extsdk.WireMaxKVValueBytes {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("kv value %d bytes exceeds %d bytes limit", len(val), extsdk.WireMaxKVValueBytes)}
	}
	if g.cfg.KV == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "plugin kv store unavailable"}
	}
	entry, err := g.cfg.KV.Set(ctx, claims.OrgID, spaceID, slug, fullKey, val, time.Duration(p.TTLSec)*time.Second)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	updated := entry.UpdatedAt.UTC()
	return &extsdk.WireHostKVResult{
		Found:     true,
		Key:       strings.TrimSpace(p.Key),
		SizeBytes: len(val),
		ExpiresAt: entry.ExpiresAt,
		UpdatedAt: &updated,
	}, nil
}

func (g *HostRPCGateway) handleKVDelete(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*extsdk.WireHostKVResult, error) {
	var p extsdk.WireHostKVParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.kv.delete params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, "", p.SpaceID, "host:kv")
	if rpcErr != nil {
		return nil, rpcErr
	}
	fullKey, rpcErr := buildScopedKVKey(p.ScopeKey, p.Key)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if g.cfg.KV == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "plugin kv store unavailable"}
	}
	deleted, err := g.cfg.KV.Delete(ctx, claims.OrgID, spaceID, slug, fullKey)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	return &extsdk.WireHostKVResult{
		Deleted: deleted,
		Key:     strings.TrimSpace(p.Key),
	}, nil
}

func (g *HostRPCGateway) resolveBlobStore() (drivers.BlobStore, *RPCError) {
	g.blobMu.Lock()
	defer g.blobMu.Unlock()
	if g.blobStore != nil {
		return g.blobStore, nil
	}
	if strings.TrimSpace(g.cfg.LocalBlobDir) == "" {
		return nil, &RPCError{Code: CodeInternalError, Message: "blob store unavailable"}
	}
	cas, err := drivers.NewLocalCASBlobStore(g.cfg.LocalBlobDir)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("init local blob store: %v", err)}
	}
	g.blobStore = cas
	g.ownedBlobCAS = true
	return g.blobStore, nil
}

func wireBlobURI(spaceID, slug, digest string) string {
	spaceSeg := strings.TrimSpace(spaceID)
	if spaceSeg == "" {
		spaceSeg = "global"
	}
	return fmt.Sprintf("fdb://%s/ext:%s/blob/%s", spaceSeg, slug, digest)
}

func (g *HostRPCGateway) handleFileUploadInline(ctx context.Context, slug string, rawParams json.RawMessage) (*extsdk.WireHostFileUploadResult, error) {
	var p extsdk.WireHostFileUploadInlineParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.file.upload_inline params"}
	}
	claims, spaceID, rpcErr := g.verifyTokenAndScope(p.RunToken, p.SpaceID, "host:file")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if err := extsdk.ValidateWireFilename(p.Filename); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if err := extsdk.ValidateWireMimeType(p.MimeType); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	// Pre-check base64 length BEFORE allocating decode buffer (strict <= 4 MiB hard cap).
	if base64.StdEncoding.DecodedLen(len(p.ContentB64)) > g.cfg.MaxInlineFileBytes+3 {
		return nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("inline file exceeds %d bytes hard cap; use host.file.presign_upload + host.file.commit", g.cfg.MaxInlineFileBytes),
		}
	}
	data, err := base64.StdEncoding.DecodeString(p.ContentB64)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "content_b64 must be valid base64"}
	}
	if len(data) > g.cfg.MaxInlineFileBytes {
		return nil, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("inline file %d bytes exceeds %d bytes hard cap; use host.file.presign_upload + host.file.commit", len(data), g.cfg.MaxInlineFileBytes),
		}
	}

	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])
	if want := strings.ToLower(strings.TrimSpace(p.SHA256)); want != "" {
		if subtle.ConstantTimeCompare([]byte(digest), []byte(want)) != 1 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "sha256 mismatch"}
		}
	}

	bs, rpcErr := g.resolveBlobStore()
	if rpcErr != nil {
		return nil, rpcErr
	}
	mimeType := strings.ToLower(strings.TrimSpace(p.MimeType))
	blobKey := drivers.CASBlobKey(claims.OrgID, digest)
	if _, err := bs.Put(ctx, blobKey, bytes.NewReader(data), int64(len(data)), mimeType); err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("store inline file: %v", err)}
	}
	return &extsdk.WireHostFileUploadResult{
		URI:       wireBlobURI(spaceID, slug, digest),
		BlobKey:   blobKey,
		Filename:  strings.TrimSpace(p.Filename),
		MimeType:  mimeType,
		SizeBytes: int64(len(data)),
		SHA256:    digest,
		CreatedAt: g.cfg.Now().UTC(),
	}, nil
}

func (g *HostRPCGateway) handleFilePresignUpload(ctx context.Context, slug string, rawParams json.RawMessage) (*extsdk.WireHostFilePresignResult, error) {
	var p extsdk.WireHostFilePresignParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.file.presign_upload params"}
	}
	claims, spaceID, rpcErr := g.verifyTokenAndScope(p.RunToken, p.SpaceID, "host:file")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if err := extsdk.ValidateWireFilename(p.Filename); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if err := extsdk.ValidateWireMimeType(p.MimeType); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
	}
	if p.SizeBytes <= 0 || p.SizeBytes > g.cfg.MaxPresignFileBytes {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("size_bytes %d must be between 1 and %d", p.SizeBytes, g.cfg.MaxPresignFileBytes)}
	}
	ttl := g.cfg.PresignTTL
	if p.TTLSec > 0 {
		reqTTL := time.Duration(p.TTLSec) * time.Second
		if reqTTL < ttl {
			ttl = reqTTL
		}
		if reqTTL <= maxHostPresignTTL && reqTTL > ttl {
			ttl = reqTTL
		}
	}

	uploadID := randomHexID("upl")
	mimeType := strings.ToLower(strings.TrimSpace(p.MimeType))
	blobKey := drivers.CASBlobKey(claims.OrgID, "staging-"+slug+"-"+uploadID)

	var uploadURL string
	var err error
	if g.cfg.PresignUploadURL != nil {
		uploadURL, err = g.cfg.PresignUploadURL(ctx, blobKey, mimeType, ttl)
	} else {
		bs, bsErr := g.resolveBlobStore()
		if bsErr != nil {
			return nil, bsErr
		}
		uploadURL, err = bs.PresignPut(ctx, blobKey, mimeType, ttl)
	}
	if err != nil {
		if errors.Is(err, drivers.ErrPresignUnavailable) {
			return nil, &RPCError{Code: CodeInvalidRequest, Message: "presigned upload unavailable without S3 public endpoint; use host.file.upload_inline for <= 4 MiB files"}
		}
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("presign upload: %v", err)}
	}

	now := g.cfg.Now().UTC()
	exp := now.Add(ttl)

	g.uploadMu.Lock()
	for id, entry := range g.pendingUploads {
		if !entry.ExpiresAt.After(now) {
			delete(g.pendingUploads, id)
		}
	}
	if len(g.pendingUploads) >= maxPendingPresignEntries {
		g.uploadMu.Unlock()
		return nil, &RPCError{Code: CodeInternalError, Message: "too many pending presigned uploads"}
	}
	g.pendingUploads[uploadID] = pendingUploadEntry{
		UploadID:       uploadID,
		PluginSlug:     slug,
		OrgID:          claims.OrgID,
		SpaceID:        spaceID,
		BlobKey:        blobKey,
		Filename:       strings.TrimSpace(p.Filename),
		MimeType:       mimeType,
		ExpectedSize:   p.SizeBytes,
		ExpectedSHA256: strings.ToLower(strings.TrimSpace(p.SHA256)),
		ExpiresAt:      exp,
	}
	g.uploadMu.Unlock()

	return &extsdk.WireHostFilePresignResult{
		UploadID:  uploadID,
		UploadURL: uploadURL,
		Method:    "PUT",
		Headers:   map[string]string{"Content-Type": mimeType},
		BlobKey:   blobKey,
		ExpiresAt: exp,
	}, nil
}

func (g *HostRPCGateway) handleFileCommit(ctx context.Context, slug string, rawParams json.RawMessage) (*extsdk.WireHostFileUploadResult, error) {
	var p extsdk.WireHostFileCommitParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.file.commit params"}
	}
	claims, spaceID, rpcErr := g.verifyTokenAndScope(p.RunToken, "", "host:file")
	if rpcErr != nil {
		return nil, rpcErr
	}
	uploadID := strings.TrimSpace(p.UploadID)
	if uploadID == "" {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "upload_id is required"}
	}

	now := g.cfg.Now().UTC()
	g.uploadMu.Lock()
	entry, ok := g.pendingUploads[uploadID]
	if !ok {
		g.uploadMu.Unlock()
		return nil, &RPCError{Code: CodeInvalidParams, Message: "unknown or already committed upload_id"}
	}
	if !entry.ExpiresAt.After(now) {
		delete(g.pendingUploads, uploadID)
		g.uploadMu.Unlock()
		return nil, &RPCError{Code: CodeInvalidRequest, Message: "presigned upload expired"}
	}
	if entry.PluginSlug != slug || entry.OrgID != claims.OrgID || entry.SpaceID != spaceID {
		g.uploadMu.Unlock()
		return nil, &RPCError{Code: CodeInvalidRequest, Message: "upload_id does not belong to caller scope"}
	}
	delete(g.pendingUploads, uploadID)
	g.uploadMu.Unlock()

	bs, rpcErr := g.resolveBlobStore()
	if rpcErr != nil {
		return nil, rpcErr
	}
	info, err := bs.Stat(ctx, entry.BlobKey)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("uploaded blob not found: %v", err)}
	}
	if info.SizeBytes <= 0 || info.SizeBytes > g.cfg.MaxPresignFileBytes {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("committed blob size %d out of range", info.SizeBytes)}
	}
	if p.SizeBytes > 0 && info.SizeBytes != p.SizeBytes {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("blob size mismatch: got %d, want %d", info.SizeBytes, p.SizeBytes)}
	}
	if entry.ExpectedSize > 0 && info.SizeBytes != entry.ExpectedSize {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("blob size mismatch against presign: got %d, want %d", info.SizeBytes, entry.ExpectedSize)}
	}

	// Stream-hash stored blob to produce authoritative SHA-256 and validate optional client digest.
	rc, _, err := bs.Get(ctx, entry.BlobKey)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("verify committed blob: %v", err)}
	}
	h := sha256.New()
	n, copyErr := io.Copy(h, io.LimitReader(rc, g.cfg.MaxPresignFileBytes+1))
	_ = rc.Close()
	if copyErr != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("hash committed blob: %v", copyErr)}
	}
	if n > g.cfg.MaxPresignFileBytes {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "committed blob exceeds max presign size"}
	}
	digest := hex.EncodeToString(h.Sum(nil))
	wantSHA := strings.ToLower(strings.TrimSpace(p.SHA256))
	if wantSHA == "" {
		wantSHA = entry.ExpectedSHA256
	}
	if wantSHA != "" && subtle.ConstantTimeCompare([]byte(digest), []byte(wantSHA)) != 1 {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "committed blob sha256 mismatch"}
	}

	return &extsdk.WireHostFileUploadResult{
		URI:       wireBlobURI(entry.SpaceID, slug, digest),
		BlobKey:   entry.BlobKey,
		Filename:  entry.Filename,
		MimeType:  entry.MimeType,
		SizeBytes: info.SizeBytes,
		SHA256:    digest,
		CreatedAt: now,
	}, nil
}

func pluginHasLLMPermission(regMeta RegisterParams) bool {
	isLLMScope := func(s string) bool {
		switch strings.ToLower(strings.TrimSpace(s)) {
		case "model:llm", "host:llm", "llm:invoke", "permission.model.llm", MethodHostLLMInvoke, "host:*", "*":
			return true
		default:
			return false
		}
	}
	if regMeta.Manifest != nil {
		for _, s := range regMeta.Manifest.Permissions.Scopes {
			if isLLMScope(s) {
				return true
			}
		}
		for _, s := range regMeta.Manifest.DeclaredScopes {
			if isLLMScope(s) {
				return true
			}
		}
	}
	for _, c := range regMeta.Capabilities {
		if isLLMScope(c) {
			return true
		}
	}
	return false
}

func (g *HostRPCGateway) handleLLMInvoke(
	ctx context.Context,
	slug string,
	regMeta RegisterParams,
	rawParams json.RawMessage,
) (*extsdk.WireHostLLMInvokeResult, error) {
	var p extsdk.WireHostLLMInvokeParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.llm.invoke params"}
	}
	if !pluginHasLLMPermission(regMeta) {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: "plugin lacks model:llm / permission.model.llm declaration"}
	}
	claims, spaceID, isDaemon, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, "", "", "host:llm")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if isDaemon && (p.MaxTokens <= 0 || p.MaxTokens > DefaultDaemonLLMMaxTokens) {
		p.MaxTokens = DefaultDaemonLLMMaxTokens
	}
	if p.Depth < 0 {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "depth must be >= 0"}
	}
	effDepth := p.Depth
	if claims.Depth > effDepth {
		effDepth = claims.Depth
	}
	effDepth++
	if effDepth > g.cfg.MaxDepth {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("host.llm.invoke depth %d exceeds max_depth %d", effDepth, g.cfg.MaxDepth)}
	}
	if len(p.Messages) == 0 {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "messages must not be empty"}
	}
	for i, m := range p.Messages {
		role := strings.ToLower(strings.TrimSpace(m.Role))
		switch role {
		case "system", "user", "assistant", "tool":
		default:
			return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("messages[%d] invalid role %q", i, m.Role)}
		}
	}
	if p.MaxTokens < 0 || p.MaxTokens > defaultHostLLMMaxTokensCap {
		return nil, &RPCError{Code: CodeInvalidParams, Message: fmt.Sprintf("max_tokens must be between 0 and %d", defaultHostLLMMaxTokensCap)}
	}
	if g.cfg.LLM == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host llm gateway unavailable"}
	}

	res, err := g.cfg.LLM.Invoke(ctx, HostLLMRequest{
		PluginSlug:     slug,
		OrgID:          claims.OrgID,
		SpaceID:        spaceID,
		UserID:         claims.UserID,
		RunID:          claims.RunID,
		ModelPolicy:    claims.ModelPolicy,
		ModelHint:      strings.TrimSpace(p.ModelHint),
		Messages:       p.Messages,
		ResponseSchema: p.ResponseSchema,
		JSONMode:       p.JSONMode || len(p.ResponseSchema) > 0,
		MaxTokens:      p.MaxTokens,
		Temperature:    p.Temperature,
		Depth:          effDepth,
	})
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	return res, nil
}

func (g *HostRPCGateway) handleCredentialRefresh(ctx context.Context, _ string, rawParams json.RawMessage) (*extsdk.WireHostCredentialRefreshResult, error) {
	var p extsdk.WireHostCredentialRefreshParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.credential.refresh params"}
	}
	claims, spaceID, rpcErr := g.verifyTokenAndScope(p.RunToken, "", "host:credential")
	if rpcErr != nil {
		return nil, rpcErr
	}
	credRef := strings.TrimSpace(p.CredentialID)
	if credRef == "" {
		credRef = strings.TrimSpace(p.CredentialSlot)
	}
	if credRef == "" {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "credential_id or credential_slot is required"}
	}
	if g.cfg.Credentials == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "credential refresher unavailable"}
	}

	// Coalesce concurrent refreshes for the same (org_id, credential_id) to prevent OAuth2 refresh storms.
	sfKey := claims.OrgID + ":" + credRef
	val, err, _ := g.credSF.Do(sfKey, func() (any, error) {
		refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), defaultCredentialRefreshTimeout)
		defer cancel()
		return g.cfg.Credentials.Refresh(refreshCtx, claims.OrgID, spaceID, credRef, p.ForceRefresh)
	})
	if ctx.Err() != nil {
		return nil, &RPCError{Code: CodeCanceled, Message: ctx.Err().Error()}
	}
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	tok, ok := val.(*extsdk.WireHostCredentialRefreshResult)
	if !ok || tok == nil || strings.TrimSpace(tok.AccessToken) == "" {
		return nil, &RPCError{Code: CodeInternalError, Message: "credential refresher returned empty access_token"}
	}
	// Return a fresh copy containing ONLY short-lived access token metadata (never client_secret / refresh_token).
	return &extsdk.WireHostCredentialRefreshResult{
		CredentialID: tok.CredentialID,
		AccessToken:  tok.AccessToken,
		TokenType:    tok.TokenType,
		ExpiresAt:    tok.ExpiresAt.UTC(),
		Scope:        tok.Scope,
	}, nil
}

func randomHexID(prefix string) string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return prefix + "_" + hex.EncodeToString(b[:])
}

// --- Typed Host -> Plugin Ecosystem Trigger & Dynamic Options RPC Helpers ---

// EnableTrigger invokes `trigger.enable` on the connected plugin identified by slug.
func (h *Hub) EnableTrigger(ctx context.Context, slug string, params extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error) {
	return h.callTriggerLifecycle(ctx, slug, MethodTriggerEnable, params)
}

// DisableTrigger invokes `trigger.disable` on the connected plugin identified by slug.
func (h *Hub) DisableTrigger(ctx context.Context, slug string, params extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error) {
	return h.callTriggerLifecycle(ctx, slug, MethodTriggerDisable, params)
}

func (h *Hub) callTriggerLifecycle(ctx context.Context, slug, method string, params extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error) {
	if strings.TrimSpace(params.WorkflowID) == "" || strings.TrimSpace(params.TriggerID) == "" {
		return nil, fmt.Errorf("wire: %s requires workflow_id and trigger_id", method)
	}
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	payload, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("wire: marshal %s: %w", method, err)
	}
	raw, _, err := p.Call(ctx, method, payload)
	if err != nil {
		return nil, err
	}
	var res extsdk.WireTriggerLifecycleResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode %s result: %w", method, err)
		}
	}
	return &res, nil
}

// PollTrigger invokes `trigger.poll` on the connected plugin identified by slug (driven by L1 HA scheduler).
func (h *Hub) PollTrigger(ctx context.Context, slug string, params extsdk.WireTriggerPollParams) (*extsdk.WireTriggerPollResult, error) {
	if strings.TrimSpace(params.WorkflowID) == "" || strings.TrimSpace(params.TriggerID) == "" {
		return nil, errors.New("wire: trigger.poll requires workflow_id and trigger_id")
	}
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	payload, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("wire: marshal trigger.poll: %w", err)
	}
	raw, _, err := p.Call(ctx, MethodTriggerPoll, payload)
	if err != nil {
		return nil, err
	}
	var res extsdk.WireTriggerPollResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode trigger.poll result: %w", err)
		}
	}
	return &res, nil
}

// FetchToolOptions invokes `tool.options` on the connected plugin identified by slug (5s default timeout).
func (h *Hub) FetchToolOptions(ctx context.Context, slug string, params extsdk.WireToolOptionsParams) (*extsdk.WireToolOptionsResult, error) {
	if strings.TrimSpace(params.ToolName) == "" || strings.TrimSpace(params.FieldName) == "" {
		return nil, errors.New("wire: tool.options requires tool_name and field_name")
	}
	p, ok := h.GetPeer(slug)
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrPluginOffline, slug)
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultToolOptionsTimeout)
		defer cancel()
	}
	payload, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("wire: marshal tool.options: %w", err)
	}
	raw, _, err := p.Call(ctx, MethodToolOptions, payload)
	if err != nil {
		return nil, err
	}
	var res extsdk.WireToolOptionsResult
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &res); err != nil {
			return nil, fmt.Errorf("wire: decode tool.options result: %w", err)
		}
	}
	return &res, nil
}
