package wire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// MaxCASPresignTTL enforces the <= 60s security ceiling on short-lived S3 CAS presigned URLs.
	MaxCASPresignTTL = 60 * time.Second
	// DefaultDaemonLLMMaxTokens caps budgeted daemon plugin host.llm.invoke calls when no RunToken is present.
	DefaultDaemonLLMMaxTokens = 4096
)

// HostDBStatement represents a single parameterized SQL statement passed over host.db.*.
type HostDBStatement struct {
	SQL  string `json:"sql"`
	Args []any  `json:"args,omitempty"`
}

// HostDBQueryResult mirrors appdb.QueryResult without coupling wire to pgx.
type HostDBQueryResult struct {
	Columns   []string         `json:"columns"`
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"row_count"`
	Truncated bool             `json:"truncated,omitempty"`
}

// HostDBExecResult mirrors appdb.ExecResult.
type HostDBExecResult struct {
	RowsAffected int64  `json:"rows_affected"`
	CommandTag   string `json:"command_tag,omitempty"`
}

// HostDBTxBatchResult mirrors appdb.TxBatchResult.
type HostDBTxBatchResult struct {
	Results []HostDBExecResult `json:"results"`
}

// HostDBExecutor abstracts the kernel-managed AppPlanePool (`MaxConns=8`, SET LOCAL ROLE + FORCE RLS).
type HostDBExecutor interface {
	Query(ctx context.Context, pluginSlug, orgID, spaceID string, stmt HostDBStatement) (*HostDBQueryResult, error)
	Exec(ctx context.Context, pluginSlug, orgID, spaceID string, stmt HostDBStatement) (*HostDBExecResult, error)
	TxBatch(ctx context.Context, pluginSlug, orgID, spaceID string, stmts []HostDBStatement) (*HostDBTxBatchResult, error)
}

// HostVaultStore abstracts encrypted per-plugin secret storage backed by L1 Vault
// (plugins never see .master.key or other plugins' secrets).
type HostVaultStore interface {
	PutSecret(ctx context.Context, orgID, pluginSlug, key string, value []byte) error
	GetSecret(ctx context.Context, orgID, pluginSlug, key string) ([]byte, bool, error)
	DeleteSecret(ctx context.Context, orgID, pluginSlug, key string) (bool, error)
}

// HostOntologyBridge abstracts Plugin -> Host `host.ontology.{query,get,mutate}` execution
// enforcing caller Principal and manifest declaredScopes intersection.
type HostOntologyBridge interface {
	Query(ctx context.Context, pluginSlug string, req HostOntologyQueryParams) (json.RawMessage, error)
	Get(ctx context.Context, pluginSlug string, req HostOntologyGetParams) (json.RawMessage, error)
	Mutate(ctx context.Context, pluginSlug string, req HostOntologyMutateParams) (json.RawMessage, error)
}

// HostDBQueryParams is the wire payload for `host.db.query` and `host.db.exec`.
type HostDBQueryParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id,omitempty"`
	SpaceID  string `json:"space_id,omitempty"`
	SQL      string `json:"sql"`
	Args     []any  `json:"args,omitempty"`
}

// HostDBTxBatchParams is the wire payload for `host.db.tx_batch`.
type HostDBTxBatchParams struct {
	RunToken   string            `json:"run_token,omitempty"`
	OrgID      string            `json:"org_id,omitempty"`
	SpaceID    string            `json:"space_id,omitempty"`
	Statements []HostDBStatement `json:"statements"`
}

// HostVaultParams is the wire payload for `host.secret.get` and `host.vault.{put,get,delete}_secret`.
type HostVaultParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id,omitempty"`
	Key      string `json:"key"`
	ValueB64 string `json:"value_b64,omitempty"`
	Value    string `json:"value,omitempty"`
}

// HostVaultResult is returned by `host.secret.get` and `host.vault.*`.
type HostVaultResult struct {
	Key      string `json:"key"`
	Found    bool   `json:"found"`
	Stored   bool   `json:"stored,omitempty"`
	Deleted  bool   `json:"deleted,omitempty"`
	ValueB64 string `json:"value_b64,omitempty"`
	Value    string `json:"value,omitempty"`
}

// HostOntologyQueryParams is the wire payload for `host.ontology.query`.
type HostOntologyQueryParams struct {
	RunToken   string           `json:"run_token,omitempty"`
	OrgID      string           `json:"org_id,omitempty"`
	SpaceID    string           `json:"space_id,omitempty"`
	Principal  extsdk.Principal `json:"principal,omitempty"`
	ObjectType string           `json:"object_type"`
	Filter     map[string]any   `json:"filter,omitempty"`
	Limit      int              `json:"limit,omitempty"`
	Cursor     string           `json:"cursor,omitempty"`
}

