package synergy

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubThreadReader struct {
	audiences map[string]*contracts.ChannelAudience
}

func (s *stubThreadReader) ReadAuthorizedThread(context.Context, string, string, string, string, int64, int) (*contracts.ThreadTranscript, error) {
	return nil, contracts.ErrSynergyNotFound
}

func (s *stubThreadReader) GetChannelAudience(_ context.Context, orgID, spaceID, convIDOrSlug string) (*contracts.ChannelAudience, error) {
	aud, ok := s.audiences[convIDOrSlug]
	if !ok {
		return nil, contracts.ErrSynergyNotFound
	}
	if aud.OrgID != orgID || aud.SpaceID != spaceID {
		return nil, contracts.ErrSynergyForbidden
	}
	return aud, nil
}

func TestRouter_StormBreakerEventDepthAndPayloadLimit(t *testing.T) {
	r := NewRouter(RouterConfig{})
	if r.MaxDepth() != extsdk.MaxEventDepth || r.MaxDepth() != 3 {
		t.Fatalf("MaxDepth = %d, want 3", r.MaxDepth())
	}
	if r.MaxPayloadBytes() != extsdk.MaxEventDataBytes || r.MaxPayloadBytes() != 7500 {
		t.Fatalf("MaxPayloadBytes = %d, want 7500", r.MaxPayloadBytes())
	}

	var calls atomic.Int32
	disp, err := r.RegisterRoute("kb-listener", "kb.doc.*", func(_ context.Context, _ *extsdk.DomainEvent) error {
		calls.Add(1)
		return nil
	})
	if err != nil {
		t.Fatalf("RegisterRoute: %v", err)
	}
	defer disp()

	// Depths 0, 1, 2 must succeed.
	for depth := 0; depth < 3; depth++ {
		evt, err := extsdk.NewDomainEventWithDepth(
			"evt-d-"+string(rune('0'+depth)),
			extsdk.EventKBDocPublished,
			"fdbase/ext-vfs",
			"org-1", "sp-1", "fdb://trade/kb/doc/f1",
			depth,
			extsdk.KBDocPublishedPayload{FileID: "f1", EventDepth: depth},
		)
		if err != nil {
			t.Fatalf("NewDomainEventWithDepth(%d): %v", depth, err)
		}
		if err := r.HandleEvent(context.Background(), evt); err != nil {
			t.Fatalf("HandleEvent(depth=%d) unexpected error: %v", depth, err)
		}
	}
	if got := calls.Load(); got != 3 {
		t.Fatalf("expected 3 routed calls for depths 0..2, got %d", got)
	}

	// Depth 3 (and 5) MUST trip the storm breaker and invoke ZERO handlers.
	for _, depth := range []int{3, 5} {
		evt, err := extsdk.NewDomainEventWithDepth(
			"evt-storm",
			extsdk.EventKBDocPublished,
			"fdbase/ext-vfs",
			"org-1", "sp-1", "fdb://trade/kb/doc/f1",
			depth,
			extsdk.KBDocPublishedPayload{FileID: "f1", EventDepth: depth},
		)
		if err != nil {
			t.Fatalf("NewDomainEventWithDepth(%d): %v", depth, err)
		}
		err = r.HandleEvent(context.Background(), evt)
		if !errors.Is(err, extsdk.ErrEventDepthExceeded) {
			t.Fatalf("expected ErrEventDepthExceeded at depth=%d, got %v", depth, err)
		}
	}

	// Depth 3 embedded ONLY inside JSON Data (e.g. bridged via drivers.EventBus) MUST ALSO trip!
	embeddedDepthEvt := &extsdk.DomainEvent{
		SpecVersion: extsdk.CloudEventsSpecVersion,
		ID:          "evt-storm-embedded",
		Type:        extsdk.EventKBDocPublished,
		Source:      "fdbase/ext-vfs",
		DataSchema:  extsdk.EventDataSchemaV1,
		OrgID:       "org-1",
		SpaceID:     "sp-1",
		EventDepth:  0,
		OccurredAt:  time.Now().UTC(),
		Data:        json.RawMessage(`{"file_id":"f1","event_depth":3}`),
	}
	if err := r.HandleEvent(context.Background(), embeddedDepthEvt); !errors.Is(err, extsdk.ErrEventDepthExceeded) {
		t.Fatalf("expected ErrEventDepthExceeded for embedded event_depth=3, got %v", err)
	}
	if got := calls.Load(); got != 3 {
		t.Fatalf("storm-breaker failed: handler was invoked after depth>=3 (calls=%d)", got)
	}

	// NextEventDepth helper must fail fast before publishing depth=3.
	if next, err := r.NextEventDepth(&extsdk.DomainEvent{EventDepth: 1}); err != nil || next != 2 {
		t.Fatalf("NextEventDepth(1) = (%d, %v), want (2, nil)", next, err)
	}
	if _, err := r.NextEventDepth(&extsdk.DomainEvent{EventDepth: 2}); !errors.Is(err, extsdk.ErrEventDepthExceeded) {
		t.Fatalf("NextEventDepth(2) expected ErrEventDepthExceeded, got %v", err)
	}

	// Oversized payload (>= 7500 B) directly passed to HandleEvent MUST be rejected.
	bigEvt := &extsdk.DomainEvent{
		SpecVersion: extsdk.CloudEventsSpecVersion,
		ID:          "evt-oversized",
		Type:        extsdk.EventKBDocPublished,
		Source:      "fdbase/ext-vfs",
		DataSchema:  extsdk.EventDataSchemaV1,
		OccurredAt:  time.Now().UTC(),
		Data:        json.RawMessage(`{"file_id":"f1","summary":"` + strings.Repeat("x", 7500) + `"}`),
	}
	if err := r.HandleEvent(context.Background(), bigEvt); !errors.Is(err, extsdk.ErrEventPayloadTooLarge) {
		t.Fatalf("expected ErrEventPayloadTooLarge, got %v", err)
	}

	m := r.Metrics()
	if m.StormTripped != 3 {
		t.Fatalf("Metrics.StormTripped = %d, want 3", m.StormTripped)
	}
	if m.PayloadRejected != 1 {
		t.Fatalf("Metrics.PayloadRejected = %d, want 1", m.PayloadRejected)
	}
}

