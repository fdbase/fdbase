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
			mutate: func(m *extsdk.ManifestV2) { m.SchemaVersion = "fdbase.ext/v1" },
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
	want := []string{"ext-channels", "ext-conversations", "ext-git", "ext-ontology", "ext-projects", "ext-tables", "ext-vfs"}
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

func TestPrincipalContextHelpers(t *testing.T) {
	if _, ok := extsdk.PrincipalFromContext(nil); ok {
		t.Fatal("expected false for nil context")
	}
	if _, ok := extsdk.PrincipalFromContext(t.Context()); ok {
		t.Fatal("expected false for empty context")
	}
	want := extsdk.Principal{
		UserID:     "u-42",
		OrgID:      "org-1",
		Role:       extsdk.RoleMember,
		SpaceSlug:  "sales-dept",
		Scopes:     []string{"space:read"},
		SpaceRoles: map[string]string{"sales-dept": "write"},
	}
	ctx := extsdk.WithPrincipal(t.Context(), want)
	got, ok := extsdk.PrincipalFromContext(ctx)
	if !ok {
		t.Fatal("expected principal in context")
	}
	if got.UserID != want.UserID || got.Role != want.Role || got.SpaceSlug != want.SpaceSlug || got.SpaceRoles["sales-dept"] != "write" {
		t.Fatalf("unexpected principal round-trip: %+v", got)
	}
}

func TestPreviewTabSlotPropsValidation(t *testing.T) {
	validSlot := extsdk.UISlotContribution{
		ID:    "generic-doc-preview",
		Slot:  extsdk.UISlotSpacePreviewTab,
		Title: map[string]string{"en": "Document Preview", "zh-CN": "文档预览"},
		Props: map[string]any{
			"file_match": map[string]any{
				"extensions": []string{".pdf", ".bin"},
				"mime_types": []string{"application/pdf"},
				"max_bytes":  int64(50 << 20),
			},
			"default_for_binary": true,
			"render_mode":        extsdk.PreviewRenderModeStreamPDF,
			"modes":              []string{extsdk.PreviewModeView},
			"platforms":          []string{extsdk.PlatformWeb, extsdk.PlatformDesktop, extsdk.PlatformMobile},
			"mobile_fallback": map[string]any{
				"mode":            "summary_card",
				"title_zh":        "文档预览",
				"title_en":        "Document Preview",
				"hint_zh":         "请在桌面或 Web 端查看",
				"hint_en":         "Open on Web or Desktop",
				"action_label_zh": "在浏览器中打开",
				"action_label_en": "Open in browser",
			},
			"session_endpoint": "/api/v1/ext/routes/ext-preview/session",
		},
	}
	if err := validSlot.Validate(); err != nil {
		t.Fatalf("expected valid space.previewTab slot, got %v", err)
	}

	invalidCases := []struct {
		name  string
		props map[string]any
	}{
		{"bad_render_mode", map[string]any{"render_mode": "raw_html"}},
		{"bad_mode", map[string]any{"modes": []string{"view", "delete"}}},
		{"bad_platform", map[string]any{"platforms": []string{"web", "watchos"}}},
		{"negative_max_bytes", map[string]any{"file_match": map[string]any{"max_bytes": -1}}},
		{"external_session_endpoint", map[string]any{"session_endpoint": "https://evil.example/session"}},
		{"protocol_relative_session_endpoint", map[string]any{"session_endpoint": "//evil.example/session"}},
		{"traversal_session_endpoint", map[string]any{"session_endpoint": "/api/v1/ext/routes/../secret"}},
		{"javascript_session_endpoint", map[string]any{"session_endpoint": "javascript:alert(1)"}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			slot := validSlot
			slot.Props = tc.props
			if err := slot.Validate(); err == nil {
				t.Fatalf("expected validation error for %s, got nil", tc.name)
			}
		})
	}
}