// HostOntologyGetParams is the wire payload for `host.ontology.get`.
type HostOntologyGetParams struct {
	RunToken   string           `json:"run_token,omitempty"`
	OrgID      string           `json:"org_id,omitempty"`
	SpaceID    string           `json:"space_id,omitempty"`
	Principal  extsdk.Principal `json:"principal,omitempty"`
	ObjectType string           `json:"object_type"`
	ObjectID   string           `json:"object_id"`
}

// HostOntologyMutateParams is the wire payload for `host.ontology.mutate`.
type HostOntologyMutateParams struct {
	RunToken   string           `json:"run_token,omitempty"`
	OrgID      string           `json:"org_id,omitempty"`
	SpaceID    string           `json:"space_id,omitempty"`
	Principal  extsdk.Principal `json:"principal,omitempty"`
	Action     string           `json:"action"`
	ObjectType string           `json:"object_type"`
	ObjectID   string           `json:"object_id,omitempty"`
	Data       map[string]any   `json:"data,omitempty"`
	ApprovalID string           `json:"approval_id,omitempty"`
}

// HostCASPutStreamParams streams a plugin-scoped CAS blob via `host.cas.put_stream`.
type HostCASPutStreamParams struct {
	RunToken       string `json:"run_token,omitempty"`
	OrgID          string `json:"org_id,omitempty"`
	MimeType       string `json:"mime_type,omitempty"`
	ExpectedSHA256 string `json:"expected_sha256,omitempty"`
	DataB64        string `json:"data_b64"`
}

// HostCASPutStreamResult is returned by `host.cas.put_stream`.
type HostCASPutStreamResult struct {
	BlobKey      string `json:"blob_key"`
	SHA256       string `json:"sha256"`
	SizeBytes    int64  `json:"size_bytes"`
	Deduplicated bool   `json:"deduplicated"`
}

// HostCASPresignParams requests a <= 60s short-lived S3 CAS presigned URL.
type HostCASPresignParams struct {
	RunToken   string `json:"run_token,omitempty"`
	OrgID      string `json:"org_id,omitempty"`
	Method     string `json:"method"` // GET | PUT
	SHA256     string `json:"sha256"`
	MimeType   string `json:"mime_type,omitempty"`
	TTLSeconds int    `json:"ttl_seconds,omitempty"`
}

// HostCASPresignResult returns a <= 60s presigned CAS URL bound to plugin prefix & SHA-256.
type HostCASPresignResult struct {
	BlobKey   string    `json:"blob_key"`
	Method    string    `json:"method"`
	URL       string    `json:"url"`
	ExpiresAt time.Time `json:"expires_at"`
}

// HostCASOpenFDParams requests a zero-copy local read-only CAS blob handle for co-located UDS plugins.
type HostCASOpenFDParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id,omitempty"`
	SHA256   string `json:"sha256"`
}

// HostCASOpenFDResult describes the verified local immutable CAS object.
type HostCASOpenFDResult struct {
	BlobKey   string `json:"blob_key"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"size_bytes"`
	ReadOnly  bool   `json:"read_only"`
	LocalPath string `json:"local_path,omitempty"`
}

func pluginManifestHasScope(regMeta RegisterParams, required string) bool {
	req := strings.ToLower(strings.TrimSpace(required))
	if req == "" {
		return true
	}
	checkList := func(list []string) bool {
		for _, raw := range list {
			s := strings.ToLower(strings.TrimSpace(raw))
			if s == "" {
				continue
			}
			if s == "*" || s == "host:*" || s == req {
				return true
			}
			if strings.HasSuffix(s, ":*") && strings.HasPrefix(req, s[:len(s)-1]) {
				return true
			}
		}
		return false
	}
	if regMeta.Manifest != nil {
		if checkList(regMeta.Manifest.DeclaredScopes) || checkList(regMeta.Manifest.Permissions.Scopes) {
			return true
		}
	}
	return checkList(regMeta.Capabilities)
}

func isValidTenantIdentifier(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	if strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= 0x20 || c == '/' || c == '\\' || c == 0x7f {
			return false
		}
	}
	return true
}

// verifiedHostOntologyPrincipal constructs a strictly host-verified Principal from authenticated
// RunToken or daemon claims, ignoring any untrusted principal fields supplied in plugin JSON.
func verifiedHostOntologyPrincipal(slug string, claims HostRunTokenClaims, isDaemon bool) extsdk.Principal {
	role := "member"
	if isDaemon {
		role = "service"
	}
	userID := strings.TrimSpace(claims.UserID)
	if userID == "" {
		userID = "plugin:" + slug
	}
	return extsdk.Principal{
		OrgID:  claims.OrgID,
		UserID: userID,
		Role:   role,
		Scopes: append([]string(nil), claims.Scopes...),
	}
}