func TestRouter_HostScopeConstraintAndNonHostApprovalBanUnchanged(t *testing.T) {
	c := extruntime.NewContainer()
	r := NewRouter(RouterConfig{})

	// 1. RegisterRoute MUST reject host-reserved patterns.
	for _, pat := range []string{"*", "approval.*", "approval.created", "core.*", "core.auth.user_revoked"} {
		if _, err := r.RegisterRoute("bad", pat, func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, ErrReservedRoutePattern) {
			t.Fatalf("RegisterRoute(%q) expected ErrReservedRoutePattern, got %v", pat, err)
		}
	}

	// 2. MountOnHost MUST reject nil scope or non-host plugin scope.
	if _, err := r.MountOnHost(nil); !errors.Is(err, ErrHostScopeRequired) {
		t.Fatalf("MountOnHost(nil) expected ErrHostScopeRequired, got %v", err)
	}
	pluginScope := c.RootScope().ForkPlugin("plugin:thirdparty", "ext-thirdparty", extsdk.ScopeLevelSpace, nil)
	if _, err := r.MountOnHost(pluginScope); !errors.Is(err, ErrHostScopeRequired) {
		t.Fatalf("MountOnHost(pluginScope) expected ErrHostScopeRequired, got %v", err)
	}

	// 3. Non-host plugin attempting to subscribe to approval.* / approval.created / core.* / *
	// MUST STILL be hard-blocked by ext/runtime ErrEventForbidden (never relaxed!).
	for _, pat := range []string{"approval.*", "approval.created", "approval.decided", "core.*", "*"} {
		if _, err := c.Events().SubscribeE("ext-thirdparty", pat, func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, extruntime.ErrEventForbidden) {
			t.Fatalf("non-host SubscribeE(%q) expected ErrEventForbidden, got %v", pat, err)
		}
		if _, err := pluginScope.OnEventE(pat, func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, extruntime.ErrEventForbidden) {
			t.Fatalf("non-host pluginScope.OnEventE(%q) expected ErrEventForbidden, got %v", pat, err)
		}
		pluginScope.OnEvent(pat, func(context.Context, *extsdk.DomainEvent) error { return nil })
	}
	if !errors.Is(pluginScope.Err(), extruntime.ErrEventForbidden) {
		t.Fatalf("expected pluginScope.Err() to wrap ErrEventForbidden, got %v", pluginScope.Err())
	}
	if got := c.Events().SubscriberCount(); got != 0 {
		t.Fatalf("forbidden non-host subscriptions must not register on EventBus: got %d", got)
	}

	// 4. Host RootScope succeeds.
	disp, err := r.MountOnHost(c.RootScope())
	if err != nil {
		t.Fatalf("MountOnHost(RootScope) failed: %v", err)
	}
	defer disp()
}

