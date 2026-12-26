package providers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/appdb"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// WireHostRPCDeps groups Layer 0/1/3 dependencies wired into the ext/wire v2 HostRPCGateway.
type WireHostRPCDeps struct {
	DataDir             string
	EventBus            drivers.EventBus
	BlobStore           drivers.BlobStore
	RunTokens           *gateway.RunTokenManager
	GWClient            *gateway.Client
	Workflows           func() *workflows.Service
	Ontology            func() *ontology.Service
	AppDB               *appdb.AppPlanePool
	Vault               *platformcrypto.Vault
	ResolveDefaultOrgID func(ctx context.Context) string
	ResolveSpaceSlug    func(ctx context.Context, spaceID string) string
}

// AttachWireHostRPC constructs and installs the security-gated ext/wire v2 HostRPCGateway on hub.
// The caller should invoke Close() on the returned gateway during daemon shutdown.
func AttachWireHostRPC(hub *extwire.Hub, deps WireHostRPCDeps) *extwire.HostRPCGateway {
	if hub == nil {
		return nil
	}
	getWF := deps.Workflows
	if getWF == nil {
		getWF = func() *workflows.Service { return nil }
	}
	getOnt := deps.Ontology
	if getOnt == nil {
		getOnt = func() *ontology.Service { return nil }
	}

	var verifyToken extwire.HostRunTokenVerifier
	if deps.RunTokens != nil {
		verifyToken = func(tok string) (extwire.HostRunTokenClaims, error) {
			c, err := deps.RunTokens.Verify(tok)
			if err != nil {
				return extwire.HostRunTokenClaims{}, err
			}
			return extwire.HostRunTokenClaims{
				RunID:       c.RunID,
				OrgID:       c.OrgID,
				UserID:      c.UserID,
				SpaceID:     c.SpaceID,
				ModelPolicy: c.ModelPolicy,
				Scopes:      append([]string(nil), c.Scopes...),
			}, nil
		}
	}

	localBlobDir := ""
	if deps.BlobStore == nil && strings.TrimSpace(deps.DataDir) != "" {
		// Reuse the control-plane exclusive 0700 standard blobs directory.
		localBlobDir = filepath.Join(deps.DataDir, "blobs")
	}

	var appDBExec extwire.HostDBExecutor
	if deps.AppDB != nil {
		appDBExec = &wireAppDBAdapter{pool: deps.AppDB}
	}

	var vaultStore extwire.HostVaultStore
	if deps.Vault != nil {
		vaultStore = &wireVaultSecretAdapter{
			vault:   deps.Vault,
			getWF:   getWF,
			dataDir: strings.TrimSpace(deps.DataDir),
		}
	}

	var presignCAS func(ctx context.Context, method, blobKey, sha256Hex, mimeType string, ttl time.Duration) (string, error)
	if deps.BlobStore != nil {
		presignCAS = func(ctx context.Context, method, blobKey, _, mimeType string, ttl time.Duration) (string, error) {
			if ttl <= 0 || ttl > extwire.MaxCASPresignTTL {
				ttl = extwire.MaxCASPresignTTL
			}
			switch strings.ToUpper(strings.TrimSpace(method)) {
			case "GET":
				return deps.BlobStore.PresignGet(ctx, blobKey, ttl)
			case "PUT":
				return deps.BlobStore.PresignPut(ctx, blobKey, mimeType, ttl)
			default:
				return "", fmt.Errorf("unsupported presign method %q", method)
			}
		}
	}

	gw := extwire.NewHostRPCGateway(extwire.HostRPCConfig{
		EventBus:            deps.EventBus,
		BlobStore:           deps.BlobStore,
		LocalBlobDir:        localBlobDir,
		VerifyRunToken:      verifyToken,
		KV:                  &wireWorkflowKVAdapter{getWF: getWF},
		LLM:                 &wireGatewayLLMAdapter{client: deps.GWClient},
		Credentials:         &wireWorkflowCredAdapter{getWF: getWF},
		AppDB:               appDBExec,
		Vault:               vaultStore,
		Ontology:            &wireOntologyBridgeAdapter{getOnt: getOnt, resolveSpaceSlug: deps.ResolveSpaceSlug},
		ResolveDefaultOrgID: deps.ResolveDefaultOrgID,
		PresignCASURL:       presignCAS,
	})
	hub.SetHostRPC(gw)
	return gw
}

type wireAppDBAdapter struct {
	pool *appdb.AppPlanePool
}