// verifyTokenOrDaemonScope authorizes a plugin -> host RPC either via a workflow short-lived RunToken
// OR (when RunToken is empty) via manifest-declared daemon plugin scope authorization.
func (g *HostRPCGateway) verifyTokenOrDaemonScope(
	ctx context.Context,
	slug string,
	regMeta RegisterParams,
	runToken string,
	requestedOrgID string,
	requestedSpaceID string,
	requiredScope string,
) (HostRunTokenClaims, string, bool, *RPCError) {
	if strings.TrimSpace(runToken) != "" {
		claims, spaceID, rpcErr := g.verifyTokenAndScope(runToken, requestedSpaceID, requiredScope)
		if rpcErr != nil {
			return claims, spaceID, false, rpcErr
		}
		if !isValidTenantIdentifier(claims.OrgID) {
			return HostRunTokenClaims{}, "", false, &RPCError{Code: CodeInvalidParams, Message: "invalid org_id in run_token"}
		}
		if spaceID != "" && !isValidTenantIdentifier(spaceID) {
			return HostRunTokenClaims{}, "", false, &RPCError{Code: CodeInvalidParams, Message: "invalid space_id"}
		}
		return claims, spaceID, false, nil
	}
	if !pluginManifestHasScope(regMeta, requiredScope) {
		return HostRunTokenClaims{}, "", false, &RPCError{
			Code:    CodeInvalidParams,
			Message: fmt.Sprintf("run_token is required (or manifest must declare daemon scope %q)", requiredScope),
		}
	}
	orgID := strings.TrimSpace(requestedOrgID)
	if orgID == "" && g.cfg.ResolveDefaultOrgID != nil {
		orgID = strings.TrimSpace(g.cfg.ResolveDefaultOrgID(ctx))
	}
	if orgID == "" {
		return HostRunTokenClaims{}, "", false, &RPCError{Code: CodeInvalidParams, Message: "org_id is required for daemon host rpc"}
	}
	if !isValidTenantIdentifier(orgID) {
		return HostRunTokenClaims{}, "", false, &RPCError{Code: CodeInvalidParams, Message: "invalid org_id"}
	}
	spaceID := strings.TrimSpace(requestedSpaceID)
	if spaceID != "" && !isValidTenantIdentifier(spaceID) {
		return HostRunTokenClaims{}, "", false, &RPCError{Code: CodeInvalidParams, Message: "invalid space_id"}
	}
	claims := HostRunTokenClaims{
		OrgID:   orgID,
		SpaceID: spaceID,
		UserID:  "plugin:" + slug,
		RunID:   "daemon:" + slug,
		Scopes:  []string{requiredScope},
	}
	return claims, spaceID, true, nil
}

func (g *HostRPCGateway) handleDBQuery(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostDBQueryResult, error) {
	var p HostDBQueryParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.db.query params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "host:db")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if g.cfg.AppDB == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host appdb pool unavailable"}
	}
	res, err := g.cfg.AppDB.Query(ctx, slug, claims.OrgID, spaceID, HostDBStatement{SQL: p.SQL, Args: p.Args})
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: err.Error()}
	}
	return res, nil
}

func (g *HostRPCGateway) handleDBExec(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostDBExecResult, error) {
	var p HostDBQueryParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.db.exec params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "host:db")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if g.cfg.AppDB == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host appdb pool unavailable"}
	}
	res, err := g.cfg.AppDB.Exec(ctx, slug, claims.OrgID, spaceID, HostDBStatement{SQL: p.SQL, Args: p.Args})
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: err.Error()}
	}
	return res, nil
}

func (g *HostRPCGateway) handleDBTxBatch(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostDBTxBatchResult, error) {
	var p HostDBTxBatchParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.db.tx_batch params"}
	}
	claims, spaceID, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "host:db")
	if rpcErr != nil {
		return nil, rpcErr
	}
	if g.cfg.AppDB == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host appdb pool unavailable"}
	}
	res, err := g.cfg.AppDB.TxBatch(ctx, slug, claims.OrgID, spaceID, p.Statements)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: err.Error()}
	}
	return res, nil
}