func TestValidateToneIREndpoint(t *testing.T) {
	validCases := []struct {
		slug string
		raw  string
		want string
	}{
		{"ext-pm", "/api/v1/ext/routes/ext-pm/mobile/summary", "/api/v1/ext/routes/ext-pm/mobile/summary"},
		{"ext-pm", "  /api/v1/ext/routes/ext-pm/mobile/milestones?limit=10  ", "/api/v1/ext/routes/ext-pm/mobile/milestones?limit=10"},
		{"workspace-calendar", "/api/v1/ext/routes/workspace-calendar/mobile/summary", "/api/v1/ext/routes/workspace-calendar/mobile/summary"},
		{"a", "/api/v1/ext/routes/a/s", "/api/v1/ext/routes/a/s"},
	}
	for _, tc := range validCases {
		got, ok := extsdk.ValidateToneIREndpoint(tc.raw, tc.slug)
		if !ok || got != tc.want {
			t.Fatalf("ValidateToneIREndpoint(%q, %q) = (%q, %v), want (%q, true)", tc.raw, tc.slug, got, ok, tc.want)
		}
	}

	invalidCases := []struct {
		name string
		slug string
		raw  string
	}{
		{"empty_path", "ext-pm", ""},
		{"empty_slug", "", "/api/v1/ext/routes/ext-pm/mobile/summary"},
		{"invalid_slug", "../evil", "/api/v1/ext/routes/../evil/mobile/summary"},
		{"cross_plugin", "ext-pm", "/api/v1/ext/routes/workspace-calendar/mobile/summary"},
		{"sibling_prefix_spoof", "ext-pm", "/api/v1/ext/routes/ext-pm-admin/mobile/summary"},
		{"missing_subpath", "ext-pm", "/api/v1/ext/routes/ext-pm/"},
		{"missing_trailing_slash", "ext-pm", "/api/v1/ext/routes/ext-pm"},
		{"wrong_base_path", "ext-pm", "/api/v1/spaces/org-all/files"},
		{"https_ssrf", "ext-pm", "https://evil.example/api/v1/ext/routes/ext-pm/mobile/summary"},
		{"http_metadata_ssrf", "ext-pm", "http://169.254.169.254/latest/meta-data"},
		{"javascript_scheme", "ext-pm", "javascript:alert(1)"},
		{"protocol_relative", "ext-pm", "//evil.example/api/v1/ext/routes/ext-pm/mobile/summary"},
		{"double_slash_in_path", "ext-pm", "/api/v1/ext/routes/ext-pm//mobile/summary"},
		{"dotdot_traversal", "ext-pm", "/api/v1/ext/routes/ext-pm/../other/secret"},
		{"dot_segment", "ext-pm", "/api/v1/ext/routes/ext-pm/./mobile/summary"},
		{"percent_encoded_dotdot", "ext-pm", "/api/v1/ext/routes/ext-pm/%2e%2e/other/secret"},
		{"percent_encoded_slash", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile%2f..%2fsecret"},
		{"percent_encoded_null", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile%00summary"},
		{"percent_encoded_backslash", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile%5csummary"},
		{"backslash", "ext-pm", `/api/v1/ext/routes/ext-pm/mobile\summary`},
		{"newline_control", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile\nsummary"},
		{"space_in_path", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile summary"},
		{"fragment", "ext-pm", "/api/v1/ext/routes/ext-pm/mobile/summary#frag"},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := extsdk.ValidateToneIREndpoint(tc.raw, tc.slug); ok {
				t.Fatalf("expected ValidateToneIREndpoint(%q, %q) to reject, got (%q, true)", tc.raw, tc.slug, got)
			}
		})
	}
}

func TestValidateMobileFallbackAndManifestV2MobileProps(t *testing.T) {
	for _, mode := range []string{"tone_ir", "tone_ir_compact", "summary_card", "link", "hidden", "hide", "SUMMARY_CARD", "TONE_IR_COMPACT"} {
		if _, ok := extsdk.ValidateMobileFallback(mode); !ok {
			t.Fatalf("expected mobile_fallback %q to be valid", mode)
		}
	}
	if _, ok := extsdk.ValidateMobileFallback(map[string]any{
		"mode":             "tone_ir",
		"tone_ir_endpoint": "/api/v1/ext/routes/ext-doc/mobile/summary",
		"title_zh":         "摘要",
	}); !ok {
		t.Fatal("expected structured tone_ir mobile_fallback object to be valid")
	}
	if _, ok := extsdk.ValidateMobileFallback(map[string]any{"mode": "tone_ir_compact", "title_zh": "精简视图"}); !ok {
		t.Fatal("expected structured tone_ir_compact mobile_fallback object to be valid")
	}
	for _, bad := range []any{"webview", "raw_html", "", 123, map[string]any{"mode": "eval"}, map[string]any{"mode": "summary_card", "title_zh": 99}} {
		if _, ok := extsdk.ValidateMobileFallback(bad); ok {
			t.Fatalf("expected mobile_fallback %#v to be rejected", bad)
		}
	}

	if got := extsdk.DeriveSlotRenderTier("", "iframe", "", "/apps/ext-pm/index.html"); got != extsdk.RenderTierL2Iframe {
		t.Fatalf("DeriveSlotRenderTier(iframe) = %q, want l2_iframe", got)
	}
	if got := extsdk.DeriveSlotRenderTier("", "", "", "/apps/workspace-calendar/index.html"); got != extsdk.RenderTierL2Iframe {
		t.Fatalf("DeriveSlotRenderTier(/apps/) = %q, want l2_iframe", got)
	}
	if got := extsdk.DeriveSlotRenderTier("", "", extsdk.RenderModeSandboxedIframe, ""); got != extsdk.RenderTierL2Iframe {
		t.Fatalf("DeriveSlotRenderTier(sandboxed_iframe) = %q, want l2_iframe", got)
	}
	if got := extsdk.DeriveSlotRenderTier("", "", extsdk.RenderModeTrustedESM, ""); got != extsdk.RenderTierTrustedESM {
		t.Fatalf("DeriveSlotRenderTier(trusted_esm) = %q, want %s", got, extsdk.RenderTierTrustedESM)
	}
	if got := extsdk.DeriveSlotRenderTier("", "", extsdk.RenderModeToneIR, ""); got != extsdk.RenderTierL1Block {
		t.Fatalf("DeriveSlotRenderTier(tone_ir) = %q, want l1_block", got)
	}
	if got := extsdk.DeriveSlotRenderTier("l1_block", "", "", ""); got != "l1_block" {
		t.Fatalf("DeriveSlotRenderTier(explicit) = %q, want l1_block", got)
	}

	validManifest := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.ext-pm",
		Slug:          "ext-pm",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "PM"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:    "pm-workspace",
				Slot:  extsdk.UISlotViewRoute,
				Entry: "/apps/ext-pm/index.html",
				Props: map[string]any{
					"render_mode":      "iframe",
					"mobile_fallback":  "summary_card",
					"tone_ir_endpoint": "/api/v1/ext/routes/ext-pm/mobile/summary",
				},
			},
		},
	}
	if err := validManifest.Validate(); err != nil {
		t.Fatalf("expected valid mobile plugin manifest, got %v", err)
	}

	crossPluginManifest := validManifest
	crossPluginManifest.UISlots = []extsdk.UISlotContribution{
		{
			ID:    "pm-workspace",
			Slot:  extsdk.UISlotViewRoute,
			Entry: "/apps/ext-pm/index.html",
			Props: map[string]any{
				"tone_ir_endpoint": "/api/v1/ext/routes/other-plugin/mobile/summary",
			},
		},
	}
	if err := crossPluginManifest.Validate(); err == nil {
		t.Fatal("expected ManifestV2.Validate to reject cross-plugin tone_ir_endpoint")
	}

	badFallbackManifest := validManifest
	badFallbackManifest.UISlots = []extsdk.UISlotContribution{
		{
			ID:    "pm-workspace",
			Slot:  extsdk.UISlotViewRoute,
			Entry: "/apps/ext-pm/index.html",
			Props: map[string]any{
				"mobile_fallback": "webview",
			},
		},
	}
	if err := badFallbackManifest.Validate(); err == nil {
		t.Fatal("expected ManifestV2.Validate to reject non-allowlisted mobile_fallback")
	}
}