func (a *wireAppDBAdapter) Query(ctx context.Context, pluginSlug, orgID, spaceID string, stmt extwire.HostDBStatement) (*extwire.HostDBQueryResult, error) {
	if a.pool == nil {
		return nil, errors.New("app plane db pool unavailable")
	}
	res, err := a.pool.Query(ctx, pluginSlug, orgID, spaceID, appdb.Statement{
		SQL:  stmt.SQL,
		Args: stmt.Args,
	})
	if err != nil {
		return nil, err
	}
	return &extwire.HostDBQueryResult{
		Columns:   res.Columns,
		Rows:      res.Rows,
		RowCount:  res.RowCount,
		Truncated: res.Truncated,
	}, nil
}

func (a *wireAppDBAdapter) Exec(ctx context.Context, pluginSlug, orgID, spaceID string, stmt extwire.HostDBStatement) (*extwire.HostDBExecResult, error) {
	if a.pool == nil {
		return nil, errors.New("app plane db pool unavailable")
	}
	res, err := a.pool.Exec(ctx, pluginSlug, orgID, spaceID, appdb.Statement{
		SQL:  stmt.SQL,
		Args: stmt.Args,
	})
	if err != nil {
		return nil, err
	}
	return &extwire.HostDBExecResult{
		RowsAffected: res.RowsAffected,
		CommandTag:   res.CommandTag,
	}, nil
}

func (a *wireAppDBAdapter) TxBatch(ctx context.Context, pluginSlug, orgID, spaceID string, stmts []extwire.HostDBStatement) (*extwire.HostDBTxBatchResult, error) {
	if a.pool == nil {
		return nil, errors.New("app plane db pool unavailable")
	}
	batch := make([]appdb.Statement, len(stmts))
	for i, s := range stmts {
		batch[i] = appdb.Statement{SQL: s.SQL, Args: s.Args}
	}
	res, err := a.pool.TxBatch(ctx, pluginSlug, orgID, spaceID, batch)
	if err != nil {
		return nil, err
	}
	out := make([]extwire.HostDBExecResult, len(res.Results))
	for i, r := range res.Results {
		out[i] = extwire.HostDBExecResult{RowsAffected: r.RowsAffected, CommandTag: r.CommandTag}
	}
	return &extwire.HostDBTxBatchResult{Results: out}, nil
}

const pluginVaultEncryptDomain = "fdbase-plugin-vault-v1"

type wireVaultSecretAdapter struct {
	vault   *platformcrypto.Vault
	getWF   func() *workflows.Service
	dataDir string

	fileMu sync.Mutex
}

func pluginVaultAAD(orgID, pluginSlug, key string) []byte {
	return []byte("org=" + orgID + "|plugin=" + pluginSlug + "|key=" + key)
}

func pluginVaultFileKey(orgID, pluginSlug, key string) string {
	sum := sha256.Sum256([]byte(orgID + "\x00" + pluginSlug + "\x00" + key))
	return hex.EncodeToString(sum[:]) + ".enc"
}

