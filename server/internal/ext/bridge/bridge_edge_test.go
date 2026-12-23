package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestAdapterRegistryAndCardDegradeEdgeCases(t *testing.T) {
	// AdapterRegistry alias & capability registration / unregistration
	RegisterAdapterAlias("", "x")
	RegisterAdapterAlias("x", "")
	RegisterAdapterAlias("custom_alias", "custom-target")
	if got := NormalizeAdapterRouteKey("channel-custom_alias"); got != "custom-target" {
		t.Fatalf("NormalizeAdapterRouteKey = %q, want custom-target", got)
	}
	if got := NormalizeAdapterRouteKey("   "); got != "" {
		t.Fatalf("expected empty key for blank input, got %q", got)
	}

	RegisterAdapterCardCapability("", CardCapability{})
	RegisterAdapterCardCapability("custom-target", CardCapability{SupportsNativeCard: true, MaxCallbackBytes: 999})
	capGot, ok := ResolveAdapterCardCapability("custom_alias")
	if !ok || !capGot.SupportsNativeCard || capGot.MaxCallbackBytes != extsdk.MaxCallbackTokenBytes {
		t.Fatalf("ResolveAdapterCardCapability = (%+v, %v)", capGot, ok)
	}
	UnregisterAdapterCardCapability("")
	UnregisterAdapterCardCapability("custom-target")
	if _, ok := ResolveAdapterCardCapability(""); ok {
		t.Fatal("expected false for blank adapter")
	}

	// Plaintext fallback in CardCapabilityFromChannelContribution
	plainCap := CardCapabilityFromChannelContribution(extsdk.ChannelContribution{Driver: "sms", MaxCallbackTokenBytes: 99})
	if plainCap.Tier != TierPlaintextCommand || plainCap.MaxCallbackBytes != extsdk.MaxCallbackTokenBytes {
		t.Fatalf("unexpected plain capability: %+v", plainCap)
	}

	// discoverPluginsDir with FDBASE_PLUGINS_DIR
	tmpPlugins := t.TempDir()
	t.Setenv("FDBASE_PLUGINS_DIR", tmpPlugins)
	if dir := discoverPluginsDir(); dir != tmpPlugins {
		t.Fatalf("discoverPluginsDir() = %q, want %q", dir, tmpPlugins)
	}
	// Exercise ensureManifestDefaults on fresh AdapterRegistry instance
	pluginSub := filepath.Join(tmpPlugins, "channel-demo")
	_ = os.MkdirAll(pluginSub, 0o755)
	_ = os.WriteFile(filepath.Join(pluginSub, "fdbase-extension.json"), []byte(`{
	  "schemaVersion": "fdbase.ext/v1",
	  "id": "fdbase.ch-demo",
	  "slug": "channel-demo",
	  "version": "1.0.0",
	  "name": {"en": "Demo"},
	  "license": "MIT",
	  "runtime": {"tier": "sidecar", "transport": "reverse_ws"},
	  "contributes": {"channels": [{"driver": "demo-im", "supportsCards": true, "supportsButtons": true}]}
	}`), 0o600)
	localReg := newAdapterRegistry()
	localReg.ensureManifestDefaults()
	if c, ok := localReg.caps["demo-im"]; !ok || c.Tier != TierNativeCard {
		t.Fatalf("expected demo-im seeded from manifest, got (%+v, %v)", c, ok)
	}

	// CardCapability ResolveTier & EffectiveMaxCallbackBytes
	if (CardCapability{SupportsNativeCard: true}).ResolveTier() != TierNativeCard {
		t.Fatal("expected TierNativeCard")
	}
	if (CardCapability{SupportsInlineButtons: true}).ResolveTier() != TierInlineButtons {
		t.Fatal("expected TierInlineButtons")
	}
	if (CardCapability{}).ResolveTier() != TierPlaintextCommand {
		t.Fatal("expected TierPlaintextCommand")
	}
	if got := (CardCapability{MaxCallbackBytes: 16}).EffectiveMaxCallbackBytes(); got != 16 {
		t.Fatalf("EffectiveMaxCallbackBytes(16) = %d", got)
	}

	// RenderCard edge cases: nil, invalid, token > custom MaxCallbackBytes, plaintext with no actions + relative PWA URL
	if _, err := RenderCard(nil, CardCapability{}); !errors.Is(err, ErrNilCard) {
		t.Fatalf("expected ErrNilCard, got %v", err)
	}
	if _, err := RenderCard(&extsdk.AbstractCardIR{}, CardCapability{}); err == nil {
		t.Fatal("expected invalid card error")
	}
	cardWithToken := &extsdk.AbstractCardIR{
		CardID:       "apv_short99",
		Title:        "Approve Deploy",
		Summary:      "Prod release",
		FallbackText: "Approve",
		FallbackURL:  "/approvals/short99",
		Actions:      []extsdk.CardAction{{ID: "ok", Label: "OK", CallbackToken: "12345678901234567"}},
	}
	if _, err := RenderCard(cardWithToken, CardCapability{MaxCallbackBytes: 8}); !errors.Is(err, ErrCallbackTokenLength) {
		t.Fatalf("expected ErrCallbackTokenLength for custom 8B cap, got %v", err)
	}
	// Plaintext card without actions falls back to CardID (stripping apv_) & relative FallbackURL joined with PWABaseURL
	noActCard := &extsdk.AbstractCardIR{
		CardID:       "apv_xyz789",
		Title:        "Notice",
		FallbackText: "Notice body",
		FallbackURL:  "/approvals/xyz789",
	}
	rendered, err := RenderCard(noActCard, CardCapability{
		Tier:       TierPlaintextCommand,
		PWABaseURL: "https://app.example.com/",
		LinkSigner: func(shortID, rawURL string) string {
			return SignPWALink("secret-key", rawURL, shortID, time.Unix(1700000000, 0), time.Hour)
		},
	})
	if err != nil {
		t.Fatalf("RenderCard no-actions failed: %v", err)
	}
	if rendered.ShortID != "xyz789" || !strings.Contains(rendered.Text, "ID: xyz789") || !strings.HasPrefix(rendered.SignedPWAURL, "https://app.example.com/approvals/xyz789?") {
		t.Fatalf("unexpected rendered card: %+v", rendered)
	}

	// SignPWALink & VerifyPWALink edge cases
	if SignPWALink("sec", "", "id", time.Time{}, 0) != "" {
		t.Fatal("expected empty string for empty rawURL")
	}
	if SignPWALink("", "https://example.com/a", "id", time.Time{}, 0) != "https://example.com/a" {
		t.Fatal("expected unsigned URL when secret empty")
	}
	signedDefault := SignPWALink("sec", "https://example.com/a", "id1", time.Time{}, 0)
	if id, ok := VerifyPWALink("sec", signedDefault, time.Time{}); !ok || id != "id1" {
		t.Fatalf("VerifyPWALink valid failed: id=%q ok=%v", id, ok)
	}
	if _, ok := VerifyPWALink("", signedDefault, time.Now()); ok {
		t.Fatal("VerifyPWALink must reject empty secret")
	}
	if _, ok := VerifyPWALink("sec", "://bad-url", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject unparseable URL")
	}
	if _, ok := VerifyPWALink("sec", "https://example.com/a?aid=1", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject missing exp/sig")
	}
	if _, ok := VerifyPWALink("sec", "https://example.com/a?exp=notanint&sig=abc", time.Now()); ok {
		t.Fatal("VerifyPWALink must reject non-int exp")
	}
	if _, ok := VerifyPWALink("sec", signedDefault, time.Now().Add(48*time.Hour)); ok {
		t.Fatal("VerifyPWALink must reject expired link")
	}
	if _, ok := VerifyPWALink("wrong-sec", signedDefault, time.Now()); ok {
		t.Fatal("VerifyPWALink must reject wrong secret")
	}

	// ParsePlaintextCommand edge cases
	if _, _, _, ok := ParsePlaintextCommand("  "); ok {
		t.Fatal("empty command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/approve"); ok {
		t.Fatal("single-word command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/unknown abc"); ok {
		t.Fatal("unknown command must fail")
	}
	if _, _, _, ok := ParsePlaintextCommand("/approve apv_"); ok {
		t.Fatal("empty shortID after apv_ must fail")
	}
	dec, sid, note, ok := ParsePlaintextCommand("/reject apv_42 too risky")
	if !ok || dec != "rejected" || sid != "42" || note != "too risky" {
		t.Fatalf("unexpected ParsePlaintextCommand: (%q,%q,%q,%v)", dec, sid, note, ok)
	}

	// CardDialectRegistry nil guards & DefaultCardDialectRegistry
	var nilReg *CardDialectRegistry
	nilReg.Register("x", func(*extsdk.AbstractCardIR, string) (json.RawMessage, error) { return nil, nil })
	nilReg.Unregister("x")
	if _, ok := nilReg.Lookup("x"); ok {
		t.Fatal("nil CardDialectRegistry.Lookup must return false")
	}
	if DefaultCardDialectRegistry() == nil {
		t.Fatal("DefaultCardDialectRegistry must not be nil")
	}
}

func TestGroupPermAndPolicyComprehensiveEdgeCases(t *testing.T) {
	// UserRBACScopes
	if got := UserRBACScopes("unknown"); got != nil {
		t.Fatalf("expected nil for unknown role, got %v", got)
	}
	if got := UserRBACScopes(extsdk.RoleViewer); len(got) == 0 {
		t.Fatal("expected non-empty viewer scopes")
	}

	// IntersectGroupPermission with explicit scopes, wildcards skipped, admin default scopes, empty intersection
	resAdmin := IntersectGroupPermission(
		extsdk.RoleAdmin,
		SpacePermission{SpaceID: "sp1", Permission: SpacePermAdmin, Scopes: []string{"space:read", "*", "  ", "approval:decide"}},
		SpacePermission{SpaceID: "sp1", Permission: SpacePermAdmin},
	)
	if !resAdmin.Allowed || resAdmin.EffectivePermission != SpacePermAdmin || len(resAdmin.EffectiveScopes) != 2 {
		t.Fatalf("unexpected admin intersection: %+v", resAdmin)
	}

	// Empty effective scope intersection
	resEmptyScopes := IntersectGroupPermission(
		extsdk.RoleMember,
		SpacePermission{SpaceID: "sp1", Permission: SpacePermWrite, Scopes: []string{"kb:read"}},
		SpacePermission{SpaceID: "sp1", Permission: SpacePermWrite, Scopes: []string{"table:read"}},
	)
	if resEmptyScopes.Allowed || !strings.Contains(resEmptyScopes.DeniedReason, "empty effective scope") {
		t.Fatalf("expected empty scope denial, got %+v", resEmptyScopes)
	}

	// Invalid permission level, blank permission (-> none), unknown role, mismatched space
	if r := IntersectGroupPermission(extsdk.RoleAdmin, SpacePermission{SpaceID: "sp1", Permission: "bogus"}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected invalid space permission denial")
	}
	if r := IntersectGroupPermission(extsdk.RoleAdmin, SpacePermission{SpaceID: "sp1", Permission: ""}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected empty permission -> none denial")
	}
	if r := IntersectGroupPermission("alien", SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}, SpacePermission{SpaceID: "sp1", Permission: SpacePermRead}); r.Allowed {
		t.Fatal("expected unknown role denial")
	}
	if got := minSpacePerm(SpacePermAdmin, "bogus"); got != SpacePermNone {
		t.Fatalf("minSpacePerm unknown = %q, want none", got)
	}
	if got := defaultScopesForSpacePerm("bogus"); got != nil {
		t.Fatalf("defaultScopesForSpacePerm(bogus) = %v, want nil", got)
	}
	if got := scopesForPermission(SpacePermission{}, SpacePermNone); got != nil {
		t.Fatalf("scopesForPermission(none) = %v, want nil", got)
	}

	// EvaluateManifestPolicy & EvaluateExtensionPolicy failure paths
	if d := EvaluateManifestPolicy(nil, extsdk.RoleAdmin, SpaceGrant{}, "space:read", ""); d.Allowed || d.DeniedBy != "invalid_input" {
		t.Fatalf("expected invalid_input for nil manifest, got %+v", d)
	}
	m := &extsdk.Manifest{
		Slug: "git-kb",
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read", ScopeKBWriteOwnProvider, "org:admin"},
		},
	}
	if d := EvaluateExtensionPolicy("", m.Permissions, extsdk.RoleAdmin, SpaceGrant{}, "space:read", ""); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty slug invalid_input, got %+v", d)
	}
	if d := EvaluateExtensionPolicy("git-kb", m.Permissions, extsdk.RoleAdmin, SpaceGrant{}, "", ""); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty scope invalid_input, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, "bogus", SpaceGrant{}, "space:read", ""); d.DeniedBy != "user_rbac" {
		t.Fatalf("expected unknown role user_rbac denial, got %+v", d)
	}
	badRolePerms := extsdk.Permissions{RequiredRole: "superroot", Scopes: []string{"space:read"}}
	if d := EvaluateExtensionPolicy("git-kb", badRolePerms, extsdk.RoleOwner, SpaceGrant{Scopes: []string{"space:read"}}, "space:read", ""); d.DeniedBy != "manifest" {
		t.Fatalf("expected invalid requiredRole manifest denial, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, extsdk.RoleMember, SpaceGrant{Scopes: []string{"org:admin"}}, "org:admin", ""); d.DeniedBy != "user_rbac" {
		t.Fatalf("expected user_rbac scope denial, got %+v", d)
	}
	if d := EvaluateManifestPolicy(m, extsdk.RoleMember, SpaceGrant{SpaceSlug: "s1", Scopes: []string{"space:read"}}, "space:read", ""); !d.Allowed {
		t.Fatalf("expected allowed decision, got %+v", d)
	}

	// EvaluateExtensionEgress edge cases
	if d := EvaluateExtensionEgress(extsdk.Permissions{}, SpaceGrant{}, "   "); d.DeniedBy != "invalid_input" {
		t.Fatalf("expected empty host invalid_input, got %+v", d)
	}
	if d := EvaluateExtensionEgress(extsdk.Permissions{EgressDomains: []string{"*.github.com"}}, SpaceGrant{}, "api.github.com:443"); !d.Allowed {
		t.Fatalf("expected host:port wildcard match, got %+v", d)
	}
}