func (g *HostRPCGateway) handleVaultRPC(ctx context.Context, slug string, regMeta RegisterParams, method string, rawParams json.RawMessage) (*HostVaultResult, error) {
	var p HostVaultParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host vault params"}
	}
	reqScope := "host:vault"
	if method == MethodHostSecretGet {
		reqScope = "host:secret"
	}
	claims, _, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, "", reqScope)
	if rpcErr != nil && method == MethodHostSecretGet {
		// Allow host:vault to satisfy host.secret.get as well.
		claims, _, _, rpcErr = g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, "", "host:vault")
	}
	if rpcErr != nil {
		return nil, rpcErr
	}
	key := strings.TrimSpace(p.Key)
	if key == "" || len(key) > 128 || strings.Contains(key, "..") || strings.ContainsAny(key, "/\\\x00") {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid secret key"}
	}
	if g.cfg.Vault == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host vault store unavailable"}
	}

	switch method {
	case MethodHostVaultPut:
		var val []byte
		if p.ValueB64 != "" {
			dec, err := base64.StdEncoding.DecodeString(p.ValueB64)
			if err != nil {
				return nil, &RPCError{Code: CodeInvalidParams, Message: "value_b64 must be valid base64"}
			}
			val = dec
		} else {
			val = []byte(p.Value)
		}
		if len(val) == 0 || len(val) > 64<<10 {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "secret value must be between 1 and 65536 bytes"}
		}
		if err := g.cfg.Vault.PutSecret(ctx, claims.OrgID, slug, key, val); err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return &HostVaultResult{Key: key, Stored: true, Found: true}, nil
	case MethodHostVaultDelete:
		del, err := g.cfg.Vault.DeleteSecret(ctx, claims.OrgID, slug, key)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		return &HostVaultResult{Key: key, Deleted: del}, nil
	default: // MethodHostSecretGet, MethodHostVaultGet
		val, found, err := g.cfg.Vault.GetSecret(ctx, claims.OrgID, slug, key)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
		}
		if !found {
			return &HostVaultResult{Key: key, Found: false}, nil
		}
		return &HostVaultResult{
			Key:      key,
			Found:    true,
			ValueB64: base64.StdEncoding.EncodeToString(val),
			Value:    string(val),
		}, nil
	}
}

func (g *HostRPCGateway) handleOntologyRPC(ctx context.Context, slug string, regMeta RegisterParams, method string, rawParams json.RawMessage) (json.RawMessage, error) {
	if g.cfg.Ontology == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "host ontology bridge unavailable"}
	}
	switch method {
	case MethodHostOntologyQuery:
		var p HostOntologyQueryParams
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.ontology.query params"}
		}
		claims, spaceID, isDaemon, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "ontology:read")
		if rpcErr != nil {
			return nil, rpcErr
		}
		p.OrgID = claims.OrgID
		if spaceID != "" {
			p.SpaceID = spaceID
		}
		p.Principal = verifiedHostOntologyPrincipal(slug, claims, isDaemon)
		return g.cfg.Ontology.Query(ctx, slug, p)
	case MethodHostOntologyGet:
		var p HostOntologyGetParams
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.ontology.get params"}
		}
		claims, spaceID, isDaemon, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "ontology:read")
		if rpcErr != nil {
			return nil, rpcErr
		}
		p.OrgID = claims.OrgID
		if spaceID != "" {
			p.SpaceID = spaceID
		}
		p.Principal = verifiedHostOntologyPrincipal(slug, claims, isDaemon)
		return g.cfg.Ontology.Get(ctx, slug, p)
	case MethodHostOntologyMutate:
		var p HostOntologyMutateParams
		if err := json.Unmarshal(rawParams, &p); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.ontology.mutate params"}
		}
		claims, spaceID, isDaemon, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, p.SpaceID, "ontology:write")
		if rpcErr != nil {
			return nil, rpcErr
		}
		p.OrgID = claims.OrgID
		if spaceID != "" {
			p.SpaceID = spaceID
		}
		p.Principal = verifiedHostOntologyPrincipal(slug, claims, isDaemon)
		return g.cfg.Ontology.Mutate(ctx, slug, p)
	default:
		return nil, &RPCError{Code: CodeMethodNotFound, Message: method}
	}
}

func isValidCASDigestHex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func pluginCASBlobKey(orgID, slug, shaHex string) string {
	return fmt.Sprintf("blobs/%s/ext/%s/%s/%s", orgID, slug, shaHex[:2], shaHex)
}

