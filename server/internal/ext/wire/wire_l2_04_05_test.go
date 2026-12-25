package wire

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestL204OntologyProviderRPCRoundTrip(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbwo4-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "tracker.sock")

	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	cli := wireclient.New(wireclient.Config{Slug: "ext-tracker", Version: "1.0.0"})
	cli.HandleOntologyQuery(func(_ context.Context, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
		if req.ResourceType != "ticket" || req.Principal.UserID != "u-1" {
			return nil, errors.New("unexpected query params")
		}
		return &extsdk.OntologyQueryResponse{
			Records: []extsdk.WireOntologyRecord{
				{
					ID:         "t-1",
					BackingURI: "fdb://ops/ext:ext-tracker/ticket/t-1",
					Properties: map[string]any{"id": "t-1", "title": "Fix latency", "priority": "P1"},
				},
			},
			Total: 1,
		}, nil
	})
	cli.HandleOntologyGet(func(_ context.Context, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
		if req.ObjectID == "missing" {
			return &extsdk.OntologyGetResponse{Found: false}, nil
		}
		return &extsdk.OntologyGetResponse{
			Found: true,
			Record: &extsdk.WireOntologyRecord{
				ID:         req.ObjectID,
				Properties: map[string]any{"id": req.ObjectID, "title": "Single ticket"},
			},
		}, nil
	})
	cli.HandleOntologyMutate(func(_ context.Context, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
		if req.Operation == extsdk.OntologyMutateUpdate && req.ApprovalID != "apr-42" {
			return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "missing approval"}
		}
		return &extsdk.OntologyMutateResponse{
			ObjectID: req.ObjectID,
			Record: &extsdk.WireOntologyRecord{
				ID:         req.ObjectID,
				Properties: req.Patch,
			},
			Output: map[string]any{"idempotency_key": req.IdempotencyKey},
		}, nil
	})

	clientPeer, err := DialUDS(ctx, sock, PeerOptions{
		PluginSlug: "ext-tracker",
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			res, rpcErr := cli.Dispatch(ctx, method, params)
			if rpcErr != nil {
				return nil, nil, &RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = clientPeer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug: "ext-tracker",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := clientPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	principal := extsdk.Principal{UserID: "u-1", OrgID: "org-1", Role: extsdk.RoleMember}
	qResp, err := hub.QueryOntology(ctx, "ext-tracker", extsdk.OntologyQueryRequest{
		SpaceSlug:    "ops",
		Namespace:    "service_desk",
		ObjectType:   "desk_ticket",
		ResourceType: "ticket",
		Principal:    principal,
		Filters:      []extsdk.WireOntologyFilter{{Property: "priority", Op: "eq", Value: "P1"}},
	})
	if err != nil {
		t.Fatalf("QueryOntology failed: %v", err)
	}
	if len(qResp.Records) != 1 || qResp.Records[0].ID != "t-1" {
		t.Fatalf("unexpected QueryOntology response: %+v", qResp)
	}

	gResp, err := hub.GetOntologyObject(ctx, "ext-tracker", extsdk.OntologyGetRequest{
		SpaceSlug:    "ops",
		Namespace:    "service_desk",
		ObjectType:   "desk_ticket",
		ResourceType: "ticket",
		ObjectID:     "t-1",
		Principal:    principal,
	})
	if err != nil || !gResp.Found || gResp.Record == nil || gResp.Record.ID != "t-1" {
		t.Fatalf("GetOntologyObject failed: resp=%+v err=%v", gResp, err)
	}

	mResp, err := hub.MutateOntologyObject(ctx, "ext-tracker", extsdk.OntologyMutateRequest{
		SpaceSlug:      "ops",
		Namespace:      "service_desk",
		ObjectType:     "desk_ticket",
		ResourceType:   "ticket",
		Operation:      extsdk.OntologyMutateUpdate,
		ObjectID:       "t-1",
		Patch:          map[string]any{"priority": "P0"},
		IdempotencyKey: "idem-1",
		ApprovalID:     "apr-42",
		Principal:      principal,
	})
	if err != nil || mResp.ObjectID != "t-1" || mResp.Output["idempotency_key"] != "idem-1" {
		t.Fatalf("MutateOntologyObject failed: resp=%+v err=%v", mResp, err)
	}

	// Offline plugin returns ErrPluginOffline.
	if _, err := hub.QueryOntology(ctx, "ext-offline", extsdk.OntologyQueryRequest{
		SpaceSlug: "ops", Namespace: "service_desk", ObjectType: "desk_ticket", ResourceType: "ticket",
	}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline, got %v", err)
	}
}

func TestL205CallbacksEventPublishApprovalAndSpaceLifecycle(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbcb5-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "cb.sock")

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	var (
		mu             sync.Mutex
		publishedEvts  []*extsdk.DomainEvent
		createdApprovs []extsdk.ApprovalCreateRequest
	)
	_, err = container.Events().SubscribeE("", "ext.tracker.*", func(_ context.Context, evt *extsdk.DomainEvent) error {
		mu.Lock()
		publishedEvts = append(publishedEvts, evt)
		mu.Unlock()
		return nil
	})
	if err != nil {
		t.Fatalf("subscribe host event: %v", err)
	}

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{
		Container: container,
		ApprovalCreator: func(_ context.Context, slug string, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
			mu.Lock()
			createdApprovs = append(createdApprovs, req)
			mu.Unlock()
			return &extsdk.ApprovalCreateResponse{
				ApprovalID: "apr-" + slug + "-101",
				Status:     "pending",
			}, nil
		},
	})
	defer func() { _ = hub.Close() }()

	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	// Connect Plugin A (`ext-tracker`) with `events.emits`, `approval.decided`, and `space.lifecycle`.
	var (
		aApprovals []extsdk.ApprovalDecidedNotification
		aSpaces    []extsdk.SpaceLifecycleEvent
		bApprovals []extsdk.ApprovalDecidedNotification
		bSpaces    []extsdk.SpaceLifecycleEvent
	)
	cliA := wireclient.New(wireclient.Config{Slug: "ext-tracker", Version: "1.0.0"})
	cliA.HandleApprovalDecided(func(_ context.Context, note extsdk.ApprovalDecidedNotification) error {
		mu.Lock()
		aApprovals = append(aApprovals, note)
		mu.Unlock()
		return nil
	})
	cliA.HandleSpaceLifecycle(func(_ context.Context, evt extsdk.SpaceLifecycleEvent) error {
		mu.Lock()
		aSpaces = append(aSpaces, evt)
		mu.Unlock()
		return nil
	})
	peerA, err := DialUDS(ctx, sock, PeerOptions{
		PluginSlug: "ext-tracker",
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			res, rpcErr := cliA.Dispatch(ctx, method, params)
			if rpcErr != nil {
				return nil, nil, &RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS A: %v", err)
	}
	defer func() { _ = peerA.Close() }()

	manifestA := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.ext.tracker",
		Slug:          "ext-tracker",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Tracker", "zh-CN": "追踪器"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
		Events: &extsdk.EventHooks{
			Emits:      []string{"ext.tracker.item.created"},
			Subscribes: []string{"ext.meetings.enhanced"},
		},
	}
	regA, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-tracker",
		Version:      "1.0.0",
		Transport:    string(extsdk.TransportUnixSocket),
		Capabilities: []string{MethodApprovalDecided, MethodSpaceLifecycle},
		Manifest:     manifestA,
	})
	if _, _, err := peerA.Call(ctx, MethodPluginRegister, regA); err != nil {
		t.Fatalf("register A failed: %v", err)
	}

	// Connect Plugin B (`ext-other`) WITHOUT space.lifecycle capability, WITH HandleApprovalDecided.
	cliB := wireclient.New(wireclient.Config{Slug: "ext-other", Version: "1.0.0"})
	cliB.HandleApprovalDecided(func(_ context.Context, note extsdk.ApprovalDecidedNotification) error {
		mu.Lock()
		bApprovals = append(bApprovals, note)
		mu.Unlock()
		return nil
	})
	cliB.HandleSpaceLifecycle(func(_ context.Context, evt extsdk.SpaceLifecycleEvent) error {
		mu.Lock()
		bSpaces = append(bSpaces, evt)
		mu.Unlock()
		return nil
	})
	peerB, err := DialUDS(ctx, sock, PeerOptions{
		PluginSlug: "ext-other",
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			res, rpcErr := cliB.Dispatch(ctx, method, params)
			if rpcErr != nil {
				return nil, nil, &RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS B: %v", err)
	}
	defer func() { _ = peerB.Close() }()

	manifestB := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.ext.other",
		Slug:          "ext-other",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Other", "zh-CN": "其他"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
	}
	regB, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-other",
		Version:      "1.0.0",
		Transport:    string(extsdk.TransportUnixSocket),
		Capabilities: []string{MethodApprovalDecided},
		Manifest:     manifestB,
	})
	if _, _, err := peerB.Call(ctx, MethodPluginRegister, regB); err != nil {
		t.Fatalf("register B failed: %v", err)
	}

	// Negative test: registering wildcard `approval.*` subscription MUST still be rejected!
	badManifest := *manifestB
	badManifest.Slug = "ext-bad-sub"
	badManifest.ID = "fdbase.ext.badsub"
	badManifest.Events = &extsdk.EventHooks{Subscribes: []string{"approval.*"}}
	peerBad, err := DialUDS(ctx, sock, PeerOptions{PluginSlug: "ext-bad-sub"})
	if err != nil {
		t.Fatalf("DialUDS bad: %v", err)
	}
	defer func() { _ = peerBad.Close() }()
	regBad, _ := json.Marshal(RegisterParams{
		PluginSlug: "ext-bad-sub",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
		Manifest:   &badManifest,
	})
	if _, _, err := peerBad.Call(ctx, MethodPluginRegister, regBad); err == nil {
		t.Fatal("expected wildcard approval.* subscription to be rejected during registration")
	}

	// --- 1. Test `event.publish` ---
	pubOK, _ := json.Marshal(EventPublishParams{
		Request: extsdk.EventPublishRequest{
			Type:    "ext.tracker.item.created",
			OrgID:   "org-1",
			SpaceID: "sp-1",
			Data:    json.RawMessage(`{"item_id":"rec-9"}`),
		},
	})
	rawPubResp, _, err := peerA.Call(ctx, MethodEventPublish, pubOK)
	if err != nil {
		t.Fatalf("allowed event.publish failed: %v", err)
	}
	var pubResp extsdk.EventPublishResponse
	if err := json.Unmarshal(rawPubResp, &pubResp); err != nil || !pubResp.Accepted || pubResp.EventID == "" {
		t.Fatalf("unexpected event.publish response: %s (%v)", string(rawPubResp), err)
	}
	mu.Lock()
	if len(publishedEvts) != 1 || publishedEvts[0].Source != "ext:ext-tracker" || publishedEvts[0].Type != "ext.tracker.item.created" {
		t.Fatalf("unexpected published event on EventBus: %+v", publishedEvts)
	}
	mu.Unlock()

	// Undeclared event must be rejected.
	pubUndeclared, _ := json.Marshal(EventPublishParams{
		Request: extsdk.EventPublishRequest{Type: "ext.tracker.item.deleted", Data: json.RawMessage(`{}`)},
	})
	if _, _, err := peerA.Call(ctx, MethodEventPublish, pubUndeclared); err == nil {
		t.Fatal("expected undeclared event type to be rejected")
	}

	// Reserved prefixes must be rejected.
	for _, reserved := range []string{"core.auth.login", "approval.decided", "space.deleted", "ontology.action.executed"} {
		pRes, _ := json.Marshal(EventPublishParams{
			Request: extsdk.EventPublishRequest{Type: reserved, Data: json.RawMessage(`{}`)},
		})
		if _, _, err := peerA.Call(ctx, MethodEventPublish, pRes); err == nil {
			t.Fatalf("expected reserved event type %q to be rejected", reserved)
		}
	}

	// Oversized payload (> 7,500 B) must be rejected.
	huge := `{"blob":"` + strings.Repeat("x", extsdk.MaxWireEventPayloadBytes+50) + `"}`
	pubHuge, _ := json.Marshal(EventPublishParams{
		Request: extsdk.EventPublishRequest{Type: "ext.tracker.item.created", Data: json.RawMessage(huge)},
	})
	if _, _, err := peerA.Call(ctx, MethodEventPublish, pubHuge); err == nil {
		t.Fatal("expected >7500B event.publish payload to be rejected")
	}

	// --- 2. Test `approval.create` + targeted `approval.decided` ---
	aprReq, _ := json.Marshal(ApprovalCreateParams{
		Request: extsdk.ApprovalCreateRequest{
			OrgID:     "org-1",
			SpaceID:   "sp-1",
			SpaceSlug: "ops",
			Kind:      "ext.tracker:delete_item",
			RiskLevel: extsdk.RiskL2,
			Principal: extsdk.Principal{UserID: "u-req", OrgID: "org-1", Role: extsdk.RoleMember},
			Payload:   json.RawMessage(`{"id":"rec-9"}`),
		},
	})
	rawAprResp, _, err := peerA.Call(ctx, MethodApprovalCreate, aprReq)
	if err != nil {
		t.Fatalf("valid approval.create failed: %v", err)
	}
	var aprResp extsdk.ApprovalCreateResponse
	if err := json.Unmarshal(rawAprResp, &aprResp); err != nil || aprResp.ApprovalID != "apr-ext-tracker-101" {
		t.Fatalf("unexpected approval.create response: %s (%v)", string(rawAprResp), err)
	}
	if owner, ok := hub.ApprovalOwner(aprResp.ApprovalID); !ok || owner != "ext-tracker" {
		t.Fatalf("expected ApprovalOwner=ext-tracker, got %q (%v)", owner, ok)
	}

	// Forging another plugin's or core approval kind MUST be rejected.
	for _, badKind := range []string{"ontology.action", "core.user_delete", "ext.other:delete_item", "approval.override"} {
		badApr, _ := json.Marshal(ApprovalCreateParams{
			Request: extsdk.ApprovalCreateRequest{
				SpaceSlug: "ops",
				Kind:      badKind,
				RiskLevel: extsdk.RiskL2,
				Principal: extsdk.Principal{UserID: "u-req"},
			},
		})
		if _, _, err := peerA.Call(ctx, MethodApprovalCreate, badApr); err == nil {
			t.Fatalf("expected forged approval kind %q to be rejected", badKind)
		}
	}

	// Dispatch terminal decision via Cordis ApprovalHookRegistry -> ONLY Plugin A receives it, NEVER Plugin B!
	if err := container.ApprovalHooks().Dispatch(ctx, extsdk.ApprovalEvent{
		ApprovalID: aprResp.ApprovalID,
		Kind:       "ext.tracker:delete_item",
		SpaceID:    "sp-1",
		Status:     "approved",
		ActorID:    "u-approver",
	}); err != nil {
		t.Fatalf("ApprovalHooks.Dispatch failed: %v", err)
	}
	// Also dispatch an unrelated approval ID -> neither plugin receives it.
	if err := container.ApprovalHooks().Dispatch(ctx, extsdk.ApprovalEvent{
		ApprovalID: "apr-unrelated-999",
		Kind:       "ext.tracker:delete_item",
		SpaceID:    "sp-1",
		Status:     "approved",
		ActorID:    "u-approver",
	}); err != nil {
		t.Fatalf("unrelated ApprovalHooks.Dispatch failed: %v", err)
	}

	mu.Lock()
	if len(aApprovals) != 1 || aApprovals[0].ApprovalID != aprResp.ApprovalID || aApprovals[0].Status != "approved" {
		t.Fatalf("expected Plugin A to receive exact targeted approval.decided, got %+v", aApprovals)
	}
	if len(bApprovals) != 0 {
		t.Fatalf("expected Plugin B to receive ZERO approval.decided callbacks, got %+v", bApprovals)
	}
	mu.Unlock()

	// --- 3. Test `space.lifecycle` ---
	if err := hub.DispatchSpaceLifecycle(ctx, extsdk.SpaceLifecycleEvent{
		Action:    extsdk.SpaceLifecycleArchived,
		OrgID:     "org-1",
		SpaceID:   "sp-1",
		SpaceSlug: "ops",
	}); err != nil {
		t.Fatalf("DispatchSpaceLifecycle archived failed: %v", err)
	}
	// Space deletion via Cordis SpaceDeleteHookRegistry automatically triggers `space.deleted`!
	if err := container.SpaceDeleteHooks().Run(ctx, "sp-1", "org-1"); err != nil {
		t.Fatalf("SpaceDeleteHooks.Run failed: %v", err)
	}

	mu.Lock()
	if len(aSpaces) != 2 || aSpaces[0].Action != extsdk.SpaceLifecycleArchived || aSpaces[1].Action != extsdk.SpaceLifecycleDeleted {
		t.Fatalf("expected Plugin A to receive archived + deleted space.lifecycle events, got %+v", aSpaces)
	}
	if len(bSpaces) != 0 {
		t.Fatalf("expected Plugin B (not opted into space.lifecycle) to receive 0 events, got %+v", bSpaces)
	}
	mu.Unlock()
}