func TestHMACVerifierHTTPRequestAndEviction(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	curTime := now
	v := NewWebhookVerifier(
		WithReplayWindow(300*time.Second),
		WithDedupeTTL(10*time.Second), // smaller than 2*window -> clamped to 600s
		WithClock(func() time.Time { return curTime }),
		nil,
	)
	if v.dedupeTTL != 600*time.Second {
		t.Fatalf("expected dedupeTTL clamped to 600s, got %v", v.dedupeTTL)
	}

	// SignWebhookAt with zero time
	ts0, sig0 := SignWebhookAt("sec", time.Time{}, []byte("hi"))
	if ts0 == "" || !strings.HasPrefix(sig0, SignaturePrefix) {
		t.Fatalf("SignWebhookAt zero time failed: ts=%q sig=%q", ts0, sig0)
	}

	// VerifyHTTPRequest nil & valid & duplicate
	if err := v.VerifyHTTPRequest(nil, "sec", []byte("body")); !errors.Is(err, ErrMissingTimestamp) {
		t.Fatalf("expected ErrMissingTimestamp for nil request, got %v", err)
	}
	ts, sig := SignWebhookAt("sec", now, []byte("payload"))
	req := httptest.NewRequest(http.MethodPost, "/hook", nil)
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderSignature, sig)
	req.Header.Set(HeaderDeliveryID, "deliv-1")
	if err := v.VerifyHTTPRequest(req, "sec", []byte("payload")); err != nil {
		t.Fatalf("VerifyHTTPRequest valid failed: %v", err)
	}
	if err := v.VerifyHTTPRequest(req, "sec", []byte("payload")); !errors.Is(err, ErrDuplicateDelivery) {
		t.Fatalf("expected ErrDuplicateDelivery, got %v", err)
	}

	// Error mapping checks
	if err := v.Verify("", ts, sig, "", []byte("payload")); !errors.Is(err, ErrEmptySecret) {
		t.Fatalf("expected ErrEmptySecret, got %v", err)
	}
	if err := v.Verify("sec", "", sig, "", []byte("payload")); !errors.Is(err, ErrMissingTimestamp) {
		t.Fatalf("expected ErrMissingTimestamp, got %v", err)
	}
	if err := v.Verify("sec", "not-a-ts", sig, "", []byte("payload")); !errors.Is(err, ErrInvalidTimestamp) {
		t.Fatalf("expected ErrInvalidTimestamp, got %v", err)
	}
	if err := v.Verify("sec", "100", sig, "", []byte("payload")); !errors.Is(err, ErrTimestampOutOfWindow) {
		t.Fatalf("expected ErrTimestampOutOfWindow, got %v", err)
	}
	if err := v.Verify("sec", ts, "", "", []byte("payload")); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature, got %v", err)
	}
	if err := v.Verify("sec", ts, "sha256=deadbeef", "", []byte("payload")); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature, got %v", err)
	}

	// claimDelivery eviction: expired cleanup + hard-cap oldest eviction
	v.maxEntries = 2
	if err := v.claimDelivery("d2", now.Add(time.Second)); err != nil {
		t.Fatalf("claim d2: %v", err)
	}
	// At capacity (2): inserting d3 when none expired evicts oldest (deliv-1)
	if err := v.claimDelivery("d3", now.Add(2*time.Second)); err != nil {
		t.Fatalf("claim d3: %v", err)
	}
	// Advance past TTL so entries expire; re-claiming d3 and adding d4 cleans expired entries
	later := now.Add(700 * time.Second)
	if err := v.claimDelivery("d3", later); err != nil {
		t.Fatalf("re-claim expired d3: %v", err)
	}
	if err := v.claimDelivery("d4", later.Add(time.Second)); err != nil {
		t.Fatalf("claim d4 after expiry sweep: %v", err)
	}
	// Nil verifier now() fallback
	var nilV *WebhookVerifier
	if nilV.now().IsZero() {
		t.Fatal("nil WebhookVerifier.now() should return non-zero time")
	}
}

