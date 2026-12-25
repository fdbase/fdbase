package connectors_test

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type fakeDiscoverWireHub struct {
	mu              sync.Mutex
	lastSlug        string
	lastPrincipal   extsdk.Principal
	lastReq         extsdk.DiscoverSchemaRequest
	capturedSecrets map[string]string
	resp            *extsdk.DiscoverSchemaResponse
	err             error
}

func (f *fakeDiscoverWireHub) SyncConnectorBatch(context.Context, string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{}, nil
}

func (f *fakeDiscoverWireHub) ExecuteConnectorWriteback(context.Context, string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return &extsdk.WritebackResponse{}, nil
}

func (f *fakeDiscoverWireHub) DiscoverConnectorSchema(
	_ context.Context,
	slug string,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastSlug = slug
	f.lastPrincipal = principal
	f.lastReq = req.Sanitized()
	f.capturedSecrets = make(map[string]string, len(req.Secrets))
	for k, v := range req.Secrets {
		f.capturedSecrets[k] = v
	}
	if f.err != nil {
		return nil, f.err
	}
	return f.resp, nil
}

func TestWireSidecarDriver_DiscoverSchema_VaultSecretsPassthroughAndScrub(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "feishu-takeover", "Feishu Takeover")

	hub := &fakeDiscoverWireHub{
		resp: &extsdk.DiscoverSchemaResponse{
			SourceSystem: "feishu_bitable",
			SourceAppID:  "bascnTakeover01",
			DiscoveredAt: time.Now().UTC(),
			Tables: []extsdk.TableSchemaDescriptor{
				{
					SourceTable: "tblQuotes01",
					SourceAppID: "bascnTakeover01",
					Name:        "Trade Quotes",
					Fields: []extsdk.FieldSchemaDescriptor{
						{Key: "quote_no", Name: "Quote No", Type: "text", Primary: true},
						{Key: "customer", Name: "Customer", Type: "link", Relation: &extsdk.FieldRelationMeta{TargetTableID: "tblCustomers"}},
					},
					Metadata: map[string]any{
						"shadow_stats": map[string]any{
							"record_count":         42,
							"field_count":          2,
							"relation_field_count": 1,
						},
					},
				},
			},
		},
	}

	svc := setupConnectorsService(t, tk, netsec.Policy{}, hub)

	const secretVal = "cli_super_secret_feishu_app_secret_987654"
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "feishu-quotes-src",
		Name:        "Feishu Quotes",
		Driver:      extsdk.ConnectorDriverWireSidecar,
		PluginSlug:  "ext-conn-feishu-bitable",
		SourceTable: "tblQuotes01",
		Config: map[string]any{
			"app_token": "bascnTakeover01",
		},
		Secrets: map[string]string{
			"app_id":     "cli_a1b2c3",
			"app_secret": secretVal,
		},
		CreatedBy: tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// 1. Service.DiscoverSchema decrypts Vault secrets transiently and passes them into sidecar RPC.
	resp, resolvedSrc, err := svc.DiscoverSchema(ctx, tk.Org.ID, src.ID, extsdk.Principal{
		UserID: tk.Owner.User.ID,
		OrgID:  tk.Org.ID,
	}, extsdk.DiscoverSchemaRequest{
		SpaceSlug:    sp.Slug,
		SourceURL:    "https://demo.feishu.cn/base/bascnTakeover01?table=tblQuotes01",
		IncludeViews: true,
	})
	if err != nil {
		t.Fatalf("Service.DiscoverSchema: %v", err)
	}
	if resolvedSrc == nil || resolvedSrc.ID != src.ID {
		t.Fatalf("expected resolved source %s, got %+v", src.ID, resolvedSrc)
	}
	if resp == nil || len(resp.Tables) != 1 || resp.Tables[0].SourceTable != "tblQuotes01" {
		t.Fatalf("unexpected discover response: %+v", resp)
	}
	hub.mu.Lock()
	if hub.lastSlug != "ext-conn-feishu-bitable" {
		t.Fatalf("expected plugin slug ext-conn-feishu-bitable, got %q", hub.lastSlug)
	}
	if hub.capturedSecrets["app_secret"] != secretVal || hub.capturedSecrets["app_id"] != "cli_a1b2c3" {
		t.Fatalf("expected decrypted Vault secrets passed to sidecar, got keys=%v", hub.capturedSecrets)
	}
	if hub.lastReq.Config["app_token"] != "bascnTakeover01" {
		t.Fatalf("expected source config merged into request, got %+v", hub.lastReq.Config)
	}
	hub.mu.Unlock()

	// 2. When sidecar returns an error containing the secret value, it MUST be scrubbed.
	hub.mu.Lock()
	hub.err = errors.New("upstream feishu auth rejected app_secret=" + secretVal)
	hub.mu.Unlock()

	_, _, err = svc.DiscoverSchema(ctx, tk.Org.ID, src.ID, extsdk.Principal{UserID: tk.Owner.User.ID}, extsdk.DiscoverSchemaRequest{
		SpaceSlug: sp.Slug,
	})
	if err == nil {
		t.Fatal("expected error from failing sidecar")
	}
	if strings.Contains(err.Error(), secretVal) {
		t.Fatalf("secret value leaked in DiscoverSchema error: %s", err.Error())
	}

	// 3. Plaintext secret keys inside Config MUST be rejected fail-closed.
	hub.mu.Lock()
	hub.err = nil
	hub.mu.Unlock()
	if _, err := svc.DiscoverSchemaByPlugin(ctx, "ext-conn-feishu-bitable", extsdk.Principal{UserID: tk.Owner.User.ID}, extsdk.DiscoverSchemaRequest{
		SpaceSlug: sp.Slug,
		Config:    map[string]any{"client_secret": "raw-leaked"},
	}); !errors.Is(err, connectors.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for plaintext secret in config, got %v", err)
	}

	// 4. DiscoverSchemaByPlugin works cleanly without connector_instance_id (zero secrets injected).
	resp2, err := svc.DiscoverSchemaByPlugin(ctx, "ext-conn-feishu-bitable", extsdk.Principal{UserID: tk.Owner.User.ID}, extsdk.DiscoverSchemaRequest{
		SpaceSlug: sp.Slug,
		SourceURL: "https://demo.feishu.cn/base/bascnTakeover01?table=tblQuotes01",
	})
	if err != nil {
		t.Fatalf("DiscoverSchemaByPlugin: %v", err)
	}
	if resp2.SourceSystem != "feishu_bitable" {
		t.Fatalf("expected feishu_bitable, got %q", resp2.SourceSystem)
	}
	hub.mu.Lock()
	if len(hub.capturedSecrets) != 0 {
		t.Fatalf("expected zero secrets in URL/plugin mode, got %d", len(hub.capturedSecrets))
	}
	hub.mu.Unlock()

	// 5. WireSidecarDriver returns ErrSidecarUnavailable when wire hub is nil.
	nilDrv := connectors.NewWireSidecarDriver(func() connectors.WireDispatcher { return nil })
	if _, err := nilDrv.DiscoverSchema(ctx, src, nil, extsdk.Principal{}, extsdk.DiscoverSchemaRequest{}); !errors.Is(err, connectors.ErrSidecarUnavailable) {
		t.Fatalf("expected ErrSidecarUnavailable when hub is nil, got %v", err)
	}
}
