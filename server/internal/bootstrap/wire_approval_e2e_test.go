package bootstrap

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestCordisWireApprovalLifecycle_EndToEnd_AsyncAndScopedPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Dedicated bus + approvals service + Cordis container so we exercise the production
	// NewCordisWireHub + BindCordisWireApprovals + providers.BindApprovalHooksBridge pipeline.
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	approvalSvc := approvals.NewService(tk.Pool, bus)
	container := extruntime.NewContainer(extruntime.WithDriverEventBus(bus))
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })
	reg := registry.New()

	hub := NewCordisWireHub(container, reg)
	t.Cleanup(func() { _ = hub.Close() })
	BindCordisWireApprovals(hub, approvalSvc, tk.Auth, tk.Store)

	coreScope := container.RootScope().Fork("test:core:approvals", extsdk.ScopeLevelHost)
	providers.BindApprovalHooksBridge(coreScope, bus, approvalSvc, container.ApprovalHooks())

	// Create a team space, an independent admin approver, and a read-only member for RBAC checks.
	teamSpace, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "wire-hitl-space",
		Name:    "Wire HITL Space",
		Kind:    "team",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}
	adminUser, err := tk.Auth.CreateUser(ctx, tk.Owner.User, auth.CreateUserInput{
		OrgID:       tk.Org.ID,
		Username:    "wire_approver",
		DisplayName: "Wire Approver",
		Password:    "StrongPass!234",
		Role:        auth.RoleAdmin,
	})
	if err != nil {
		t.Fatalf("CreateUser(admin): %v", err)
	}
	readOnlyUser, err := tk.Auth.CreateUser(ctx, tk.Owner.User, auth.CreateUserInput{
		OrgID:       tk.Org.ID,
		Username:    "wire_reader",
		DisplayName: "Wire Reader",
		Password:    "StrongPass!234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser(reader): %v", err)
	}
	if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, auth.UpsertSpaceGrantInput{
		SpaceID:     teamSpace.ID,
		SubjectType: auth.SubjectUser,
		SubjectID:   readOnlyUser.ID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant(read): %v", err)
	}

	sockDir, err := os.MkdirTemp("/tmp", "fdb-wh-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "w.sock")
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	var (
		mu              sync.Mutex
		alphaNotifs     []extsdk.ApprovalDecidedNotification
		betaNotifs      []extsdk.ApprovalDecidedNotification
		alphaNotifyCh   = make(chan extsdk.ApprovalDecidedNotification, 8)
		slowBlockCh     = make(chan struct{})
		slowStartedCh   = make(chan struct{}, 1)
		slowTargetApvID string
	)

	connectPlugin := func(slug string, onDecided func(context.Context, extsdk.ApprovalDecidedNotification) error) *extwire.Peer {
		t.Helper()
		cli := wireclient.New(wireclient.Config{Slug: slug, Version: "1.0.0"})
		cli.HandleApprovalDecided(onDecided)
		peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
			PluginSlug: slug,
			Handler: func(hCtx context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
				res, rpcErr := cli.Dispatch(hCtx, method, params)
				if rpcErr != nil {
					return nil, nil, &extwire.RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
				}
				return res, nil, nil
			},
		})
		if err != nil {
			t.Fatalf("DialUDS(%s): %v", slug, err)
		}
		t.Cleanup(func() { _ = peer.Close() })
		regPayload, _ := json.Marshal(extwire.RegisterParams{
			PluginSlug:   slug,
			Version:      "1.0.0",
			Transport:    string(extsdk.TransportUnixSocket),
			Capabilities: []string{extwire.MethodApprovalDecided},
			Manifest: &extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "test." + slug,
				Slug:          slug,
				Version:       "1.0.0",
				Name:          map[string]string{"en": slug},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			},
		})
		if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
			t.Fatalf("register %s: %v", slug, err)
		}
		return peer
	}

	peerAlpha := connectPlugin("ext-alpha", func(hCtx context.Context, note extsdk.ApprovalDecidedNotification) error {
		mu.Lock()
		blockID := slowTargetApvID
		mu.Unlock()
		if blockID != "" && note.ApprovalID == blockID {
			select {
			case slowStartedCh <- struct{}{}:
			default:
			}
			select {
			case <-slowBlockCh:
			case <-hCtx.Done():
				return hCtx.Err()
			}
		}
		mu.Lock()
		alphaNotifs = append(alphaNotifs, note)
		mu.Unlock()
		alphaNotifyCh <- note
		return nil
	})
	_ = connectPlugin("ext-beta", func(_ context.Context, note extsdk.ApprovalDecidedNotification) error {
		mu.Lock()
		betaNotifs = append(betaNotifs, note)
		mu.Unlock()
		return nil
	})

	callApprovalCreate := func(peer *extwire.Peer, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
		rawParams, _ := json.Marshal(extwire.ApprovalCreateParams{Request: req})
		rawResp, _, err := peer.Call(ctx, extwire.MethodApprovalCreate, rawParams)
		if err != nil {
			return nil, err
		}
		var out extsdk.ApprovalCreateResponse
		if uErr := json.Unmarshal(rawResp, &out); uErr != nil {
			return nil, uErr
		}
		return &out, nil
	}

	ownerPrincipal := extsdk.Principal{
		UserID: tk.Owner.User.ID,
		OrgID:  tk.Org.ID,
		Role:   tk.Owner.User.Role,
	}

	// 1. Negative security checks: cross-org mismatch, read-only viewer, public channel principal.
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     "00000000-0000-0000-0000-000000000099",
		SpaceID:   teamSpace.ID,
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	}); err == nil {
		t.Fatal("expected cross-org org_id mismatch to be rejected")
	}
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.ID,
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: extsdk.Principal{UserID: readOnlyUser.ID, OrgID: tk.Org.ID, Role: readOnlyUser.Role},
	}); err == nil {
		t.Fatal("expected read-only space viewer approval.create to be rejected")
	}
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.ID,
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: extsdk.Principal{UserID: "channel_public:ch1", OrgID: tk.Org.ID, Role: extsdk.RoleChannelPublic},
	}); err == nil {
		t.Fatal("expected public channel principal approval.create to be rejected")
	}
	// Mismatched space_id and space_slug MUST still be rejected (both UUID and slug forms).
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.ID,
		SpaceSlug: "other-space",
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	}); err == nil {
		t.Fatal("expected mismatched space_id + space_slug to be rejected")
	}
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.Slug,
		SpaceSlug: "other-space",
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	}); err == nil {
		t.Fatal("expected mismatched non-UUID space_id + space_slug to be rejected")
	}
	// Non-existent / cross-org space slug passed in space_id MUST be rejected.
	if _, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   "nonexistent-foreign-space",
		SpaceSlug: "nonexistent-foreign-space",
		Kind:      "ext.alpha:reschedule",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	}); err == nil {
		t.Fatal("expected non-existent space slug in space_id to be rejected")
	}

	// 1b. Opaque space identifier passed in BOTH SpaceID and SpaceSlug (Tier-2 sidecar pattern):
	//     both slug-in-both and UUID-in-both MUST resolve canonically to real (SpaceID, SpaceSlug).
	respOpaqueSlug, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.Slug,
		SpaceSlug: teamSpace.Slug,
		Kind:      "ext.alpha:opaque_slug",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	})
	if err != nil {
		t.Fatalf("approval.create with SpaceID==SpaceSlug==slug failed: %v", err)
	}
	storedOpaqueSlug, err := approvalSvc.Get(ctx, respOpaqueSlug.ApprovalID)
	if err != nil {
		t.Fatalf("approvalSvc.Get(opaque_slug): %v", err)
	}
	if storedOpaqueSlug.SpaceID != teamSpace.ID || storedOpaqueSlug.SpaceSlug != teamSpace.Slug {
		t.Fatalf("opaque slug not normalized: got (%s, %s), want (%s, %s)", storedOpaqueSlug.SpaceID, storedOpaqueSlug.SpaceSlug, teamSpace.ID, teamSpace.Slug)
	}

	respOpaqueUUID, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.ID,
		SpaceSlug: teamSpace.ID,
		Kind:      "ext.alpha:opaque_uuid",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	})
	if err != nil {
		t.Fatalf("approval.create with SpaceID==SpaceSlug==UUID failed: %v", err)
	}
	storedOpaqueUUID, err := approvalSvc.Get(ctx, respOpaqueUUID.ApprovalID)
	if err != nil {
		t.Fatalf("approvalSvc.Get(opaque_uuid): %v", err)
	}
	if storedOpaqueUUID.SpaceID != teamSpace.ID || storedOpaqueUUID.SpaceSlug != teamSpace.Slug {
		t.Fatalf("opaque UUID not normalized: got (%s, %s), want (%s, %s)", storedOpaqueUUID.SpaceID, storedOpaqueUUID.SpaceSlug, teamSpace.ID, teamSpace.Slug)
	}

	// 2. Valid L2 approval.create persists a real L1 approval_requests row and delivers approval.decided on approve.
	subjectURI := "fdb://wire-hitl-space/ext.alpha/item/itm_01"
	resp1, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:          tk.Org.ID,
		SpaceSlug:      teamSpace.Slug,
		Kind:           "ext.alpha:reschedule",
		RiskLevel:      extsdk.RiskL2,
		Principal:      ownerPrincipal,
		SubjectURI:     subjectURI,
		ContextSummary: json.RawMessage(`{"title":"Reschedule item"}`),
		Payload:        json.RawMessage(`{"item_id":"itm_01","days":3}`),
	})
	if err != nil {
		t.Fatalf("valid L2 approval.create failed: %v", err)
	}
	if resp1.ApprovalID == "" || resp1.Status != approvals.StatusPending {
		t.Fatalf("unexpected approval.create response: %+v", resp1)
	}

	stored1, err := approvalSvc.Get(ctx, resp1.ApprovalID)
	if err != nil {
		t.Fatalf("approvalSvc.Get(%s): %v", resp1.ApprovalID, err)
	}
	if stored1.OrgID != tk.Org.ID || stored1.SpaceID != teamSpace.ID || stored1.Kind != "ext.alpha:reschedule" || stored1.RequestedBy != tk.Owner.User.ID {
		t.Fatalf("persisted approval metadata mismatch: %+v", stored1)
	}
	var storedSummary map[string]any
	if err := json.Unmarshal(stored1.ContextSummary, &storedSummary); err != nil {
		t.Fatalf("unmarshal stored context_summary: %v (%s)", err, string(stored1.ContextSummary))
	}
	if storedSummary["plugin_slug"] != "ext-alpha" || storedSummary["subject_uri"] != subjectURI || storedSummary["risk_level"] != approvals.RiskMedium {
		t.Fatalf("unexpected context_summary fields: %+v", storedSummary)
	}

	if _, err := approvalSvc.Decide(ctx, resp1.ApprovalID, adminUser.ID, approvals.DecisionApproved, "approved by admin"); err != nil {
		t.Fatalf("Decide(approve): %v", err)
	}
	select {
	case note := <-alphaNotifyCh:
		if note.ApprovalID != resp1.ApprovalID || note.Status != approvals.StatusApproved || note.DecidedBy != adminUser.ID || note.SubjectURI != subjectURI || note.OrgID != tk.Org.ID || note.SpaceID != teamSpace.ID {
			t.Fatalf("unexpected approval.decided notification: %+v", note)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for approval.decided callback after approve")
	}

	// 3. L3 risk downgrade attempt is blocked (remains high risk -> anti-self-approval enforced),
	//    and host rejection delivers `rejected` callback.
	resp2, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:          tk.Org.ID,
		SpaceID:        teamSpace.ID,
		Kind:           "ext.alpha:delete_item",
		RiskLevel:      extsdk.RiskL3,
		Principal:      ownerPrincipal,
		ContextSummary: json.RawMessage(`{"title":"Delete item","risk_level":"low"}`),
		Payload:        json.RawMessage(`{"item_id":"itm_02"}`),
	})
	if err != nil {
		t.Fatalf("valid L3 approval.create failed: %v", err)
	}
	if _, err := approvalSvc.Decide(ctx, resp2.ApprovalID, tk.Owner.User.ID, approvals.DecisionApproved, "self-approve"); !errors.Is(err, approvals.ErrSelfApprovalForbidden) {
		t.Fatalf("expected ErrSelfApprovalForbidden for L3 plugin approval, got %v", err)
	}
	if _, err := approvalSvc.Decide(ctx, resp2.ApprovalID, adminUser.ID, approvals.DecisionRejected, "nope"); err != nil {
		t.Fatalf("Decide(reject): %v", err)
	}
	select {
	case note := <-alphaNotifyCh:
		if note.ApprovalID != resp2.ApprovalID || note.Status != approvals.StatusRejected || note.DecidedBy != adminUser.ID {
			t.Fatalf("unexpected rejected approval.decided notification: %+v", note)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for approval.decided callback after reject")
	}

	// 4. Slow plugin handler MUST NOT block host approvalSvc.Decide commit or return!
	resp3, err := callApprovalCreate(peerAlpha, extsdk.ApprovalCreateRequest{
		OrgID:     tk.Org.ID,
		SpaceID:   teamSpace.ID,
		Kind:      "ext.alpha:slow_op",
		RiskLevel: extsdk.RiskL2,
		Principal: ownerPrincipal,
	})
	if err != nil {
		t.Fatalf("approval.create(slow_op): %v", err)
	}
	mu.Lock()
	slowTargetApvID = resp3.ApprovalID
	mu.Unlock()

	start := time.Now()
	decided3, err := approvalSvc.Decide(ctx, resp3.ApprovalID, adminUser.ID, approvals.DecisionApproved, "async check")
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Decide(slow_op): %v", err)
	}
	if decided3.Status != approvals.StatusApproved {
		t.Fatalf("expected committed approved status, got %s", decided3.Status)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("approvalSvc.Decide blocked on slow plugin callback (%v)", elapsed)
	}
	// Confirm the plugin handler actually started while still blocked, then unblock and verify completion.
	select {
	case <-slowStartedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for async slow plugin callback to start")
	}
	close(slowBlockCh)
	select {
	case note := <-alphaNotifyCh:
		if note.ApprovalID != resp3.ApprovalID || note.Status != approvals.StatusApproved {
			t.Fatalf("unexpected slow_op notification: %+v", note)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for slow_op callback completion")
	}

	// 5. Unrelated plugin ext-beta MUST receive ZERO approval.decided callbacks!
	mu.Lock()
	defer mu.Unlock()
	if len(betaNotifs) != 0 {
		t.Fatalf("expected ext-beta to receive 0 callbacks, got %+v", betaNotifs)
	}
	if len(alphaNotifs) != 3 {
		t.Fatalf("expected ext-alpha to receive 3 callbacks, got %d", len(alphaNotifs))
	}
}
