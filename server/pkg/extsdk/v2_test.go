package extsdk_test

import (
	"errors"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestManifestV2ParseAndValidate(t *testing.T) {
	raw := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "fdbase.ext-rag-pgvector",
	  "slug": "ext-rag-pgvector",
	  "version": "2.0.0",
	  "name": { "en": "PGVector Semantic RAG", "zh-CN": "向量语义检索插件" },
	  "license": "Apache-2.0",
	  "runtime": { "tier": "in_process", "transport": "builtin" },
	  "storage": { "pgIsolation": "module_namespace", "schemaName": "ext_rag" },
	  "provides": ["fdb.search.provider", "fdb.tool.provider"],
	  "requires": ["fdb.resource.resolver"],
	  "optionalRequires": ["fdb.text.projector"],
	  "declaredScopes": ["rag:read", "rag:reindex"],
	  "pgCapabilities": ["pg.extension:vector"],
	  "events": {
	    "subscribes": ["resource.upserted", "resource.deleted", "refinery.artifact.ready"],
	    "emits": ["ext.rag.indexed"]
	  },
	  "uiSlots": [
	    {
	      "id": "chunks-preview",
	      "slot": "space.previewTab",
	      "title": { "en": "Chunks", "zh-CN": "语义分块" },
	      "uri_pattern": "fdb://*/vfs/file/*",
	      "required_role": "member"
	    }
	  ]
	}`)

	m, err := extsdk.ParseManifestV2(raw)
	if err != nil {
		t.Fatalf("ParseManifestV2 failed: %v", err)
	}
	if !m.RequiresPGCapability("pg.extension:vector") {
		t.Fatal("expected RequiresPGCapability(pg.extension:vector) = true")
	}
	if m.RequiresPGCapability("pg.extension:pg_trgm") {
		t.Fatal("expected RequiresPGCapability(pg.extension:pg_trgm) = false")
	}

	v1 := m.ToManifestV1()
	if err := v1.Validate(); err != nil {
		t.Fatalf("ToManifestV1().Validate() failed: %v", err)
	}
	roundtrip := extsdk.FromManifestV1(v1)
	if err := roundtrip.Validate(); err != nil {
		t.Fatalf("FromManifestV1().Validate() failed: %v", err)
	}
}

func TestManifestV2ValidationErrors(t *testing.T) {
	base := func() extsdk.ManifestV2 {
		return extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.ext-sample",
			Slug:          "ext-sample",
			Version:       "2.0.0",
			Name:          map[string]string{"en": "Sample"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		}
	}

	cases := []struct {
		name   string
		mutate func(*extsdk.ManifestV2)
		want   string
	}{
		{
			name:   "wrong schema version",
			mutate: func(m *extsdk.ManifestV2) { m.SchemaVersion = extsdk.SchemaVersionV1 },
			want:   "schemaVersion",
		},
		{
			name:   "self dependency",
			mutate: func(m *extsdk.ManifestV2) { m.Provides = []string{"fdb.a"}; m.Requires = []string{"fdb.a"} },
			want:   "self-dependency",
		},
		{
			name:   "duplicate provide",
			mutate: func(m *extsdk.ManifestV2) { m.Provides = []string{"fdb.a", "fdb.a"} },
			want:   "duplicates capability",
		},
		{
			name:   "invalid pg capability",
			mutate: func(m *extsdk.ManifestV2) { m.PGCapabilities = []string{"vector"} },
			want:   "pgCapabilities",
		},
		{
			name:   "invalid declared scope",
			mutate: func(m *extsdk.ManifestV2) { m.DeclaredScopes = []string{"BAD SCOPE"} },
			want:   "declaredScopes",
		},
		{
			name: "invalid ui slot path traversal",
			mutate: func(m *extsdk.ManifestV2) {
				m.UISlots = []extsdk.UISlotContribution{{ID: "x", Slot: "nav.workspace", Entry: "../evil.js"}}
			},
			want: "path traversal",
		},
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

func TestProfileAndPatchResolution(t *testing.T) {
	minPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: extsdk.ProfileMinimal})
	if err != nil {
		t.Fatalf("minimal resolve failed: %v", err)
	}
	if len(minPlugins) != 0 {
		t.Fatalf("expected 0 plugins for minimal profile, got %v", minPlugins)
	}

	wsPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{
		Profile: extsdk.ProfileWorkspace,
		Enable:  []string{"ext-git", "ext-meetings"},
		Disable: []string{"ext-collab", "ext-meetings"},
	})
	if err != nil {
		t.Fatalf("workspace resolve failed: %v", err)
	}
	want := []string{"ext-channels", "ext-conversations", "ext-git", "ext-ontology", "ext-projects", "ext-samples", "ext-tables", "ext-vfs"}
	if strings.Join(wsPlugins, ",") != strings.Join(want, ",") {
		t.Fatalf("resolved plugins = %v, want %v", wsPlugins, want)
	}

	entPlugins, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: extsdk.ProfileEnterprise})
	if err != nil || len(entPlugins) < 10 {
		t.Fatalf("expected enterprise plugins >= 10, got %v err=%v", entPlugins, err)
	}

	if _, err := extsdk.ResolveEffectivePlugins(extsdk.PatchConfig{Profile: "unknown"}); err == nil {
		t.Fatal("expected unknown profile error")
	}
}

func TestPrincipalRoleAndScopeChecks(t *testing.T) {
	p := extsdk.Principal{
		UserID: "u1",
		Role:   extsdk.RoleAdmin,
		Scopes: []string{"space:read", "git:*"},
	}
	if !p.HasMinRole(extsdk.RoleMember) || !p.HasMinRole(extsdk.RoleAdmin) || p.HasMinRole(extsdk.RoleOwner) {
		t.Fatal("unexpected HasMinRole behavior")
	}
	if !p.HasScope("space:read") || !p.HasScope("git:pull") || p.HasScope("tables:write") {
		t.Fatal("unexpected HasScope behavior")
	}
}

func TestTrustedESMManifestV2AndHostSDKRange(t *testing.T) {
	validJSON := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "fdbase.plugin-tables-pro",
	  "slug": "plugin-tables-pro",
	  "version": "1.0.0",
	  "name": { "en": "Tables Pro" },
	  "license": "Apache-2.0",
	  "runtime": { "tier": "declarative", "transport": "none" },
	  "ui": {
	    "renderMode": "trusted_esm",
	    "hostSdkRange": ">=1.0.0 <2.0.0",
	    "entry": "/api/v1/ext/trusted-esm/plugin-tables-pro/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/entry.mjs"
	  }
	}`)
	m, err := extsdk.ParseManifestV2(validJSON)
	if err != nil {
		t.Fatalf("ParseManifestV2 trusted_esm failed: %v", err)
	}
	if !m.UsesTrustedESM() {
		t.Fatal("expected UsesTrustedESM() = true")
	}
	if m.EffectiveHostSDKRange() != ">=1.0.0 <2.0.0" {
		t.Fatalf("EffectiveHostSDKRange() = %q", m.EffectiveHostSDKRange())
	}

	// Missing hostSdkRange on trusted_esm MUST fail validation.
	missingRange := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "fdbase.plugin-tables-pro",
	  "slug": "plugin-tables-pro",
	  "version": "1.0.0",
	  "name": { "en": "Tables Pro" },
	  "license": "Apache-2.0",
	  "runtime": { "tier": "declarative", "transport": "none" },
	  "ui": { "renderMode": "trusted_esm" }
	}`)
	if _, err := extsdk.ParseManifestV2(missingRange); err == nil || !strings.Contains(err.Error(), "hostSdkRange") {
		t.Fatalf("expected missing hostSdkRange error, got %v", err)
	}

	// External origin entry URL on trusted_esm MUST fail validation.
	externalEntry := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "fdbase.plugin-tables-pro",
	  "slug": "plugin-tables-pro",
	  "version": "1.0.0",
	  "name": { "en": "Tables Pro" },
	  "license": "Apache-2.0",
	  "runtime": { "tier": "declarative", "transport": "none" },
	  "ui": {
	    "renderMode": "trusted_esm",
	    "hostSdkRange": ">=1.0.0 <2.0.0",
	    "entry": "https://evil.example/bundle.mjs"
	  }
	}`)
	if _, err := extsdk.ParseManifestV2(externalEntry); err == nil {
		t.Fatal("expected external https entry URL on trusted_esm to be rejected")
	}

	// HostSDKRange SemVer range checks.
	if err := extsdk.ValidateHostSDKRange("1.0.0", ">=1.0.0 <2.0.0"); err != nil {
		t.Fatalf("expected 1.0.0 to satisfy >=1.0.0 <2.0.0: %v", err)
	}
	if err := extsdk.ValidateHostSDKRange("1.5.2", "^1.0.0"); err != nil {
		t.Fatalf("expected 1.5.2 to satisfy ^1.0.0: %v", err)
	}
	if err := extsdk.ValidateHostSDKRange("1.2.9", "~1.2.0"); err != nil {
		t.Fatalf("expected 1.2.9 to satisfy ~1.2.0: %v", err)
	}
	if err := extsdk.ValidateHostSDKRange("2.1.0", ">=1.0.0 <1.5.0 || >=2.0.0 <3.0.0"); err != nil {
		t.Fatalf("expected 2.1.0 to satisfy OR range: %v", err)
	}

	err = extsdk.ValidateHostSDKRange("2.0.0", ">=1.0.0 <2.0.0")
	if !errors.Is(err, extsdk.ErrIncompatibleHostSDK) {
		t.Fatalf("expected ErrIncompatibleHostSDK, got %v", err)
	}
	var incompat *extsdk.HostSDKIncompatibleError
	if !errors.As(err, &incompat) || incompat.HostVersion != "2.0.0" {
		t.Fatalf("expected structured *HostSDKIncompatibleError, got %#v", err)
	}
}