func TestRouter_StrictApprovalScopeVerificationAndLeastPrivilegeForwarding(t *testing.T) {
	driverBus := drivers.NewMemoryEventBus()
	defer driverBus.Close()
	c := extruntime.NewContainer(extruntime.WithDriverEventBus(driverBus))

	// Register authoritative ThreadContextReader capability in Cordis container.
	reader := &stubThreadReader{
		audiences: map[string]*contracts.ChannelAudience{
			"conv-trade-1": {
				OrgID:          "org-1",
				SpaceID:        "sp-trade",
				SpaceSlug:      "trade",
				ConversationID: "conv-trade-1",
				ChannelSlug:    "trade-quotes",
				Visibility:     "space",
			},
			"conv-hr-1": {
				OrgID:          "org-1",
				SpaceID:        "sp-hr",
				SpaceSlug:      "hr",
				ConversationID: "conv-hr-1",
				ChannelSlug:    "hr-private",
				Visibility:     "private",
			},
		},
	}
	extruntime.Provide(c.RootScope(), CapThreadContextReader, contracts.ThreadContextReader(reader))

	router, err := MountHostRouter(c)
	if err != nil {
		t.Fatalf("MountHostRouter: %v", err)
	}
	// Idempotent second call returns exact same router.
	router2, err := MountHostRouter(c)
	if err != nil || router2 != router {
		t.Fatalf("MountHostRouter idempotency failed: router2=%v err=%v", router2, err)
	}

	var tradeReceived []ScopedApprovalEvent
	dispTrade, err := router.RegisterApprovalHandler("syn3-trade-cards", ApprovalScopeFilter{
		AllowedKinds: []string{"tables:low_margin"},
		OrgID:        "org-1",
		SpaceID:      "sp-trade",
	}, func(_ context.Context, ev ScopedApprovalEvent) error {
		tradeReceived = append(tradeReceived, ev)
		return nil
	})
	if err != nil {
		t.Fatalf("RegisterApprovalHandler: %v", err)
	}
	defer dispTrade()

	// Positive 1: approval.created matching (Kind, OrgID, SpaceID, ConvID) via RootScope.
	evtCreated, err := extsdk.NewDomainEvent(
		"apv-evt-1",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-1",
		extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-1",
			OrgID:          "org-1",
			SpaceID:        "sp-trade",
			ConversationID: "conv-trade-1",
			RunID:          "run-1",
			Kind:           "tables:low_margin",
			Status:         "pending",
		},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent(created): %v", err)
	}
	if err := c.RootScope().PublishEvent(context.Background(), evtCreated); err != nil {
		t.Fatalf("PublishEvent(created): %v", err)
	}

	// Positive 2: approval.decided matching (Kind, OrgID, SpaceID, ConvID).
	now := time.Now().UTC()
	evtDecided, err := extsdk.NewDomainEvent(
		"apv-evt-2",
		extsdk.EventApprovalDecided,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-1",
		extsdk.ApprovalDecidedPayload{
			ApprovalID:     "apv-1",
			OrgID:          "org-1",
			SpaceID:        "sp-trade",
			ConversationID: "conv-trade-1",
			RunID:          "run-1",
			Kind:           "tables:low_margin",
			Status:         "approved",
			Decision:       "approved",
			DecidedBy:      "usr-mgr",
			DecidedAt:      &now,
		},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent(decided): %v", err)
	}
	if err := c.RootScope().PublishEvent(context.Background(), evtDecided); err != nil {
		t.Fatalf("PublishEvent(decided): %v", err)
	}

	if len(tradeReceived) != 2 {
		t.Fatalf("expected 2 forwarded approval events, got %d", len(tradeReceived))
	}
	if tradeReceived[0].EventType != extsdk.EventApprovalCreated || tradeReceived[0].ApprovalID != "apv-1" || tradeReceived[0].Scope.ConversationID != "conv-trade-1" {
		t.Fatalf("unexpected created event: %+v", tradeReceived[0])
	}
	if tradeReceived[1].EventType != extsdk.EventApprovalDecided || tradeReceived[1].Decision != "approved" {
		t.Fatalf("unexpected decided event: %+v", tradeReceived[1])
	}

	// Negative 1: Different Kind (kb:doc_publish) must NOT reach tables:low_margin handler.
	evtKBPub, _ := extsdk.NewDomainEvent(
		"apv-evt-kb",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-2",
		extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-2",
			OrgID:          "org-1",
			SpaceID:        "sp-trade",
			ConversationID: "conv-trade-1",
			Kind:           "kb:doc_publish",
			Status:         "pending",
		},
	)
	if err := c.RootScope().PublishEvent(context.Background(), evtKBPub); err != nil {
		t.Fatalf("PublishEvent(kb:doc_publish): %v", err)
	}
	if len(tradeReceived) != 2 {
		t.Fatalf("least-privilege kind filter leaked kb:doc_publish to trade handler (got %d)", len(tradeReceived))
	}

	// Negative 2: Cross-space conversation IDOR (claims sp-trade but conv-hr-1 belongs to sp-hr) -> ErrScopeMismatch!
	evtCrossSpace, _ := extsdk.NewDomainEvent(
		"apv-evt-idor",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-3",
		extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-3",
			OrgID:          "org-1",
			SpaceID:        "sp-trade",
			ConversationID: "conv-hr-1",
			Kind:           "tables:low_margin",
			Status:         "pending",
		},
	)
	if err := c.RootScope().PublishEvent(context.Background(), evtCrossSpace); !errors.Is(err, ErrScopeMismatch) {
		t.Fatalf("expected ErrScopeMismatch for cross-space conversation IDOR, got %v", err)
	}

	// Negative 3: Envelope SpaceID != Payload SpaceID -> ErrScopeMismatch!
	evtMismatch, _ := extsdk.NewDomainEvent(
		"apv-evt-mismatch",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-4",
		extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-4",
			OrgID:          "org-1",
			SpaceID:        "sp-hr",
			ConversationID: "conv-trade-1",
			Kind:           "tables:low_margin",
			Status:         "pending",
		},
	)
	if err := c.RootScope().PublishEvent(context.Background(), evtMismatch); !errors.Is(err, ErrScopeMismatch) {
		t.Fatalf("expected ErrScopeMismatch for envelope/payload SpaceID mismatch, got %v", err)
	}

	// Negative 4: Unscoped approval (no ConversationID) is safely dropped with zero error & zero forwarding.
	evtNoConv, _ := extsdk.NewDomainEvent(
		"apv-evt-noconv",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-5",
		extsdk.ApprovalCreatedPayload{
			ApprovalID: "apv-5",
			OrgID:      "org-1",
			SpaceID:    "sp-trade",
			Kind:       "tables:low_margin",
			Status:     "pending",
		},
	)
	if err := c.RootScope().PublishEvent(context.Background(), evtNoConv); err != nil {
		t.Fatalf("unscoped approval should drop cleanly, got %v", err)
	}
	if len(tradeReceived) != 2 {
		t.Fatalf("unscoped or mismatched approval leaked to handler (got %d)", len(tradeReceived))
	}

	// Negative 5: Approval at event_depth >= 3 MUST be halted by storm breaker.
	evtStormApv, _ := extsdk.NewDomainEventWithDepth(
		"apv-evt-storm",
		extsdk.EventApprovalDecided,
		"fdbase/core/approvals",
		"org-1", "sp-trade", "fdb://trade/approvals/request/apv-6",
		3,
		extsdk.ApprovalDecidedPayload{
			ApprovalID:     "apv-6",
			OrgID:          "org-1",
			SpaceID:        "sp-trade",
			ConversationID: "conv-trade-1",
			Kind:           "tables:low_margin",
			Status:         "approved",
		},
	)
	if err := c.RootScope().PublishEvent(context.Background(), evtStormApv); !errors.Is(err, extsdk.ErrEventDepthExceeded) {
		t.Fatalf("expected ErrEventDepthExceeded on approval depth=3, got %v", err)
	}
	if len(tradeReceived) != 2 {
		t.Fatalf("storm-halted approval leaked to handler (got %d)", len(tradeReceived))
	}

	m := router.Metrics()
	if m.ApprovalForwarded != 2 || m.ApprovalDroppedScope != 3 || m.StormTripped != 1 {
		t.Fatalf("unexpected router metrics: %+v", m)
	}
}
