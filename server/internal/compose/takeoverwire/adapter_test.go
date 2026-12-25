package takeoverwire_test

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose/takeoverwire"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type stubWireHub struct {
	mu              sync.Mutex
	lastSlug        string
	capturedSecrets map[string]string
	resp            *extsdk.DiscoverSchemaResponse
	err             error
}

func (s *stubWireHub) SyncConnectorBatch(context.Context, string, extsdk.Principal, extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	return &extsdk.SyncBatchResponse{}, nil
}

func (s *stubWireHub) ExecuteConnectorWriteback(context.Context, string, extsdk.Principal, extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return &extsdk.WritebackResponse{}, nil
}

func (s *stubWireHub) DiscoverConnectorSchema(
	_ context.Context,
	slug string,
	_ extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.lastSlug = slug
	s.capturedSecrets = make(map[string]string, len(req.Secrets))
	for k, v := range req.Secrets {
		s.capturedSecrets[k] = v
	}
	if s.err != nil {
		return nil, s.err
	}
	return s.resp, nil
}

func TestConnectorDiscoverer_InstanceAndPluginModesAndSpaceIsolation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := connectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	sp1 := tk.CreateSpace(t, "tk-wire-a", "Takeover Wire A")
	sp2 := tk.CreateSpace(t, "tk-wire-b", "Takeover Wire B")

	hub := &stubWireHub{
		resp: &extsdk.DiscoverSchemaResponse{
			SourceSystem: "feishu_bitable",
			SourceAppID:  "bascnWire01",
			DiscoveredAt: time.Now().UTC(),
			Tables: []extsdk.TableSchemaDescriptor{
				{
					SourceTable: "tblWire01",
					SourceAppID: "bascnWire01",
					Name:        "Deals",
					Fields: []extsdk.FieldSchemaDescriptor{
						{Key: "deal_name", Name: "Deal Name", Type: "text", Primary: true},
					},
				},
			},
		},
	}

	connSvc := connectors.NewService(connectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		Wire:         hub,
		NetsecPolicy: netsec.Policy{},
	})

	src, err := connSvc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp1.ID,
		Slug:        "feishu-deals",
		Name:        "Feishu Deals",
		Driver:      extsdk.ConnectorDriverWireSidecar,
		PluginSlug:  "ext-conn-feishu-bitable",
		SourceTable: "tblWire01",
		Config:      map[string]any{"app_token": "bascnWire01"},
		Secrets:     map[string]string{"app_secret": "vault-only-secret"},
		CreatedBy:   tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool)
	cleanup := takeoverwire.AttachDiscoverer(tblStore, connSvc)
	if tblStore.TakeoverSchemaDiscoverer() == nil {
		t.Fatal("expected TakeoverSchemaDiscoverer attached")
	}

	// 1. Mode 1 (connector_instance_id) decrypts Vault secrets and discovers schema.
	resp, err := tblStore.TakeoverSchemaDiscoverer().DiscoverSchema(ctx, tables.TakeoverDiscoveryRequest{
		OrgID:               tk.Org.ID,
		SpaceID:             sp1.ID,
		SpaceSlug:           sp1.Slug,
		ConnectorInstanceID: src.ID,
		Principal:           extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID},
	})
	if err != nil {
		t.Fatalf("DiscoverSchema instance mode: %v", err)
	}
	if resp.SourceSystem != "feishu_bitable" || len(resp.Tables) != 1 {
		t.Fatalf("unexpected resp: %+v", resp)
	}
	hub.mu.Lock()
	if hub.capturedSecrets["app_secret"] != "vault-only-secret" {
		t.Fatalf("expected Vault secret forwarded to sidecar, got %+v", hub.capturedSecrets)
	}
	hub.mu.Unlock()

	// 2. Cross-space IDOR attempt MUST fail closed before invoking sidecar.
	hub.mu.Lock()
	hub.capturedSecrets = nil
	hub.mu.Unlock()
	if _, err := tblStore.TakeoverSchemaDiscoverer().DiscoverSchema(ctx, tables.TakeoverDiscoveryRequest{
		OrgID:               tk.Org.ID,
		SpaceID:             sp2.ID,
		SpaceSlug:           sp2.Slug,
		ConnectorInstanceID: src.ID,
	}); !errors.Is(err, tables.ErrForbidden) {
		t.Fatalf("expected tables.ErrForbidden for cross-space instance access, got %v", err)
	}
	hub.mu.Lock()
	if len(hub.capturedSecrets) != 0 {
		t.Fatal("cross-space request must not invoke sidecar or decrypt secrets")
	}
	hub.mu.Unlock()

	// 3. Mode 2 (URL + plugin slug) works without connector_instance_id.
	resp2, err := tblStore.TakeoverSchemaDiscoverer().DiscoverSchema(ctx, tables.TakeoverDiscoveryRequest{
		SourceURL: "https://demo.feishu.cn/base/bascnWire01?table=tblWire01",
		Principal: extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID},
	})
	if err != nil {
		t.Fatalf("DiscoverSchema plugin mode: %v", err)
	}
	if resp2.SourceAppID != "bascnWire01" {
		t.Fatalf("unexpected plugin-mode resp: %+v", resp2)
	}

	// 4. Cleanup detaches discoverer cleanly.
	if err := cleanup(ctx); err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if tblStore.TakeoverSchemaDiscoverer() != nil {
		t.Fatal("expected TakeoverSchemaDiscoverer detached after cleanup")
	}
}
