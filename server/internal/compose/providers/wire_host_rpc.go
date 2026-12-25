package providers

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// WireHostRPCDeps groups Layer 0/1/3 dependencies wired into the ext/wire v2 HostRPCGateway.
type WireHostRPCDeps struct {
	DataDir   string
	EventBus  drivers.EventBus
	BlobStore drivers.BlobStore
	RunTokens *gateway.RunTokenManager
	GWClient  *gateway.Client
	Workflows func() *workflows.Service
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

	gw := extwire.NewHostRPCGateway(extwire.HostRPCConfig{
		EventBus:       deps.EventBus,
		BlobStore:      deps.BlobStore,
		LocalBlobDir:   localBlobDir,
		VerifyRunToken: verifyToken,
		KV:             &wireWorkflowKVAdapter{getWF: getWF},
		LLM:            &wireGatewayLLMAdapter{client: deps.GWClient},
		Credentials:    &wireWorkflowCredAdapter{getWF: getWF},
	})
	hub.SetHostRPC(gw)
	return gw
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