func TestComputeNodeHubEdgeCasesOptionsCancelDisconnectAndTruncation(t *testing.T) {
	// NodeRPCError.Error & helpers
	var nilNodeErr *NodeRPCError
	if nilNodeErr.Error() != "" {
		t.Fatalf("nil NodeRPCError.Error() = %q", nilNodeErr.Error())
	}
	if got := (&NodeRPCError{Code: -1, Message: "oops"}).Error(); !strings.Contains(got, "oops") {
		t.Fatalf("unexpected NodeRPCError.Error(): %q", got)
	}
	if got := truncateUTF8Bytes("你好世界", 5); got != "你" {
		t.Fatalf("truncateUTF8Bytes multi-byte = %q, want 你", got)
	}
	if got := truncateUTF8Bytes("abc", 0); got != "" {
		t.Fatalf("truncateUTF8Bytes(0) = %q", got)
	}
	if got := truncateUTF8Bytes("abc", 10); got != "abc" {
		t.Fatalf("truncateUTF8Bytes(10) = %q", got)
	}
	if got := nonNilStrings(nil); got == nil || len(got) != 0 {
		t.Fatalf("nonNilStrings(nil) = %#v", got)
	}
	if got := firstNonEmptyBridge("", "  "); got != "" {
		t.Fatalf("firstNonEmptyBridge blank = %q", got)
	}

	// Nil hub DisconnectNode / DisconnectUser / SetOnExternalRunEvent
	var nilHub *ComputeNodeWSHub
	nilHub.SetOnExternalRunEvent(func(ExternalRunEvent) {})
	if nilHub.DisconnectNode("a", 0, "") {
		t.Fatal("nil hub DisconnectNode must return false")
	}
	if nilHub.DisconnectUser("u", 0, "") != 0 {
		t.Fatal("nil hub DisconnectUser must return 0")
	}

	extEventCh := make(chan ExternalRunEvent, 4)
	hub := NewComputeNodeWSHub(
		WithComputeNodeStaleTimeout(5*time.Second),
		WithComputeNodePingInterval(4*time.Second), // > stale/2 -> clamped to stale/3
		WithComputeNodeHITLTimeout(80*time.Millisecond),
		WithComputeNodeMaxRunContentBytes(6),
		WithComputeNodeMaxConcurrentPermissions(1),
		WithOnExternalRunEvent(func(ev ExternalRunEvent) { extEventCh <- ev }),
		nil,
	)
	hub.SetOnExternalRunEvent(func(ev ExternalRunEvent) { extEventCh <- ev })
	defer hub.Close()

	// Offline GetOnlineNode / DisconnectNode / DisconnectUser edge cases
	if _, ok := hub.GetOnlineNode("missing"); ok {
		t.Fatal("expected offline GetOnlineNode false")
	}
	if hub.DisconnectNode("", 0, "") || hub.DisconnectNode("missing", 0, "") {
		t.Fatal("expected DisconnectNode false for empty/missing")
	}
	if hub.DisconnectUser("", 0, "") != 0 {
		t.Fatal("expected DisconnectUser 0 for empty user")
	}

	// AcceptNodeWithOwner empty slug -> 400
	rec400 := httptest.NewRecorder()
	if err := hub.AcceptNodeWithOwner(rec400, httptest.NewRequest(http.MethodGet, "/ws", nil), "  ", nil); !errors.Is(err, ErrEmptySlug) {
		t.Fatalf("expected ErrEmptySlug, got %v", err)
	}

	// Start WS server with owner mapping
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := r.URL.Query().Get("slug")
		owner := r.URL.Query().Get("owner")
		_ = hub.AcceptNodeWithOwner(w, r, slug, func(context.Context, string, *http.Request) (string, error) {
			return owner, nil
		})
	}))
	defer ts.Close()
	wsBase := "ws" + strings.TrimPrefix(ts.URL, "http")

	ctx := context.Background()
	c1, _, err := websocket.Dial(ctx, wsBase+"?slug=node-a&owner=user-1", nil)
	if err != nil {
		t.Fatalf("dial node-a: %v", err)
	}
	defer c1.CloseNow()
	c2, _, err := websocket.Dial(ctx, wsBase+"?slug=node-b&owner=user-2", nil)
	if err != nil {
		t.Fatalf("dial node-b: %v", err)
	}
	defer c2.CloseNow()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if hub.IsNodeOnline("node-a") && hub.IsNodeOnline("node-b") {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if info, ok := hub.GetOnlineNode("node-a"); !ok || info.Slug != "node-a" {
		t.Fatalf("GetOnlineNode(node-a) = (%+v, %v)", info, ok)
	}

	// Test unknown method, invalid capabilities JSON, external run event, and all run event kinds
	sendNodeFrame := func(c *websocket.Conn, f NodeRPCFrame) {
		raw, _ := json.Marshal(f)
		_ = c.Write(ctx, websocket.MessageText, raw)
	}
	readNodeFrame := func(c *websocket.Conn) NodeRPCFrame {
		rCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		_, raw, err := c.Read(rCtx)
		if err != nil {
			t.Fatalf("read node frame: %v", err)
		}
		var f NodeRPCFrame
		_ = json.Unmarshal(raw, &f)
		return f
	}

	// Invalid capabilities JSON -> rpcCodeInvalidParams
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: json.RawMessage(`"badcap"`), Method: MethodNodeRegisterCapabilities, Params: json.RawMessage(`"not-obj"`)})
	respBadCap := readNodeFrame(c1)
	if respBadCap.Error == nil || respBadCap.Error.Code != rpcCodeInvalidParams {
		t.Fatalf("expected invalid params error, got %+v", respBadCap)
	}

	// Unknown method -> rpcCodeMethodNotFound
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: json.RawMessage(`"unk"`), Method: "node.unknown"})
	respUnk := readNodeFrame(c1)
	if respUnk.Error == nil || respUnk.Error.Code != rpcCodeMethodNotFound {
		t.Fatalf("expected method not found, got %+v", respUnk)
	}

	// External run event (no active run session) triggers onExternalRunEvent
	extParams, _ := json.Marshal(map[string]any{
		"run_id":  "ext-run-1",
		"seq":     1,
		"kind":    "tool_update",
		"payload": map[string]any{"tool_call_id": "tc1", "tool_name": "grep", "conversation_id": "conv1"},
	})
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, Method: MethodRunEvent, Params: extParams})
	select {
	case ev := <-extEventCh:
		if ev.RunID != "ext-run-1" || ev.Event.Type != drivers.RunEventToolUpdate || ev.ConversationID != "conv1" {
			t.Fatalf("unexpected external run event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for external run event")
	}

	// DispatchRun with streaming text_delta truncation (maxRunContentBytes=6), thinking/tool events,
	// HITL timeout, and ProxyLocalLLM error paths
	var gotEvents []drivers.RunEvent
	runDone := make(chan struct{})
	var runRes drivers.RunResult
	var runErr error
	go func() {
		defer close(runDone)
		runRes, runErr = hub.DispatchRun(ctx, drivers.RemoteDispatchRequest{
			NodeSlug: "node-a",
			Engine:   "codex",
			Prompt:   "hello",
			Env:      map[string]string{"A": "1"},
			Timeout:  5 * time.Second,
		}, func(ev drivers.RunEvent) {
			gotEvents = append(gotEvents, ev)
		}, func(hctx context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
			<-hctx.Done()
			return drivers.HITLPermissionDecision{}, hctx.Err()
		})
	}()

	// Node receives run.dispatch
	dispFrame := readNodeFrame(c1)
	if dispFrame.Method != MethodRunDispatch {
		t.Fatalf("expected run.dispatch, got %+v", dispFrame)
	}
	var dispParams map[string]any
	_ = json.Unmarshal(dispFrame.Params, &dispParams)
	runID := dispParams["run_id"].(string)

	// Ack as dispatched
	ackRaw, _ := json.Marshal(map[string]any{"status": "dispatched"})
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: dispFrame.ID, Result: ackRaw})

	// Send permission request that hits HITL timeout (80ms)
	permParams, _ := json.Marshal(map[string]any{"run_id": runID, "tool_name": "bash"})
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: json.RawMessage(`"perm1"`), Method: MethodRunPermissionRequest, Params: permParams})
	// Immediately send a 2nd concurrent permission request to saturate permSem=1!
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: json.RawMessage(`"perm2"`), Method: MethodRunPermissionRequest, Params: permParams})
	permResp1 := readNodeFrame(c1)
	permResp2 := readNodeFrame(c1)
	if !strings.Contains(string(permResp1.Result)+string(permResp2.Result), "too many concurrent") ||
		!strings.Contains(string(permResp1.Result)+string(permResp2.Result), "timeout") {
		t.Fatalf("expected saturation + timeout responses, got %s and %s", permResp1.Result, permResp2.Result)
	}

	// Stream thinking, tool_start, tool_end, status, text_delta (exceeding 6 bytes UTF-8), then completed
	for _, ev := range []map[string]any{
		{"run_id": runID, "kind": "thinking_delta", "payload": map[string]any{"delta": "hmm"}},
		{"run_id": runID, "kind": "tool_start", "payload": map[string]any{"tool_name": "ls"}},
		{"run_id": runID, "kind": "tool_end", "payload": map[string]any{"tool_name": "ls"}},
		{"run_id": runID, "kind": "status", "payload": "working"},
		{"run_id": runID, "kind": "text_delta", "payload": map[string]any{"delta": "你好世界!"}},
		{"run_id": runID, "kind": "completed", "payload": map[string]any{}},
	} {
		b, _ := json.Marshal(ev)
		sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, Method: MethodRunEvent, Params: b})
	}
	<-runDone
	if runErr != nil || runRes.ContentMD != "你好" {
		t.Fatalf("expected truncated 6-byte UTF-8 '你好', got res=%+v err=%v", runRes, runErr)
	}

	// CancelRun directly on node-a
	cancelDone := make(chan error, 1)
	go func() {
		cancelDone <- hub.CancelRun(ctx, "node-a", "r-cancel", "user requested")
	}()
	cancelFrame := readNodeFrame(c1)
	if cancelFrame.Method != MethodRunCancel {
		t.Fatalf("expected run.cancel, got %+v", cancelFrame)
	}
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: cancelFrame.ID, Result: json.RawMessage(`{"ok":true}`)})
	if err := <-cancelDone; err != nil {
		t.Fatalf("CancelRun failed: %v", err)
	}

	// ProxyLocalLLM invalid JSON response error
	proxyDone := make(chan error, 1)
	go func() {
		_, err := hub.ProxyLocalLLM(ctx, "node-a", LocalLLMProxyRequest{Engine: "ollama", Method: "GET", Path: "/tags"})
		proxyDone <- err
	}()
	proxyFrame := readNodeFrame(c1)
	sendNodeFrame(c1, NodeRPCFrame{JSONRPC: JSONRPCVersion, ID: proxyFrame.ID, Result: json.RawMessage(`"not-a-response-obj"`)})
	if err := <-proxyDone; err == nil || !strings.Contains(err.Error(), "decode local_llm.proxy") {
		t.Fatalf("expected decode error from ProxyLocalLLM, got %v", err)
	}

	// DisconnectUser evicts user-1 (node-a) with StatusCodeAuthRevoked while keeping user-2 (node-b) connected
	c1CloseErrCh := make(chan error, 1)
	go func() {
		_, _, err := c1.Read(ctx)
		c1CloseErrCh <- err
	}()
	if evicted := hub.DisconnectUser("user-1", 0, ""); evicted != 1 {
		t.Fatalf("DisconnectUser(user-1) = %d, want 1", evicted)
	}
	if code := websocket.CloseStatus(<-c1CloseErrCh); code != StatusCodeAuthRevoked {
		t.Fatalf("expected StatusCodeAuthRevoked on node-a, got %d", code)
	}
	if hub.IsNodeOnline("node-a") || !hub.IsNodeOnline("node-b") {
		t.Fatal("expected node-a disconnected and node-b still online")
	}
}

