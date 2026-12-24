package devstudio

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/webhooks"
)

func TestWebhooks_UnitHelpersAndErrorMapping(t *testing.T) {
	sig1 := ComputeWebhookHMAC("whsec_test_secret", "1700000000", []byte(`{"event":"ping"}`))
	sig2 := ComputeWebhookHMAC("whsec_test_secret", "1700000000", []byte(`{"event":"ping"}`))
	sigDiff := ComputeWebhookHMAC("whsec_other", "1700000000", []byte(`{"event":"ping"}`))
	if !strings.HasPrefix(sig1, "v1=") || len(sig1) != 3+64 {
		t.Fatalf("unexpected HMAC format: %q", sig1)
	}
	if sig1 != sig2 {
		t.Fatalf("ComputeWebhookHMAC not deterministic: %q != %q", sig1, sig2)
	}
	if sig1 == sigDiff {
		t.Fatal("different secrets must produce different HMACs")
	}

	var nilSvc *Service
	if nilSvc.Webhooks() != nil {
		t.Fatal("nil Service.Webhooks() must return nil")
	}
	svc, err := NewService(ServiceConfig{})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if svc.Webhooks() == nil {
		t.Fatal("Service.Webhooks() must return underlying platform webhooks service")
	}

	if mapWebhookError(nil) != nil {
		t.Fatal("mapWebhookError(nil) must return nil")
	}
	customErr := errors.New("custom downstream error")
	cases := []struct {
		name string
		in   error
		want error
	}{
		{"not found", webhooks.ErrNotFound, ErrNotFound},
		{"conflict", webhooks.ErrConflict, ErrConflict},
		{"vault required", webhooks.ErrVaultRequired, ErrVaultRequired},
		{"db required", webhooks.ErrDatabaseRequired, ErrDatabaseRequired},
		{"ssrf blocked", webhooks.ErrSSRFBlocked, ErrInvalidInput},
		{"invalid input", webhooks.ErrInvalidInput, ErrInvalidInput},
		{"passthrough", customErr, customErr},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := mapWebhookError(tc.in)
			if !errors.Is(got, tc.want) {
				t.Fatalf("mapWebhookError(%v) = %v, want errors.Is(_, %v)", tc.in, got, tc.want)
			}
		})
	}
}