func (g *HostRPCGateway) handleCASPutStream(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostCASPutStreamResult, error) {
	var p HostCASPutStreamParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.cas.put_stream params"}
	}
	claims, _, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, "", "blob:cas_write")
	if rpcErr != nil {
		return nil, rpcErr
	}
	raw, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "data_b64 must be valid base64"}
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	if exp := strings.ToLower(strings.TrimSpace(p.ExpectedSHA256)); exp != "" && exp != digest {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "expected_sha256 mismatch"}
	}
	bs, rpcErr := g.resolveBlobStore()
	if rpcErr != nil {
		return nil, rpcErr
	}
	key := pluginCASBlobKey(claims.OrgID, slug, digest)
	if info, statErr := bs.Stat(ctx, key); statErr == nil && info.SizeBytes >= 0 {
		return &HostCASPutStreamResult{
			BlobKey:      key,
			SHA256:       digest,
			SizeBytes:    info.SizeBytes,
			Deduplicated: true,
		}, nil
	}
	if _, err := bs.Put(ctx, key, bytes.NewReader(raw), int64(len(raw)), strings.TrimSpace(p.MimeType)); err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: fmt.Sprintf("cas put: %v", err)}
	}
	return &HostCASPutStreamResult{
		BlobKey:      key,
		SHA256:       digest,
		SizeBytes:    int64(len(raw)),
		Deduplicated: false,
	}, nil
}

func (g *HostRPCGateway) handleCASPresign(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostCASPresignResult, error) {
	var p HostCASPresignParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.cas.presign params"}
	}
	method := strings.ToUpper(strings.TrimSpace(p.Method))
	reqScope := "blob:cas_read"
	switch method {
	case "GET":
	case "PUT":
		reqScope = "blob:cas_write"
	default:
		return nil, &RPCError{Code: CodeInvalidParams, Message: "method must be GET or PUT"}
	}
	claims, _, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, "", reqScope)
	if rpcErr != nil {
		return nil, rpcErr
	}
	digest := strings.ToLower(strings.TrimSpace(p.SHA256))
	if !isValidCASDigestHex(digest) {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "sha256 must be 64 lowercase hex chars"}
	}
	ttl := time.Duration(p.TTLSeconds) * time.Second
	if ttl <= 0 || ttl > MaxCASPresignTTL {
		ttl = MaxCASPresignTTL
	}
	if g.cfg.PresignCASURL == nil {
		return nil, &RPCError{Code: CodeInternalError, Message: "cas presign signer unavailable"}
	}
	key := pluginCASBlobKey(claims.OrgID, slug, digest)
	signedURL, err := g.cfg.PresignCASURL(ctx, method, key, digest, strings.TrimSpace(p.MimeType), ttl)
	if err != nil {
		return nil, &RPCError{Code: CodeInternalError, Message: err.Error()}
	}
	return &HostCASPresignResult{
		BlobKey:   key,
		Method:    method,
		URL:       signedURL,
		ExpiresAt: g.cfg.Now().Add(ttl),
	}, nil
}

func (g *HostRPCGateway) handleCASOpenFD(ctx context.Context, slug string, regMeta RegisterParams, rawParams json.RawMessage) (*HostCASOpenFDResult, error) {
	var p HostCASOpenFDParams
	if err := json.Unmarshal(rawParams, &p); err != nil {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid host.cas.open_fd params"}
	}
	claims, _, _, rpcErr := g.verifyTokenOrDaemonScope(ctx, slug, regMeta, p.RunToken, p.OrgID, "", "blob:cas_read")
	if rpcErr != nil {
		return nil, rpcErr
	}
	digest := strings.ToLower(strings.TrimSpace(p.SHA256))
	if !isValidCASDigestHex(digest) {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "sha256 must be 64 lowercase hex chars"}
	}
	key := pluginCASBlobKey(claims.OrgID, slug, digest)
	localRoot := filepath.Clean(strings.TrimSpace(g.cfg.LocalBlobDir))
	if localRoot == "" || localRoot == "." {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: "local zero-copy CAS unavailable (use host.cas.presign)"}
	}
	absPath := filepath.Clean(filepath.Join(localRoot, filepath.FromSlash(key)))
	rel, relErr := filepath.Rel(localRoot, absPath)
	if relErr != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, &RPCError{Code: CodeInvalidParams, Message: "cas path escapes local blob root"}
	}
	f, fi, err := OpenReadOnlyCASFile(absPath)
	if err != nil {
		return nil, &RPCError{Code: CodeInvalidRequest, Message: fmt.Sprintf("cas blob unavailable: %v", err)}
	}
	_ = f.Close()
	return &HostCASOpenFDResult{
		BlobKey:   key,
		SHA256:    digest,
		SizeBytes: fi.Size(),
		ReadOnly:  true,
		LocalPath: absPath,
	}, nil
}

// Keep io import referenced if needed across builds.
var _ = io.EOF