func TestReverseWSHubEdgeCasesAndWSRPCSession(t *testing.T) {
	// PluginRPCError & canonicalWSRPCID edge cases
	var nilPE *PluginRPCError
	if nilPE.Error() != "" {
		t.Fatalf("nil PluginRPCError.Error() = %q", nilPE.Error())
	}
	if got := (&PluginRPCError{Code: -32000, Message: "bad"}).Error(); !strings.Contains(got, "-32000") {
		t.Fatalf("PluginRPCError.Error() = %q", got)
	}
	if got := canonicalWSRPCID(json.RawMessage(`42`)); got != "n:42" {
		t.Fatalf("canonicalWSRPCID(42) = %q, want n:42", got)
	}
	if got := canonicalWSRPCID(json.RawMessage(`true`)); got != "r:true" {
		t.Fatalf("canonicalWSRPCID(true) = %q, want r:true", got)
	}

	// ResolveCardCapabilityFromTags edge cases
	if c := ResolveCardCapabilityFromTags([]string{"plaintext_command", "update"}); c.Tier != TierPlaintextCommand || !c.SupportsUpdate {
		t.Fatalf("unexpected plaintext tags cap: %+v", c)
	}
	if c := ResolveCardCapabilityFromTags([]string{"unknown_tag"}); c.Tier != TierInlineButtons {
		t.Fatalf("unexpected default fallback cap: %+v", c)
	}

	// Nil hub guards
	var nilHub *ReverseWSHub
	nilHub.SetInboundHandler(nil)
	nilHub.SetOnPluginRegister(nil)
	nilHub.SetOnPluginDisconnect(nil)
	if nilHub.DisconnectPlugin("a", 0, "") {
		t.Fatal("nil hub DisconnectPlugin must return false")
	}

	var regSeen atomic.Bool
	var discSeen atomic.Bool
	var afterRan atomic.Bool
	hub := NewReverseWSHub(
		WithHeartbeatInterval(2*time.Second),
		WithStaleTimeout(3*time.Second), // heartbeat > stale/2 -> clamped
		WithRPCTimeout(300*time.Millisecond),
		nil,
	)
	hub.SetOnPluginRegister(func(context.Context, ConnectedPluginInfo) { regSeen.Store(true) })
	hub.SetOnPluginDisconnect(func(string, string) { discSeen.Store(true) })
	hub.SetInboundHandler(func(_ context.Context, _ string, p ChannelInboundParams) (ChannelInboundResult, error) {
		switch p.Text {
		case "panic":
			panic("inbound boom")
		case "error":
			return ChannelInboundResult{}, errors.New("inbound fail")
		default:
			return ChannelInboundResult{
				OK:     true,
				Status: "ok",
				AfterRespond: func() {
					afterRan.Store(true)
				},
			}, nil
		}
	})
	defer hub.Close()

	// Empty slug & offline guards
	rec400 := httptest.NewRecorder()
	if err := hub.AcceptPlugin(rec400, httptest.NewRequest(http.MethodGet, "/ws", nil), "", nil); !errors.Is(err, ErrEmptySlug) {
		t.Fatalf("expected ErrEmptySlug, got %v", err)
	}
	if _, ok := hub.PluginInfo("missing"); ok {
		t.Fatal("expected offline PluginInfo false")
	}
	if hub.DisconnectPlugin("", 0, "") || hub.DisconnectPlugin("missing", 0, "") {
		t.Fatal("expected DisconnectPlugin false for empty/missing")
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		slug := r.URL.Query().Get("slug")
		_ = hub.AcceptPlugin(w, r, slug, nil)
	}))
	defer ts.Close()

	ctx := context.Background()
	client, err := DialTestPluginClient(ctx, ts.URL+"?slug=ch-demo", nil)
	if err != nil {
		t.Fatalf("DialTestPluginClient: %v", err)
	}
	defer client.Close()

	// Register + ListConnectedPlugins + PluginInfo
	regResp, err := client.CallRPC(ctx, "r1", MethodChannelRegister, ChannelRegisterParams{
		Version:      "1.0.0",
		Capabilities: []string{"native_card", "feishu"},
		Adapters:     []string{"feishu"},
	})
	if err != nil || regResp.Error != nil || !regSeen.Load() {
		t.Fatalf("channel.register failed: resp=%+v err=%v", regResp, err)
	}
	if list := hub.ListConnectedPlugins(); len(list) != 1 || list[0].Slug != "ch-demo" {
		t.Fatalf("ListConnectedPlugins = %+v", list)
	}
	if info, ok := hub.PluginInfo("ch-demo"); !ok || info.Version != "1.0.0" {
		t.Fatalf("PluginInfo = (%+v, %v)", info, ok)
	}
	// Access lastPong via internal connection map
	hub.mu.RLock()
	pc := hub.conns["ch-demo"]
	hub.mu.RUnlock()
	if pc.sess.lastPong().IsZero() {
		t.Fatal("expected non-zero lastPong")
	}

	// Ping with zero TS + invalid JSON ping + invalid JSON register + invalid jsonrpc version
	pingResp, err := client.CallRPC(ctx, "p1", MethodChannelPing, ChannelPingParams{})
	if err != nil || pingResp.Error != nil {
		t.Fatalf("channel.ping failed: resp=%+v err=%v", pingResp, err)
	}
	badPing, _ := client.CallRPC(ctx, "p2", MethodChannelPing, "not-obj")
	if badPing.Error == nil || badPing.Error.Code != rpcCodeInvalidParams {
		t.Fatalf("expected invalid ping params error, got %+v", badPing)
	}
	badReg, _ := client.CallRPC(ctx, "r2", MethodChannelRegister, "not-obj")
	if badReg.Error == nil || badReg.Error.Code != rpcCodeInvalidParams {
		t.Fatalf("expected invalid register params error, got %+v", badReg)
	}
	_ = client.SendRPC(ctx, PluginRPCFrame{JSONRPC: "1.0", ID: json.RawMessage(`"v1"`), Method: MethodChannelPing})
	badVer, _ := client.ReadRPC(ctx)
	if badVer.Error == nil || badVer.Error.Code != rpcCodeInvalidRequest {
		t.Fatalf("expected unsupported jsonrpc version error, got %+v", badVer)
	}

	// Inbound: invalid params, error, panic, and success with AfterRespond
	badIn, _ := client.CallRPC(ctx, "in0", MethodChannelInbound, "not-obj")
	if badIn.Error == nil || badIn.Error.Code != rpcCodeInvalidParams {
		t.Fatalf("expected invalid inbound params, got %+v", badIn)
	}
	errIn, _ := client.CallRPC(ctx, "in1", MethodChannelInbound, ChannelInboundParams{Text: "error"})
	if errIn.Error == nil || errIn.Error.Code != rpcCodeInternalError {
		t.Fatalf("expected inbound error, got %+v", errIn)
	}
	panIn, _ := client.CallRPC(ctx, "in2", MethodChannelInbound, ChannelInboundParams{Text: "panic"})
	if panIn.Error == nil || !strings.Contains(panIn.Error.Message, "panic") {
		t.Fatalf("expected inbound panic recovery, got %+v", panIn)
	}
	okIn, _ := client.CallRPC(ctx, "in3", MethodChannelInbound, ChannelInboundParams{Text: "hello"})
	if okIn.Error != nil {
		t.Fatalf("expected ok inbound, got %+v", okIn)
	}
	time.Sleep(20 * time.Millisecond)
	if !afterRan.Load() {
		t.Fatal("expected AfterRespond callback to execute")
	}

	// Hub.CallRPC with plugin RespondError, SendOutbound with ok=false, and CallRPC timeout
	callErrCh := make(chan error, 1)
	go func() {
		_, err := hub.CallRPC(ctx, "ch-demo", "custom.method", map[string]any{"k": 1})
		callErrCh <- err
	}()
	reqFrame, err := client.ReadRPC(ctx)
	if err != nil {
		t.Fatalf("client ReadRPC: %v", err)
	}
	_ = client.RespondError(ctx, reqFrame.ID, -32001, "custom failure")
	if err := <-callErrCh; err == nil || !strings.Contains(err.Error(), "custom failure") {
		t.Fatalf("expected PluginRPCError custom failure, got %v", err)
	}

	// SendOutbound with ok=false rejected
	outErrCh := make(chan error, 1)
	go func() {
		_, err := hub.SendOutbound(ctx, "ch-demo", ChannelOutboundParams{Target: "t1", Text: "hi"})
		outErrCh <- err
	}()
	outFrame, _ := client.ReadRPC(ctx)
	_ = client.RespondResult(ctx, outFrame.ID, ChannelOutboundResult{OK: false})
	if err := <-outErrCh; err == nil || !strings.Contains(err.Error(), "ok=false") {
		t.Fatalf("expected ok=false error, got %v", err)
	}

	// CallRPC timeout returns ErrPluginRPCTimeout (plugin intentionally does not reply)
	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer cancel()
	if _, err := hub.CallRPC(shortCtx, "ch-demo", "slow.method", nil); !errors.Is(err, ErrPluginRPCTimeout) {
		t.Fatalf("expected ErrPluginRPCTimeout, got %v", err)
	}
	// Drain the unanswered slow.method frame from client side
	_, _ = client.ReadRPC(ctx)

	// DisconnectPlugin with default code/reason closes client with StatusGoingAway
	if !hub.DisconnectPlugin("ch-demo", 0, "") {
		t.Fatal("expected DisconnectPlugin to return true")
	}
	_, readErr := client.ReadRPC(ctx)
	if code := websocket.CloseStatus(readErr); code != websocket.StatusGoingAway {
		t.Fatalf("expected StatusGoingAway on DisconnectPlugin, got %d (err=%v)", code, readErr)
	}
	if hub.IsConnected("ch-demo") {
		t.Fatal("expected ch-demo disconnected")
	}

	// Natural client disconnect triggers SetOnPluginDisconnect observer
	client2, err := DialTestPluginClient(ctx, ts.URL+"?slug=ch-demo-2", nil)
	if err != nil {
		t.Fatalf("DialTestPluginClient ch-demo-2: %v", err)
	}
	deadlineConn := time.Now().Add(2 * time.Second)
	for !hub.IsConnected("ch-demo-2") && time.Now().Before(deadlineConn) {
		time.Sleep(10 * time.Millisecond)
	}
	_ = client2.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !discSeen.Load() {
		time.Sleep(10 * time.Millisecond)
	}
	if !discSeen.Load() {
		t.Fatal("expected onDisconnect observer called on client disconnect")
	}
}
