package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestAbstractCardIREdgeValidation(t *testing.T) {
	var nilCard *extsdk.AbstractCardIR
	if err := nilCard.Validate(); err == nil || !strings.Contains(err.Error(), "nil") {
		t.Fatalf("expected nil card error, got %v", err)
	}

	cases := []struct {
		name string
		card extsdk.AbstractCardIR
		want string
	}{
		{
			name: "missing title",
			card: extsdk.AbstractCardIR{FallbackText: "fallback"},
			want: "title is required",
		},
		{
			name: "missing fallback_text",
			card: extsdk.AbstractCardIR{Title: "Deploy"},
			want: "fallback_text is required",
		},
		{
			name: "action missing id",
			card: extsdk.AbstractCardIR{
				Title:        "Deploy",
				FallbackText: "fallback",
				Actions:      []extsdk.CardAction{{Label: "Go", CallbackToken: "tok"}},
			},
			want: "requires id and label",
		},
		{
			name: "action missing label",
			card: extsdk.AbstractCardIR{
				Title:        "Deploy",
				FallbackText: "fallback",
				Actions:      []extsdk.CardAction{{ID: "go", CallbackToken: "tok"}},
			},
			want: "requires id and label",
		},
		{
			name: "action empty callback token",
			card: extsdk.AbstractCardIR{
				Title:        "Deploy",
				FallbackText: "fallback",
				Actions:      []extsdk.CardAction{{ID: "go", Label: "Go", CallbackToken: ""}},
			},
			want: "between 1 and 32",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := tc.card.Validate()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestDomainEventEdgeValidationAndPatterns(t *testing.T) {
	// RawMessage and []byte passthrough
	evtRaw, err := extsdk.NewDomainEvent("e-raw", extsdk.EventVFSFileUpserted, "src", "org", "sp", "", json.RawMessage(`{"k":1}`))
	if err != nil {
		t.Fatalf("NewDomainEvent(RawMessage) failed: %v", err)
	}
	if string(evtRaw.Data) != `{"k":1}` {
		t.Fatalf("expected raw JSON preserved, got %s", evtRaw.Data)
	}

	evtBytes, err := extsdk.NewDomainEvent("e-bytes", extsdk.EventVFSFileDeleted, "src", "org", "sp", "", []byte(`{"ok":true}`))
	if err != nil {
		t.Fatalf("NewDomainEvent([]byte) failed: %v", err)
	}
	if string(evtBytes.Data) != `{"ok":true}` {
		t.Fatalf("expected byte JSON preserved, got %s", evtBytes.Data)
	}

	// Unmarshalable data
	if _, err := extsdk.NewDomainEvent("e-bad", extsdk.EventVFSFileDeleted, "src", "", "", "", make(chan int)); err == nil || !strings.Contains(err.Error(), "marshal event data") {
		t.Fatalf("expected marshal error, got %v", err)
	}

	// Nil receiver
	var nilEvt *extsdk.DomainEvent
	if err := nilEvt.Validate(); err == nil || !strings.Contains(err.Error(), "nil") {
		t.Fatalf("expected nil event error, got %v", err)
	}

	now := time.Now().UTC()
	valid := func() extsdk.DomainEvent {
		return extsdk.DomainEvent{
			SpecVersion: extsdk.CloudEventsSpecVersion,
			ID:          "evt-1",
			Type:        "vfs.file.upserted",
			Source:      "kernel",
			OccurredAt:  now,
		}
	}

	badEvents := []struct {
		name   string
		mutate func(*extsdk.DomainEvent)
		want   string
	}{
		{"wrong specversion", func(e *extsdk.DomainEvent) { e.SpecVersion = "0.3" }, "specversion"},
		{"empty id", func(e *extsdk.DomainEvent) { e.ID = "   " }, "event id"},
		{"wildcard event type", func(e *extsdk.DomainEvent) { e.Type = "vfs.*" }, "invalid event type"},
		{"invalid uppercase event type", func(e *extsdk.DomainEvent) { e.Type = "VFS.File" }, "invalid event type"},
		{"empty source", func(e *extsdk.DomainEvent) { e.Source = "" }, "event source"},
		{"missing timestamps", func(e *extsdk.DomainEvent) { e.OccurredAt = time.Time{}; e.Time = nil }, "occurred_at"},
		{"zero time pointer", func(e *extsdk.DomainEvent) { z := time.Time{}; e.OccurredAt = time.Time{}; e.Time = &z }, "occurred_at"},
		{"invalid subject_uri", func(e *extsdk.DomainEvent) { e.SubjectURI = "bad://uri" }, "subject_uri"},
		{"invalid json data", func(e *extsdk.DomainEvent) { e.Data = json.RawMessage(`{broken`) }, "valid JSON"},
	}

	for _, tc := range badEvents {
		t.Run(tc.name, func(t *testing.T) {
			e := valid()
			tc.mutate(&e)
			err := e.Validate()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}

	// Time fallback when OccurredAt is zero
	eTimeOnly := valid()
	eTimeOnly.OccurredAt = time.Time{}
	eTimeOnly.Time = &now
	if err := eTimeOnly.Validate(); err != nil {
		t.Fatalf("expected Time-only event to validate, got %v", err)
	}

	// MatchEventPattern cases
	if !extsdk.MatchEventPattern("*", "approval.decided") {
		t.Fatal("expected * to match non-empty event type")
	}
	if extsdk.MatchEventPattern("*", "") {
		t.Fatal("expected * not to match empty event type")
	}
	if !extsdk.MatchEventPattern("approval.decided", "approval.decided") {
		t.Fatal("expected exact match")
	}
	if extsdk.MatchEventPattern("approval.decided", "approval.created") {
		t.Fatal("expected exact mismatch")
	}
	if extsdk.MatchEventPattern("vfs.*", "vfs.") {
		t.Fatal("expected prefix wildcard not to match bare prefix")
	}
}

func TestResourceURIEdgeCases(t *testing.T) {
	u := extsdk.ResourceURI{
		Space:      "eng",
		Provider:   "ext:git-kb",
		Kind:       "code",
		ResourceID: "repo/main.go",
		Anchor:     "L1-L20",
	}
	if u.String() != "fdb://eng/ext:git-kb/code/repo/main.go#L1-L20" {
		t.Fatalf("String() mismatch: %q", u.String())
	}
	formatted, err := u.FormatValidated()
	if err != nil || formatted != u.String() {
		t.Fatalf("FormatValidated() = (%q, %v)", formatted, err)
	}

	// FormatValidated error on invalid struct
	badStructs := []struct {
		name string
		uri  extsdk.ResourceURI
		want string
	}{
		{"invalid space", extsdk.ResourceURI{Space: "BAD", Provider: "vfs", Kind: "file", ResourceID: "a"}, "space"},
		{"double-hyphen provider", extsdk.ResourceURI{Space: "eng", Provider: "ext:git--kb", Kind: "file", ResourceID: "a"}, "provider"},
		{"invalid kind", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "BAD", ResourceID: "a"}, "kind"},
		{"empty resource_id", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: ""}, "resource-id is empty"},
		{"leading slash resource_id", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "/a"}, "leading or trailing"},
		{"trailing slash resource_id", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a/"}, "leading or trailing"},
		{"hash in resource_id", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a#b"}, "contains '#'"},
		{"unsafe char in resource_id", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a?b=1"}, "disallowed character"},
		{"empty path segment", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a//b"}, "empty path segment"},
		{"dot path segment", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a/./b"}, "path traversal"},
		{"hash in anchor", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a", Anchor: "x#y"}, "contains '#'"},
		{"unsafe char in anchor", extsdk.ResourceURI{Space: "eng", Provider: "vfs", Kind: "file", ResourceID: "a", Anchor: "x<y"}, "disallowed character"},
	}

	for _, tc := range badStructs {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.uri.FormatValidated(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}

	// Max length (> 2048 bytes)
	oversized := "fdb://eng/vfs/file/" + strings.Repeat("a", 2050)
	if _, err := extsdk.ParseURI(oversized); err == nil || !strings.Contains(err.Error(), "2048") {
		t.Fatalf("expected oversized URI error, got %v", err)
	}

	// ValidateURIPattern edge cases
	badPatterns := []struct {
		pat  string
		want string
	}{
		{"", "unsafe URI pattern"},
		{"https://a/b/c/d", "must start with"},
		{"fdb://a/b/c/d#", "invalid anchor pattern"},
		{"fdb://a/b/c/d#a#b", "invalid anchor pattern"},
		{"fdb://a/b/c", "expected fdb://"},
		{"fdb://a//c/d", "segment 1 is empty"},
		{"fdb://a/b/c/../secret", "path traversal"},
	}
	for _, tc := range badPatterns {
		if err := extsdk.ValidateURIPattern(tc.pat); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("ValidateURIPattern(%q) = %v, want %q", tc.pat, err, tc.want)
		}
	}

	// MatchPattern error paths and non-matches across every segment
	if _, err := extsdk.MatchPattern("bad-pattern", u.String()); err == nil {
		t.Fatal("expected MatchPattern invalid pattern error")
	}
	if _, err := extsdk.MatchPattern("fdb://*/*/*/*", "bad-uri"); err == nil {
		t.Fatal("expected MatchPattern invalid URI error")
	}
	if _, err := (extsdk.ResourceURI{}).MatchPattern("fdb://*/*/*/*"); err == nil {
		t.Fatal("expected struct MatchPattern invalid URI error")
	}
	if _, err := u.MatchPattern("bad-pattern"); err == nil {
		t.Fatal("expected struct MatchPattern invalid pattern error")
	}

	mismatchPatterns := []string{
		"fdb://other/ext:git-kb/code/*",
		"fdb://eng/vfs/code/*",
		"fdb://eng/ext:git-kb/issue/*",
		"fdb://eng/ext:git-kb/code/other/*",
		"fdb://eng/ext:git-kb/code/*#page=*",
	}
	for _, pat := range mismatchPatterns {
		ok, err := u.MatchPattern(pat)
		if err != nil {
			t.Fatalf("MatchPattern(%q) unexpected error: %v", pat, err)
		}
		if ok {
			t.Fatalf("expected MatchPattern(%q) = false", pat)
		}
	}

	// Trailing wildcard match
	ok, err := u.MatchPattern("fdb://eng/ext:git-kb/code/repo/main.go*")
	if err != nil || !ok {
		t.Fatalf("expected trailing wildcard match, got (%v, %v)", ok, err)
	}
}

func TestManifestV2ComprehensiveValidation(t *testing.T) {
	if _, err := extsdk.ParseManifestV2(nil); err == nil || !strings.Contains(err.Error(), "empty") {
		t.Fatalf("expected empty payload error, got %v", err)
	}
	if _, err := extsdk.ParseManifestV2([]byte(`{not-json`)); err == nil || !strings.Contains(err.Error(), "parse manifest v2 json") {
		t.Fatalf("expected json error, got %v", err)
	}
	if _, err := extsdk.ParseManifestV2([]byte(`{"schemaVersion":"fdbase.ext/v1"}`)); err == nil || !strings.Contains(err.Error(), "schemaVersion") {
		t.Fatalf("expected v1 schemaVersion rejection from ParseManifestV2, got %v", err)
	}

	full := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.all-slots",
		Slug:          "all-slots",
		Version:       "1.0.0-alpha.1+build.2",
		Name:          map[string]string{"en": "All Slots"},
		License:       "MIT",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierContainer,
			Transport:   extsdk.TransportContainer,
			Endpoint:    "https://plugin.example.com/rpc",
			Healthcheck: "/healthz",
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationAppSchema,
			SchemaName:    "app_all_slots",
			MigrationsDir: "./migrations",
		},
		Provides: []string{"ext.all-slots.tool", "ext.all-slots.search"},
		UISlots: []extsdk.UISlotContribution{
			{ID: "p1", Slot: extsdk.UISlotSpaceRightPanel, URIPattern: "fdb://*/ext:all-slots/doc/*", Entry: "./panel.js"},
			{ID: "a1", Slot: extsdk.UISlotSpaceFileAction, URIPattern: "fdb://*/ext:all-slots/doc/*", Title: map[string]string{"en": "Run"}},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"*", "vfs.*"},
			Emits:      []string{"ext.all.ready"},
		},
		Permissions: extsdk.Permissions{
			RequiredRole:  extsdk.RoleFDE,
			Scopes:        []string{"space:read", "ext:all:run"},
			EgressDomains: []string{"*.example.com", "api.github.com"},
		},
	}
	if err := full.Validate(); err != nil {
		t.Fatalf("full manifest should be valid, got: %v", err)
	}

	base := func() extsdk.ManifestV2 {
		return extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.sample",
			Slug:          "sample",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Sample"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierDeclarative, Transport: extsdk.TransportNone},
		}
	}

	cases := []struct {
		name   string
		mutate func(*extsdk.ManifestV2)
		want   string
	}{
		{"invalid id", func(m *extsdk.ManifestV2) { m.ID = "BAD ID" }, "extension id"},
		{"empty name map", func(m *extsdk.ManifestV2) { m.Name = nil }, "at least one locale"},
		{"empty locale key", func(m *extsdk.ManifestV2) { m.Name = map[string]string{"": "x"} }, "empty locale key"},
		{"empty license", func(m *extsdk.ManifestV2) { m.License = "   " }, "license is required"},
		{"declarative invalid transport", func(m *extsdk.ManifestV2) { m.Runtime.Transport = extsdk.TransportReverseWS }, "declarative tier"},
		{"in_process invalid transport", func(m *extsdk.ManifestV2) {
			m.Runtime = extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportUnixSocket}
		}, "in_process tier must use builtin"},
		{"container invalid transport", func(m *extsdk.ManifestV2) {
			m.Runtime = extsdk.RuntimeSpec{Tier: extsdk.TierContainer, Transport: extsdk.TransportUnixSocket}
		}, "container tier"},
		{"unknown tier", func(m *extsdk.ManifestV2) { m.Runtime.Tier = "wasm" }, "invalid runtime tier"},
		{"endpoint missing scheme", func(m *extsdk.ManifestV2) { m.Runtime.Endpoint = "/relative/no-scheme" }, "invalid runtime endpoint"},
		{"endpoint unsupported scheme", func(m *extsdk.ManifestV2) { m.Runtime.Endpoint = "ftp://example.com" }, "unsupported runtime endpoint scheme"},
		{"healthcheck no leading slash", func(m *extsdk.ManifestV2) { m.Runtime.Healthcheck = "healthz" }, "must start with '/'"},
		{"invalid pgIsolation", func(m *extsdk.ManifestV2) { m.Storage = &extsdk.StorageSpec{PGIsolation: "magic"} }, "pgIsolation"},
		{"invalid schemaName", func(m *extsdk.ManifestV2) {
			m.Storage = &extsdk.StorageSpec{PGIsolation: extsdk.IsolationModuleNamespace, SchemaName: "BAD-SCHEMA"}
		}, "schemaName"},
		{"migrationsDir traversal", func(m *extsdk.ManifestV2) {
			m.Storage = &extsdk.StorageSpec{PGIsolation: extsdk.IsolationNone, MigrationsDir: "../evil"}
		}, "path traversal"},
		{"events invalid subscribe", func(m *extsdk.ManifestV2) {
			m.Events = &extsdk.EventHooks{Subscribes: []string{"BAD EVENT"}}
		}, "events.subscribes[0]"},
		{"permissions invalid scope", func(m *extsdk.ManifestV2) {
			m.Permissions.Scopes = []string{"not-a-scope"}
		}, "permissions.scopes[0]"},
		{"egress double wildcard", func(m *extsdk.ManifestV2) {
			m.Permissions.EgressDomains = []string{"*.*.example.com"}
		}, "egressDomains[0]"},
		{"egress single label", func(m *extsdk.ManifestV2) {
			m.Permissions.EgressDomains = []string{"localhost"}
		}, "egressDomains[0]"},
		{"egress invalid label", func(m *extsdk.ManifestV2) {
			m.Permissions.EgressDomains = []string{"-bad.example.com"}
		}, "egressDomains[0]"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := base()
			tc.mutate(&m)
			err := m.Validate()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}
}

func TestV2EdgeCasesPrincipalToolSpecUISlotAndPatch(t *testing.T) {
	// Principal roleRank & HasMinRole & HasScope & HasAllScopes
	roles := []string{extsdk.RoleViewer, extsdk.RoleMember, extsdk.RoleFDE, extsdk.RoleAdmin, extsdk.RoleOwner}
	for i, r := range roles {
		p := extsdk.Principal{UserID: "u", Role: r}
		if !p.HasMinRole("") {
			t.Fatalf("role %q should satisfy empty minRole", r)
		}
		for j, min := range roles {
			got := p.HasMinRole(min)
			want := i >= j
			if got != want {
				t.Fatalf("Principal(role=%q).HasMinRole(%q) = %v, want %v", r, min, got, want)
			}
		}
	}
	unknownPrincipal := extsdk.Principal{UserID: "u", Role: "guest"}
	if unknownPrincipal.HasMinRole(extsdk.RoleViewer) {
		t.Fatal("unknown role must not satisfy viewer minRole")
	}

	pStar := extsdk.Principal{UserID: "u", Scopes: []string{"*"}}
	if !pStar.HasScope("") || !pStar.HasScope("anything:here") {
		t.Fatal("wildcard principal should satisfy any scope")
	}
	pScoped := extsdk.Principal{UserID: "u", Scopes: []string{"kb:read", "git:*"}}
	if !pScoped.HasAllScopes([]string{"kb:read", "git:pull"}) {
		t.Fatal("expected HasAllScopes to return true")
	}
	if pScoped.HasAllScopes([]string{"kb:read", "tables:write"}) {
		t.Fatal("expected HasAllScopes to return false when one scope is missing")
	}

	// ParseManifestV2 error paths
	if _, err := extsdk.ParseManifestV2(nil); err == nil || !strings.Contains(err.Error(), "empty") {
		t.Fatalf("expected empty v2 payload error, got %v", err)
	}
	if _, err := extsdk.ParseManifestV2([]byte(`{bad`)); err == nil || !strings.Contains(err.Error(), "parse manifest v2 json") {
		t.Fatalf("expected json parse error, got %v", err)
	}
	if _, err := extsdk.ParseManifestV2([]byte(`{"schemaVersion":"wrong"}`)); err == nil || !strings.Contains(err.Error(), "schemaVersion") {
		t.Fatalf("expected v2 validation error, got %v", err)
	}

	// Nil receivers for ManifestV2 helpers
	var nilV2 *extsdk.ManifestV2
	if err := nilV2.Validate(); err == nil || !strings.Contains(err.Error(), "nil") {
		t.Fatalf("expected nil v2 error, got %v", err)
	}
	if nilV2.RequiresPGCapability("pg.extension:vector") {
		t.Fatal("nil v2 should return false for RequiresPGCapability")
	}

	// Additional ManifestV2.Validate failure branches
	baseV2 := func() extsdk.ManifestV2 {
		return extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.ext-x",
			Slug:          "ext-x",
			Version:       "2.0.0",
			Name:          map[string]string{"en": "X"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		}
	}
	v2Cases := []struct {
		name   string
		mutate func(*extsdk.ManifestV2)
		want   string
	}{
		{"invalid id", func(m *extsdk.ManifestV2) { m.ID = "BAD" }, "extension id"},
		{"invalid slug", func(m *extsdk.ManifestV2) { m.Slug = "bad--slug" }, "slug"},
		{"invalid semver", func(m *extsdk.ManifestV2) { m.Version = "not-semver" }, "semver"},
		{"invalid name", func(m *extsdk.ManifestV2) { m.Name = nil }, "name"},
		{"empty license", func(m *extsdk.ManifestV2) { m.License = "" }, "license"},
		{"invalid runtime", func(m *extsdk.ManifestV2) { m.Runtime.Tier = "invalid" }, "runtime tier"},
		{"invalid storage", func(m *extsdk.ManifestV2) { m.Storage = &extsdk.StorageSpec{PGIsolation: "bad"} }, "pgIsolation"},
		{"invalid events", func(m *extsdk.ManifestV2) { m.Events = &extsdk.EventHooks{Emits: []string{"bad.*"}} }, "concrete event type"},
		{"invalid permissions", func(m *extsdk.ManifestV2) { m.Permissions.RequiredRole = "root" }, "requiredRole"},
		{"invalid provides token", func(m *extsdk.ManifestV2) { m.Provides = []string{"BAD"} }, "provides[0]"},
		{"invalid requires token", func(m *extsdk.ManifestV2) { m.Requires = []string{"BAD"} }, "requires[0]"},
		{"invalid optionalRequires token", func(m *extsdk.ManifestV2) { m.OptionalRequires = []string{"BAD"} }, "optionalRequires[0]"},
	}
	for _, tc := range v2Cases {
		t.Run("v2/"+tc.name, func(t *testing.T) {
			m := baseV2()
			tc.mutate(&m)
			err := m.Validate()
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}

	// ToolSpec.Validate
	if err := (extsdk.ToolSpec{}).Validate(); err == nil || !strings.Contains(err.Error(), "name is required") {
		t.Fatalf("expected tool name required error, got %v", err)
	}
	if err := (extsdk.ToolSpec{Name: "t", RiskLevel: "L9"}).Validate(); err == nil || !strings.Contains(err.Error(), "risk_level") {
		t.Fatalf("expected invalid risk_level error, got %v", err)
	}
	for _, rl := range []extsdk.RiskLevel{"", extsdk.RiskL0, extsdk.RiskL1, extsdk.RiskL2, extsdk.RiskL3} {
		if err := (extsdk.ToolSpec{Name: "t", RiskLevel: rl}).Validate(); err != nil {
			t.Fatalf("expected risk level %q to be valid, got %v", rl, err)
		}
	}

	// UISlotContribution.Validate
	uiCases := []struct {
		name string
		slot extsdk.UISlotContribution
		want string
	}{
		{"empty id", extsdk.UISlotContribution{Slot: extsdk.UISlotNavWorkspace}, "id is required"},
		{"empty slot", extsdk.UISlotContribution{ID: "x"}, "target is required"},
		{"non-standard slot", extsdk.UISlotContribution{ID: "x", Slot: "space.sourceTree"}, "12 canonical"},
		{"bad uri_pattern", extsdk.UISlotContribution{ID: "x", Slot: extsdk.UISlotSpacePreviewTab, URIPattern: "http://bad"}, "uri_pattern"},
		{"bad required_role", extsdk.UISlotContribution{ID: "x", Slot: extsdk.UISlotSpacePreviewTab, RequiredRole: "boss"}, "required_role"},
	}
	for _, tc := range uiCases {
		t.Run("uislot/"+tc.name, func(t *testing.T) {
			if err := tc.slot.Validate(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %v", tc.want, err)
			}
		})
	}

	// PatchConfig.Validate & ResolveEffectivePlugins defaults
	if err := (extsdk.PatchConfig{Enable: []string{"BAD_SLUG"}}).Validate(); err == nil || !strings.Contains(err.Error(), "patch.enable[0]") {
		t.Fatalf("expected invalid enable slug error, got %v", err)
	}
	if err := (extsdk.PatchConfig{Disable: []string{"BAD_SLUG"}}).Validate(); err == nil || !strings.Contains(err.Error(), "patch.disable[0]") {
		t.Fatalf("expected invalid disable slug error, got %v", err)
	}
	defaultPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{})
	if err != nil {
		t.Fatalf("default ResolveEffectivePlugins failed: %v", err)
	}
	if len(defaultPlugins) != 9 {
		t.Fatalf("expected 9 default fde plugins, got %v", defaultPlugins)
	}
}
