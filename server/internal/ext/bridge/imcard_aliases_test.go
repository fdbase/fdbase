package bridge

import (
	"errors"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/imcard"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestImcardCompatibilityAliases(t *testing.T) {
	if !errors.Is(ErrNilCard, imcard.ErrNilCard) {
		t.Fatal("ErrNilCard alias must match imcard.ErrNilCard")
	}
	if !errors.Is(ErrDuplicateDelivery, imcard.ErrDuplicateDelivery) {
		t.Fatal("ErrDuplicateDelivery alias must match imcard.ErrDuplicateDelivery")
	}

	rendered, err := RenderCard(sampleApprovalCard("alias12345"), CardCapability{
		Tier:               TierNativeCard,
		Dialect:            DialectFeishu,
		SupportsNativeCard: true,
	})
	if err != nil || rendered.Dialect != imcard.DialectFeishu {
		t.Fatalf("RenderCard alias failed: rendered=%+v err=%v", rendered, err)
	}

	now := time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	v := NewWebhookVerifier(WithClock(func() time.Time { return now }), WithReplayWindow(DefaultReplayWindow), WithDedupeTTL(DefaultDedupeTTL))
	ts, sig := SignWebhookAt("secret-alias", now, []byte(`{"ok":true}`))
	if err := v.Verify("secret-alias", ts, sig, "alias-dlv-1", []byte(`{"ok":true}`)); err != nil {
		t.Fatalf("WebhookVerifier alias verify failed: %v", err)
	}

	res := IntersectGroupPermission(extsdk.RoleMember,
		SpacePermission{SpaceID: "sp-1", Permission: SpacePermWrite},
		SpacePermission{SpaceID: "sp-1", Permission: SpacePermRead},
	)
	if !res.Allowed || res.EffectivePermission != SpacePermRead {
		t.Fatalf("IntersectGroupPermission alias failed: %+v", res)
	}
	if NormalizeAdapterRouteKey("channel-ms_teams") != "teams" {
		t.Fatalf("NormalizeAdapterRouteKey alias mismatch")
	}
}