func TestWebhooks_FullLifecycleDeliveryAndReplay(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	svc, err := NewService(ServiceConfig{
		Pool:                 fx.pool,
		DirectPool:           fx.pool,
		Vault:                fx.vault,
		EventBus:             fx.bus,
		ArtifactsDir:         t.TempDir(),
		AllowPrivateWebhooks: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	type receivedReq struct {
		Event     string
		Timestamp string
		Signature string
		Body      []byte
	}
	var (
		mu       sync.Mutex
		received []receivedReq
	)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		received = append(received, receivedReq{
			Event:     r.Header.Get("X-FDBase-Event"),
			Timestamp: r.Header.Get("X-FDBase-Timestamp"),
			Signature: r.Header.Get("X-FDBase-Signature"),
			Body:      body,
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer receiver.Close()

	// 1. Create endpoint & verify secret returned once
	created, err := svc.CreateWebhookEndpoint(ctx, CreateWebhookEndpointInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Name:        "Order Sync",
		URL:         receiver.URL + "/hook",
		Events:      []string{"ext.dev-studio.app.published"},
		Description: "test webhook",
	})
	if err != nil {
		t.Fatalf("CreateWebhookEndpoint: %v", err)
	}
	if created.ID == "" || !strings.HasPrefix(created.SigningSecret, "whsec_") {
		t.Fatalf("unexpected created webhook: %+v", created)
	}

	// 2. List endpoints verifies DB persistence
	endpoints, err := svc.ListWebhookEndpoints(ctx, fx.orgID)
	if err != nil {
		t.Fatalf("ListWebhookEndpoints: %v", err)
	}
	if len(endpoints) != 1 || endpoints[0].ID != created.ID || endpoints[0].Name != "Order Sync" {
		t.Fatalf("unexpected ListWebhookEndpoints: %+v", endpoints)
	}

	// 3. Update endpoint
	newName := "Order Sync V2"
	updated, err := svc.UpdateWebhookEndpoint(ctx, fx.orgID, created.ID, UpdateWebhookEndpointInput{
		Name:   &newName,
		Events: &[]string{"ext.dev-studio.app.published", "fdbase.webhook.ping"},
	})
	if err != nil {
		t.Fatalf("UpdateWebhookEndpoint: %v", err)
	}
	if updated.Name != newName || len(updated.Events) != 2 {
		t.Fatalf("UpdateWebhookEndpoint did not persist: %+v", updated)
	}

	// 4. TestWebhookEndpoint sends signed ping & persists delivery
	testDel, err := svc.TestWebhookEndpoint(ctx, fx.orgID, created.ID, map[string]any{"probe": "alpha"})
	if err != nil {
		t.Fatalf("TestWebhookEndpoint: %v", err)
	}
	if testDel.Status != "succeeded" || testDel.ResponseStatus != http.StatusOK {
		t.Fatalf("unexpected test delivery: %+v", testDel)
	}

	mu.Lock()
	if len(received) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 webhook HTTP call, got %d", len(received))
	}
	r0 := received[0]
	mu.Unlock()
	expectedSig := ComputeWebhookHMAC(created.SigningSecret, r0.Timestamp, r0.Body)
	if r0.Signature != expectedSig {
		t.Fatalf("HMAC mismatch: got %q want %q", r0.Signature, expectedSig)
	}

	// 5. Rotate secret & verify subsequent DeliverToEndpoint signs with new secret
	rotated, err := svc.RotateWebhookEndpointSecret(ctx, fx.orgID, created.ID)
	if err != nil {
		t.Fatalf("RotateWebhookEndpointSecret: %v", err)
	}
	if rotated.SigningSecret == "" || rotated.SigningSecret == created.SigningSecret {
		t.Fatalf("expected rotated signing secret to differ from initial")
	}

	payload, _ := json.Marshal(map[string]any{"order_id": "ORD-99"})
	customDel, err := svc.DeliverToEndpoint(ctx, fx.orgID, created.ID, "order.created", "app", "app-1", payload, "")
	if err != nil {
		t.Fatalf("DeliverToEndpoint: %v", err)
	}
	if customDel.Status != "succeeded" || customDel.EventType != "order.created" {
		t.Fatalf("unexpected custom delivery: %+v", customDel)
	}

	mu.Lock()
	r1 := received[len(received)-1]
	mu.Unlock()
	if r1.Signature != ComputeWebhookHMAC(rotated.SigningSecret, r1.Timestamp, r1.Body) {
		t.Fatalf("delivery after rotation did not sign with rotated secret")
	}

	// 6. ReplayWebhookDelivery re-sends with ReplayedFromID linked
	replayed, err := svc.ReplayWebhookDelivery(ctx, fx.orgID, customDel.ID)
	if err != nil {
		t.Fatalf("ReplayWebhookDelivery: %v", err)
	}
	if replayed.ReplayedFromID != customDel.ID || replayed.Status != "succeeded" {
		t.Fatalf("unexpected replayed delivery: %+v", replayed)
	}

	// 7. RecordWebhookDelivery + ListWebhookDeliveries
	recorded, err := svc.RecordWebhookDelivery(ctx, RecordWebhookDeliveryInput{
		OrgID:          fx.orgID,
		EndpointID:     created.ID,
		Direction:      "inbound",
		EventType:      "inbound.erp.sync",
		TargetURL:      receiver.URL + "/inbound",
		RequestHeaders:     map[string]string{"X-Test": "1"},
		RequestBodyPreview: `{"ok":1}`,
		ResponseStatus:     202,
		Status:             "succeeded",
	})
	if err != nil {
		t.Fatalf("RecordWebhookDelivery: %v", err)
	}
	if recorded.ID == "" || recorded.Direction != "inbound" {
		t.Fatalf("unexpected recorded delivery: %+v", recorded)
	}

	deliveries, err := svc.ListWebhookDeliveries(ctx, ListWebhookDeliveriesFilter{
		OrgID:      fx.orgID,
		EndpointID: created.ID,
		Limit:      20,
	})
	if err != nil {
		t.Fatalf("ListWebhookDeliveries: %v", err)
	}
	if len(deliveries) < 4 {
		t.Fatalf("expected >= 4 recorded deliveries, got %d", len(deliveries))
	}

	// 8. Delete endpoint & verify ErrNotFound on subsequent delete/update
	if err := svc.DeleteWebhookEndpoint(ctx, fx.orgID, created.ID); err != nil {
		t.Fatalf("DeleteWebhookEndpoint: %v", err)
	}
	if err := svc.DeleteWebhookEndpoint(ctx, fx.orgID, created.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second DeleteWebhookEndpoint expected ErrNotFound, got %v", err)
	}

	// 9. SSRF check when AllowPrivateWebhooks=false maps to ErrInvalidInput
	strictSvc, err := NewService(ServiceConfig{
		Pool:                 fx.pool,
		DirectPool:           fx.pool,
		Vault:                fx.vault,
		AllowPrivateWebhooks: false,
	})
	if err != nil {
		t.Fatalf("strict NewService: %v", err)
	}
	if _, err := strictSvc.CreateWebhookEndpoint(ctx, CreateWebhookEndpointInput{
		OrgID: fx.orgID,
		Name:  "Blocked Loopback",
		URL:   "http://127.0.0.1:9999/internal",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for SSRF loopback webhook, got %v", err)
	}
}

func TestComputeNodesFabric_WrappersAndErrorMapping(t *testing.T) {
	if !IsValidNodeKind(NodeKindDesktopLocal) || IsValidNodeKind("invalid-kind") {
		t.Fatal("IsValidNodeKind mismatch")
	}
	if !IsValidRuntimeDriver(RuntimeDriverProcess) || IsValidRuntimeDriver("bogus-driver") {
		t.Fatal("IsValidRuntimeDriver mismatch")
	}
	if !IsValidNodeStatus(NodeStatusOnline) || IsValidNodeStatus("bogus-status") {
		t.Fatal("IsValidNodeStatus mismatch")
	}
	if !IsValidNodeTransport(NodeTransportReverseWS) || IsValidNodeTransport("bogus-transport") {
		t.Fatal("IsValidNodeTransport mismatch")
	}

	var nilSvc *Service
	if nilSvc.Compute() != nil || nilSvc.Fabric() != nil {
		t.Fatal("nil Service.Compute()/Fabric() must return nil")
	}

	if mapFabricError(nil) != nil {
		t.Fatal("mapFabricError(nil) must return nil")
	}
	otherErr := errors.New("other compute error")
	for _, tc := range []struct {
		in   error
		want error
	}{
		{compute.ErrNotFound, ErrNotFound},
		{compute.ErrInvalidInput, ErrInvalidInput},
		{compute.ErrConflict, ErrConflict},
		{compute.ErrPermissionDenied, ErrPermissionDenied},
		{compute.ErrInvalidNodeToken, ErrInvalidNodeToken},
		{compute.ErrDatabaseRequired, ErrDatabaseRequired},
		{otherErr, otherErr},
	} {
		if got := mapFabricError(tc.in); !errors.Is(got, tc.want) {
			t.Fatalf("mapFabricError(%v) = %v, want %v", tc.in, got, tc.want)
		}
	}

	fx := openTestPG(t)
	ctx := context.Background()

	if fx.svc.Compute() == nil || fx.svc.Fabric() != fx.svc.Compute() {
		t.Fatal("Service.Compute() and Service.Fabric() must return the same non-nil compute service")
	}

	slug := "node-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	enrolled, err := fx.svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:         fx.orgID,
		ActorUserID:   fx.ownerID,
		ActorRole:     "owner",
		Scope:         NodeScopePersonal,
		Slug:          slug,
		Name:          "Workstation",
		Kind:          NodeKindDesktopLocal,
		RuntimeDriver: RuntimeDriverProcess,
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode: %v", err)
	}

	// GetNodeBySlug
	fetched, err := fx.svc.GetNodeBySlug(ctx, fx.orgID, slug)
	if err != nil {
		t.Fatalf("GetNodeBySlug: %v", err)
	}
	if fetched.Slug != slug || fetched.OwnerUserID != fx.ownerID {
		t.Fatalf("unexpected GetNodeBySlug result: %+v", fetched)
	}

	// HeartbeatNodeByToken valid & invalid token
	hbNode, err := fx.svc.HeartbeatNodeByToken(ctx, enrolled.NodeToken, HeartbeatNodeInput{
		Slug:     slug,
		MaxSlots: 4,
		Status:   NodeStatusOnline,
		LeaseTTL: 60 * time.Second,
	})
	if err != nil {
		t.Fatalf("HeartbeatNodeByToken: %v", err)
	}
	if hbNode.MaxSlots != 4 || hbNode.Status != NodeStatusOnline {
		t.Fatalf("unexpected HeartbeatNodeByToken result: %+v", hbNode)
	}
	if _, err := fx.svc.HeartbeatNodeByToken(ctx, NodeTokenPrefix+"badtoken", HeartbeatNodeInput{Slug: slug}); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("expected ErrInvalidNodeToken for bad token, got %v", err)
	}

	// RevokeNodesByOwner wipes token & marks offline
	revoked, err := fx.svc.RevokeNodesByOwner(ctx, fx.orgID, fx.ownerID)
	if err != nil {
		t.Fatalf("RevokeNodesByOwner: %v", err)
	}
	if len(revoked) != 1 || revoked[0] != slug {
		t.Fatalf("expected [%s] revoked, got %v", slug, revoked)
	}
	if _, err := fx.svc.VerifyNodeToken(ctx, slug, enrolled.NodeToken); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("revoked node token should fail VerifyNodeToken, got %v", err)
	}

	// DeleteNode removes node & subsequent GetNodeBySlug returns ErrNotFound
	if err := fx.svc.DeleteNode(ctx, fx.orgID, fx.ownerID, "owner", slug); err != nil {
		t.Fatalf("DeleteNode: %v", err)
	}
	if _, err := fx.svc.GetNodeBySlug(ctx, fx.orgID, slug); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after DeleteNode, got %v", err)
	}
}