func (a *wireVaultSecretAdapter) PutSecret(ctx context.Context, orgID, pluginSlug, key string, value []byte) error {
	if a.vault == nil {
		return errors.New("host encryption vault unavailable")
	}
	ct, err := a.vault.Encrypt(pluginVaultEncryptDomain, value, pluginVaultAAD(orgID, pluginSlug, key))
	if err != nil {
		return fmt.Errorf("encrypt plugin secret: %w", err)
	}
	if wf := a.getWF(); wf != nil {
		_, err = wf.PluginKVSet(ctx, orgID, "__plugin_vault__", pluginSlug, "vault:"+key, []byte(ct), 0)
		return err
	}
	if a.dataDir == "" {
		return errors.New("plugin vault backing store unavailable")
	}
	a.fileMu.Lock()
	defer a.fileMu.Unlock()
	dir := filepath.Join(a.dataDir, "plugin-vault")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	f, err := root.OpenFile(pluginVaultFileKey(orgID, pluginSlug, key), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, wErr := f.Write([]byte(ct))
	cErr := f.Close()
	if wErr != nil {
		return wErr
	}
	return cErr
}

func (a *wireVaultSecretAdapter) GetSecret(ctx context.Context, orgID, pluginSlug, key string) ([]byte, bool, error) {
	if a.vault == nil {
		return nil, false, errors.New("host encryption vault unavailable")
	}
	var ct string
	if wf := a.getWF(); wf != nil {
		entry, found, err := wf.PluginKVGet(ctx, orgID, "__plugin_vault__", pluginSlug, "vault:"+key)
		if err != nil || !found || entry == nil {
			return nil, found, err
		}
		ct = string(entry.Value)
	} else {
		if a.dataDir == "" {
			return nil, false, nil
		}
		a.fileMu.Lock()
		dir := filepath.Join(a.dataDir, "plugin-vault")
		root, err := os.OpenRoot(dir)
		if err != nil {
			a.fileMu.Unlock()
			if errors.Is(err, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, false, err
		}
		raw, rErr := root.ReadFile(pluginVaultFileKey(orgID, pluginSlug, key))
		_ = root.Close()
		a.fileMu.Unlock()
		if rErr != nil {
			if errors.Is(rErr, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, false, rErr
		}
		ct = string(raw)
	}
	plain, err := a.vault.Decrypt(pluginVaultEncryptDomain, ct, pluginVaultAAD(orgID, pluginSlug, key))
	if err != nil {
		return nil, false, fmt.Errorf("decrypt plugin secret: %w", err)
	}
	return plain, true, nil
}

func (a *wireVaultSecretAdapter) DeleteSecret(ctx context.Context, orgID, pluginSlug, key string) (bool, error) {
	if wf := a.getWF(); wf != nil {
		return wf.PluginKVDelete(ctx, orgID, "__plugin_vault__", pluginSlug, "vault:"+key)
	}
	if a.dataDir == "" {
		return false, nil
	}
	a.fileMu.Lock()
	defer a.fileMu.Unlock()
	dir := filepath.Join(a.dataDir, "plugin-vault")
	root, err := os.OpenRoot(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	defer root.Close()
	err = root.Remove(pluginVaultFileKey(orgID, pluginSlug, key))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

type wireOntologyBridgeAdapter struct {
	getOnt           func() *ontology.Service
	resolveSpaceSlug func(ctx context.Context, spaceID string) string
}

func splitNamespaceType(raw string) (string, string) {
	raw = strings.TrimSpace(raw)
	if idx := strings.IndexByte(raw, '.'); idx > 0 && idx < len(raw)-1 {
		return raw[:idx], raw[idx+1:]
	}
	return "default", raw
}

func (a *wireOntologyBridgeAdapter) spaceSlug(ctx context.Context, spaceID string) string {
	if a.resolveSpaceSlug != nil && strings.TrimSpace(spaceID) != "" {
		if s := strings.TrimSpace(a.resolveSpaceSlug(ctx, spaceID)); s != "" {
			return s
		}
	}
	return spaceID
}

func (a *wireOntologyBridgeAdapter) Query(ctx context.Context, _ string, req extwire.HostOntologyQueryParams) (json.RawMessage, error) {
	svc := a.getOnt()
	if svc == nil {
		return nil, errors.New("ontology service unavailable")
	}
	ns, objType := splitNamespaceType(req.ObjectType)
	var filters []ontology.FilterClause
	for k, v := range req.Filter {
		filters = append(filters, ontology.FilterClause{Property: k, Op: "eq", Value: v})
	}
	res, err := svc.QueryObjects(ctx, req.SpaceID, a.spaceSlug(ctx, req.SpaceID), req.Principal, ontology.QueryObjectsInput{
		Namespace:  ns,
		ObjectType: objType,
		Filters:    filters,
		Limit:      req.Limit,
	})
	if err != nil {
		return nil, err
	}
	return json.Marshal(res)
}

func (a *wireOntologyBridgeAdapter) Get(ctx context.Context, _ string, req extwire.HostOntologyGetParams) (json.RawMessage, error) {
	svc := a.getOnt()
	if svc == nil {
		return nil, errors.New("ontology service unavailable")
	}
	ns, objType := splitNamespaceType(req.ObjectType)
	res, err := svc.GetObject(ctx, req.SpaceID, a.spaceSlug(ctx, req.SpaceID), req.Principal, ns, objType, req.ObjectID)
	if err != nil {
		return nil, err
	}
	return json.Marshal(res)
}

func (a *wireOntologyBridgeAdapter) Mutate(ctx context.Context, _ string, req extwire.HostOntologyMutateParams) (json.RawMessage, error) {
	svc := a.getOnt()
	if svc == nil {
		return nil, errors.New("ontology service unavailable")
	}
	ns, actionType := splitNamespaceType(req.Action)
	if ns == "default" && strings.Contains(req.ObjectType, ".") {
		ns, _ = splitNamespaceType(req.ObjectType)
	}
	params := make(map[string]any, len(req.Data)+1)
	for k, v := range req.Data {
		params[k] = v
	}
	if strings.TrimSpace(req.ObjectID) != "" {
		if _, exists := params["object_id"]; !exists {
			params["object_id"] = strings.TrimSpace(req.ObjectID)
		}
	}
	res, err := svc.ExecuteAction(ctx, req.OrgID, req.SpaceID, a.spaceSlug(ctx, req.SpaceID), req.Principal, ontology.ActionExecuteInput{
		Namespace:  ns,
		ActionType: actionType,
		Parameters: params,
	})
	if err != nil {
		return nil, err
	}
	return json.Marshal(res)
}

type wireWorkflowKVAdapter struct {
	getWF func() *workflows.Service
}

func (a *wireWorkflowKVAdapter) Get(ctx context.Context, orgID, spaceID, pluginSlug, key string) (*extwire.HostKVEntry, bool, error) {
	wf := a.getWF()
	if wf == nil {
		return nil, false, errors.New("workflows plugin kv unavailable")
	}
	e, found, err := wf.PluginKVGet(ctx, orgID, spaceID, pluginSlug, key)
	if err != nil || !found || e == nil {
		return nil, found, err
	}
	return &extwire.HostKVEntry{
		Key:       e.Key,
		Value:     e.Value,
		ExpiresAt: e.ExpiresAt,
		UpdatedAt: e.UpdatedAt,
	}, true, nil
}

func (a *wireWorkflowKVAdapter) Set(ctx context.Context, orgID, spaceID, pluginSlug, key string, val []byte, ttl time.Duration) (*extwire.HostKVEntry, error) {
	wf := a.getWF()
	if wf == nil {
		return nil, errors.New("workflows plugin kv unavailable")
	}
	e, err := wf.PluginKVSet(ctx, orgID, spaceID, pluginSlug, key, val, ttl)
	if err != nil {
		return nil, err
	}
	return &extwire.HostKVEntry{
		Key:       e.Key,
		Value:     e.Value,
		ExpiresAt: e.ExpiresAt,
		UpdatedAt: e.UpdatedAt,
	}, nil
}

func (a *wireWorkflowKVAdapter) Delete(ctx context.Context, orgID, spaceID, pluginSlug, key string) (bool, error) {
	wf := a.getWF()
	if wf == nil {
		return false, errors.New("workflows plugin kv unavailable")
	}
	return wf.PluginKVDelete(ctx, orgID, spaceID, pluginSlug, key)
}

type wireGatewayLLMAdapter struct {
	client *gateway.Client
}

func (a *wireGatewayLLMAdapter) Invoke(ctx context.Context, req extwire.HostLLMRequest) (*extsdk.WireHostLLMInvokeResult, error) {
	if a.client == nil {
		return nil, errors.New("gateway llm client unavailable")
	}
	msgs := make([]gateway.ChatMessage, len(req.Messages))
	for i, m := range req.Messages {
		msgs[i] = gateway.ChatMessage{
			Role:    m.Role,
			Content: m.Content,
			Name:    m.Name,
		}
	}
	resp, err := a.client.ChatCompletion(ctx, gateway.ChatRequest{
		OrgID:       req.OrgID,
		SpaceID:     req.SpaceID,
		UserID:      req.UserID,
		RunID:       req.RunID,
		ModelAlias:  req.ModelHint,
		Messages:    msgs,
		MaxTokens:   req.MaxTokens,
		Temperature: req.Temperature,
		JSONMode:    req.JSONMode,
		Source:      "wire:" + req.PluginSlug,
	})
	if err != nil {
		return nil, err
	}
	return &extsdk.WireHostLLMInvokeResult{
		Content:      resp.Content,
		FinishReason: resp.FinishReason,
		Usage: extsdk.WireHostLLMUsage{
			PromptTokens:     resp.Usage.PromptTokens,
			CompletionTokens: resp.Usage.CompletionTokens,
			TotalTokens:      resp.Usage.TotalTokens,
			Model:            resp.Usage.Model,
			ProviderSlug:     resp.Usage.ProviderSlug,
		},
	}, nil
}

type wireWorkflowCredAdapter struct {
	getWF func() *workflows.Service
}

func (a *wireWorkflowCredAdapter) Refresh(ctx context.Context, orgID, spaceID, credRef string, force bool) (*extsdk.WireHostCredentialRefreshResult, error) {
	wf := a.getWF()
	if wf == nil {
		return nil, errors.New("workflows credential refresher unavailable")
	}
	tok, err := wf.RefreshOAuth2Credential(ctx, orgID, spaceID, credRef, force, nil)
	if err != nil {
		return nil, err
	}
	return &extsdk.WireHostCredentialRefreshResult{
		CredentialID: tok.CredentialID,
		AccessToken:  tok.AccessToken,
		TokenType:    tok.TokenType,
		ExpiresAt:    tok.ExpiresAt,
		Scope:        tok.Scope,
	}, nil
}
