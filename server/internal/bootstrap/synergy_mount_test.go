package bootstrap

import (
	"context"
	"errors"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/compose/synergy"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestActivateCoreCapabilities_MountsHostSynergyRouter(t *testing.T) {
	c := extruntime.NewContainer()
	pgStore := storage.NewPostgresStore(nil)

	ActivateCoreCapabilities(&BuiltinBootstrapState{
		Store:     pgStore,
		Container: c,
	})

	router, ok := extruntime.LookupOne(c, synergy.CapRouter)
	if !ok || router == nil {
		t.Fatal("expected ActivateCoreCapabilities to mount and provide synergy.CapRouter")
	}

	// Host-scoped synergy router receives scoped approval.created events cleanly.
	var received int
	disp, err := router.RegisterApprovalHandler("bootstrap-test", synergy.ApprovalScopeFilter{
		AllowedKinds: []string{"tables:low_margin"},
		OrgID:        "org-1",
		SpaceID:      "sp-1",
	}, func(_ context.Context, ev synergy.ScopedApprovalEvent) error {
		received++
		if ev.ApprovalID != "apv-boot-1" || ev.Scope.ConversationID != "conv-1" {
			t.Errorf("unexpected scoped approval event: %+v", ev)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("RegisterApprovalHandler: %v", err)
	}
	defer disp()

	evt, err := extsdk.NewDomainEvent(
		"evt-boot-apv-1",
		extsdk.EventApprovalCreated,
		"fdbase/core/approvals",
		"org-1", "sp-1", "fdb://trade/approvals/request/apv-boot-1",
		extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-boot-1",
			OrgID:          "org-1",
			SpaceID:        "sp-1",
			ConversationID: "conv-1",
			Kind:           "tables:low_margin",
			Status:         "pending",
		},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent: %v", err)
	}
	if err := c.RootScope().PublishEvent(context.Background(), evt); err != nil {
		t.Fatalf("PublishEvent: %v", err)
	}
	if received != 1 {
		t.Fatalf("expected 1 forwarded approval event, got %d", received)
	}

	// Non-host plugin scope MUST STILL be blocked from subscribing to approval.*.
	if _, err := c.Events().SubscribeE("ext-untrusted", "approval.*", func(context.Context, *extsdk.DomainEvent) error { return nil }); !errors.Is(err, extruntime.ErrEventForbidden) {
		t.Fatalf("expected ErrEventForbidden for non-host approval.* subscription, got %v", err)
	}
}
