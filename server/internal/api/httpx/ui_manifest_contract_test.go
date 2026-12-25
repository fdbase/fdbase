package httpx

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestUIManifestContract_All12StandardSlotsAndFailClosedRejection(t *testing.T) {
	standard := StandardUISlots()
	if len(standard) != 12 {
		t.Fatalf("expected exactly 12 standard UI slots, got %d: %v", len(standard), standard)
	}

	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	// Non-standard / injected slots MUST be rejected fail-closed at registration time via extsdk.UISlotContribution.Validate().
	if err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-evil-slots",
		slots: []extsdk.UISlotContribution{
			{ID: "evil-unknown", Slot: "shell.adminOverride", Title: map[string]string{"en": "Evil"}},
			{ID: "evil-custom", Slot: "custom.injected", Title: map[string]string{"en": "Injected"}},
			{ID: "evil-drift", Slot: "space.sourceTree", Title: map[string]string{"en": "Drift"}},
		},
	}); err != nil {
		t.Fatalf("register evil plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-evil-slots"); err == nil {
		t.Fatal("expected ActivatePlugin to fail-closed for non-standard UI slots")
	}

	// Retired legacy alias "sidebar.nav" must also fail-closed during plugin activation.
	if err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-legacy-sidebar",
		slots: []extsdk.UISlotContribution{
			{ID: "legacy-alias", Slot: "sidebar.nav", Title: map[string]string{"en": "Legacy Nav"}},
		},
	}); err != nil {
		t.Fatalf("register legacy sidebar plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-legacy-sidebar"); err == nil {
		t.Fatal("expected ActivatePlugin to fail-closed for retired legacy slot sidebar.nav")
	}
	if _, ok := resolveManifestSlotName("sidebar.nav", false); ok {
		t.Fatal("resolveManifestSlotName(sidebar.nav, false) must return false")
	}
	if _, ok := resolveManifestSlotName("sidebar.nav", true); ok {
		t.Fatal("resolveManifestSlotName(sidebar.nav, true) must return false")
	}

	// Register all 12 standard slots.
	slots := make([]extsdk.UISlotContribution, 0, 12)
	for i, s := range standard {
		slots = append(slots, extsdk.UISlotContribution{
			ID:    "std-" + s,
			Slot:  s,
			Title: map[string]string{"en": "Slot " + s, "zh-CN": "槽位 " + s},
			Order: i + 1,
		})
	}

	if err := c.Register(&fakeUnsafeUIPlugin{slug: "ext-12-slots", slots: slots}); err != nil {
		t.Fatalf("register plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-12-slots"); err != nil {
		t.Fatalf("activate plugin: %v", err)
	}

	// 1. Default mode: admits ONLY the exact 12 standard slots.
	defaultMan := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if len(defaultMan.Slots) != 12 {
		t.Fatalf("expected exactly 12 standard slots, got %d: %+v", len(defaultMan.Slots), defaultMan.Slots)
	}
	for _, s := range defaultMan.Slots {
		if !IsStandardUISlot(s.Slot) {
			t.Fatalf("non-standard slot leaked into manifest: %+v", s)
		}
		if s.ID == "evil-unknown" || s.ID == "evil-custom" || s.ID == "legacy-alias" {
			t.Fatalf("non-standard/retired slot was not rejected fail-closed: %+v", s)
		}
	}

	// 2. StrictSlots mode: admits ONLY the exact 12 standard slots.
	strictMan := BuildUIManifest(ctx, UIManifestOptions{
		Profile:     "enterprise",
		Container:   c,
		Principal:   extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
		StrictSlots: true,
	})
	if len(strictMan.Slots) != 12 {
		t.Fatalf("expected exactly 12 standard slots in StrictSlots mode, got %d", len(strictMan.Slots))
	}
	seen := make(map[string]bool, 12)
	for _, s := range strictMan.Slots {
		seen[s.Slot] = true
	}
	for _, want := range standard {
		if !seen[want] {
			t.Errorf("standard slot %q missing from strict UIManifest", want)
		}
	}
	if IsStandardUISlot("sidebar.nav") || IsStandardUISlot("unknown.slot") || IsStandardUISlot("") {
		t.Fatal("IsStandardUISlot must return false for non-12 slots")
	}
}

func TestUIManifestContract_L1ToneIRValidationAndFailClosedDrop(t *testing.T) {
	// 1. Valid tone.blocks/v1 tree document & flat blocks document
	validTree := []byte(`{
		"schema_version": "tone.blocks/v1",
		"root": {
			"id": "root-1",
			"type": "AppPage",
			"children": [
				{"id": "f1", "type": "FilterBarBlock", "binding": {"filter_fields": ["fld_stage"]}},
				{"id": "k1", "type": "MetricStrip", "binding": {"metrics": [{"field_key": "fld_total_usd"}]}},
				{"id": "g1", "type": "DataGridBlock", "binding": {"columns": [{"field_key": "fld_quote_no"}]}},
				{"id": "a1", "type": "ApprovalActionCard", "action": {"context_fields": ["fld_margin_pct"]}}
			]
		}
	}`)
	if err := ValidateToneIRDocument(validTree); err != nil {
		t.Fatalf("valid tree Tone IR rejected: %v", err)
	}

	validFlat := []byte(`{"schemaVersion":"1.0","blocks":[{"type":"MetricStrip","title":"KPIs"},{"type":"DataGridBlock"},{"type":"ApprovalActionCard"}]}`)
	if err := ValidateToneIRDocument(validFlat); err != nil {
		t.Fatalf("valid flat Tone IR rejected: %v", err)
	}

	// 2. Malformed / disallowed / XSS-tainted Tone IR documents MUST fail closed
	badDocs := []struct {
		name string
		raw  string
	}{
		{"invalid_json", "{bad"},
		{"empty_object", `{}`},
		{"bad_schema_version", `{"schema_version":"tone.blocks/v9","root":{"type":"AppPage"}}`},
		{"non_object_root", `{"root":123}`},
		{"empty_blocks", `{"blocks":[]}`},
		{"non_object_block", `{"blocks":["nope"]}`},
		{"disallowed_widget", `{"blocks":[{"type":"RawHTMLScript"}]}`},
		{"bad_children_type", `{"root":{"type":"AppPage","children":"bad"}}`},
		{"non_object_child", `{"root":{"type":"AppPage","children":[1]}}`},
		{"non_fld_field_key", `{"root":{"type":"ChartBlock","binding":{"x_field_key":"raw_col"}}}`},
		{"non_fld_filter", `{"root":{"type":"FilterBarBlock","binding":{"filter_fields":["stage"]}}}`},
		{"non_fld_column", `{"root":{"type":"DataGridBlock","binding":{"columns":[{"field_key":"name"}]}}}`},
		{"non_fld_action_ctx", `{"root":{"type":"ApprovalActionCard","action":{"context_fields":["margin"]}}}`},
		{"xss_script_tag", `{"blocks":[{"type":"MetricStrip","title":"<script>alert(1)</script>"}]}`},
		{"xss_iframe_tag", `{"blocks":[{"type":"MetricStrip","title":"<iframe src=x>"}]}`},
		{"xss_js_scheme", `{"blocks":[{"type":"MetricStrip","title":"javascript:alert(1)"}]}`},
		{"xss_onerror", `{"blocks":[{"type":"MetricStrip","title":"img onerror=alert(1)"}]}`},
		{"bad_nested_tone_ir", `{"tone_ir":"not-an-object"}`},
	}
	for _, tc := range badDocs {
		if err := ValidateToneIRDocument([]byte(tc.raw)); err == nil {
			t.Errorf("Tone IR case %s: expected error, got nil", tc.name)
		}
	}
	if err := ValidateToneIRProps(nil); err == nil {
		t.Fatal("nil Tone IR props must error")
	}

	// 3. BuildUIManifest drops slots carrying invalid/XSS L1 Tone IR while keeping valid ones
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()
	_ = c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-tone-ir",
		slots: []extsdk.UISlotContribution{
			{
				ID:    "l1-valid",
				Slot:  "space.previewTab",
				Title: map[string]string{"en": "Valid L1"},
				Props: map[string]any{
					"render_tier": "l1_block",
					"tone_ir": map[string]any{
						"blocks": []any{map[string]any{"type": "MetricStrip", "title": "Revenue"}},
					},
				},
			},
			{
				ID:    "l1-xss",
				Slot:  "space.previewTab",
				Title: map[string]string{"en": "XSS L1"},
				Props: map[string]any{
					"render_tier": "l1_block",
					"tone_ir": map[string]any{
						"blocks": []any{map[string]any{"type": "MetricStrip", "title": "<script>pwn()</script>"}},
					},
				},
			},
			{
				ID:    "l1-bad-widget",
				Slot:  "space.previewTab",
				Title: map[string]string{"en": "Bad Widget"},
				Props: map[string]any{
					"render_tier": "l1_block",
					"blocks":      []any{map[string]any{"type": "ArbitraryEvalWidget"}},
				},
			},
		},
	})
	_ = c.ActivatePlugin(ctx, "ext-tone-ir")

	man := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if len(man.Slots) != 1 || man.Slots[0].ID != "l1-valid" {
		t.Fatalf("expected only l1-valid to survive Tone IR gate, got %+v", man.Slots)
	}
}

func TestUIManifestContract_ETagDeterminismAndL2EntryURLSecurity(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	// Include rich Meta map (>8 keys + nested slices/ints/floats/bools) to exercise deterministic hashing.
	_ = c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-det",
		slots: []extsdk.UISlotContribution{
			{
				ID:    "det-1",
				Slot:  "view.route",
				Title: map[string]string{"en": "Det", "zh-CN": "确定性"},
				Entry: "/apps/det/index.html?v=1#main",
				Order: 5,
				Props: map[string]any{
					"nav_key":     "det",
					"render_tier": "l2_iframe",
					"capability":  "fts",
					"k1":          1,
					"k2":          2.5,
					"k3":          true,
					"k4":          false,
					"k5":          nil,
					"k6":          []string{"a", "b"},
					"k7":          []any{"x", 42},
					"k8":          map[string]any{"nested": "val"},
					"k9":          struct{ X int }{X: 7},
					"k10":         int64(99),
					"k11":         uint64(100),
					"k12":         "v12",
					"k13":         "v13",
					"k14":         "v14",
					"k15":         "v15",
					"k16":         "v16",
					"k17":         "v17",
				},
			},
		},
	})
	_ = c.ActivatePlugin(ctx, "ext-det")

	opts := UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	}

	m1 := BuildUIManifest(ctx, opts)
	if !strings.HasPrefix(m1.ETag, `"sha256:`) || !strings.HasSuffix(m1.ETag, `"`) || len(m1.ETag) != 41 {
		t.Fatalf("unexpected ETag format: %q (len=%d)", m1.ETag, len(m1.ETag))
	}
	for i := 0; i < 20; i++ {
		mi := BuildUIManifest(ctx, opts)
		if mi.ETag != m1.ETag {
			t.Fatalf("ETag non-deterministic at iter %d: %q != %q", i, mi.ETag, m1.ETag)
		}
	}

	// Mutating profile MUST change ETag.
	mMin := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "minimal",
		Container: c,
		Principal: opts.Principal,
	})
	if mMin.ETag == m1.ETag {
		t.Fatalf("expected different ETag for minimal vs enterprise profile, both got %q", m1.ETag)
	}

	// ETagMatches edge cases
	if !ETagMatches(`"other", W/`+m1.ETag+`, "third"`, m1.ETag) {
		t.Fatal("expected weak ETag in comma list to match")
	}
	if !ETagMatches(`w/`+m1.ETag, m1.ETag) {
		t.Fatal("expected lowercase w/ weak ETag to match")
	}
	if ETagMatches(`"sha256:00000000000000000000000000000000"`, m1.ETag) {
		t.Fatal("expected different ETag not to match")
	}

	// L2 iframe entryUrl security edge cases (leading space, %5c, %00, userinfo, invalid allowed origin)
	for _, bad := range []string{
		"",
		" /apps/demo/",
		"/apps/demo/ ",
		"/apps/demo/%5c/evil",
		"/apps/demo/%00/evil",
		"/apps/./index.html",
		"https://user:pass@plugins.corp.example/app",
		"https://plugins.corp.example/app",
	} {
		if _, ok := ValidateUIEntryURL(bad); ok {
			t.Errorf("ValidateUIEntryURL(%q) unexpectedly succeeded without allowlist", bad)
		}
	}
	if _, ok := ValidateUIEntryURL("https://plugins.corp.example/app", "http://plugins.corp.example", "not-a-url"); ok {
		t.Fatal("HTTP or malformed allowedOrigin must not allow HTTPS entry")
	}
	if _, ok := ValidateUIEntryURL("https://plugins.corp.example:443/app", "https://plugins.corp.example"); !ok {
		t.Fatal("expected :443 default port normalization to match")
	}
	if _, ok := ValidateUIEntryURL("https://plugins.corp.example/app/../secret", "https://plugins.corp.example"); ok {
		t.Fatal("expected https:// path traversal to be rejected")
	}
	if _, ok := ValidateUIEntryURL("/apps/demo\u0085/index.html"); ok {
		t.Fatal("expected C1 control rune to be rejected")
	}
	if !IsAllowedToneIRWidget("PropertyDrawer") || !IsAllowedToneIRWidget("DiffReviewBlock") {
		t.Fatal("expected canonical PropertyDrawer and DiffReviewBlock to be allowed")
	}
	if IsAllowedToneIRWidget("DetailCard") || IsAllowedToneIRWidget("CalloutBanner") || IsAllowedToneIRWidget("MarkdownBlock") {
		t.Fatal("expected non-canonical DetailCard/CalloutBanner/MarkdownBlock to be rejected")
	}
}

func TestUIManifestContract_PreservesPathAndURIPatternAndETagSensitivity(t *testing.T) {
	ctx := context.Background()
	c1 := extruntime.NewContainer()
	defer func() { _ = c1.Shutdown(ctx) }()
	_ = c1.Register(&fakeUnsafeUIPlugin{
		slug: "ext-meta",
		slots: []extsdk.UISlotContribution{
			{
				ID:         "panel-1",
				Slot:       extsdk.UISlotSpaceRightPanel,
				Title:      map[string]string{"en": "Panel"},
				Path:       "/custom/panel",
				URIPattern: "fdb://*/vfs/file/*",
				Entry:      "/apps/meta/panel.html",
			},
		},
	})
	_ = c1.ActivatePlugin(ctx, "ext-meta")

	m1 := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c1,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if len(m1.Slots) != 1 || m1.Slots[0].Path != "/custom/panel" || m1.Slots[0].URIPattern != "fdb://*/vfs/file/*" {
		t.Fatalf("expected Path and URIPattern preserved on UIManifestSlotContribution, got %+v", m1.Slots)
	}

	c2 := extruntime.NewContainer()
	defer func() { _ = c2.Shutdown(ctx) }()
	_ = c2.Register(&fakeUnsafeUIPlugin{
		slug: "ext-meta",
		slots: []extsdk.UISlotContribution{
			{
				ID:         "panel-1",
				Slot:       extsdk.UISlotSpaceRightPanel,
				Title:      map[string]string{"en": "Panel"},
				Path:       "/custom/panel-v2",
				URIPattern: "fdb://*/vfs/file/*",
				Entry:      "/apps/meta/panel.html",
			},
		},
	})
	_ = c2.ActivatePlugin(ctx, "ext-meta")

	m2 := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c2,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if m1.ETag == m2.ETag {
		t.Fatalf("expected ETag to change when slot Path changes, both got %q", m1.ETag)
	}
}

func TestOpenAPI31HeadlessContract_DocsOpenAPIJSON(t *testing.T) {
	specPath := filepath.Join("..", "..", "..", "..", "docs", "openapi.json")
	raw, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatalf("read %s: %v", specPath, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("unmarshal docs/openapi.json: %v", err)
	}
	ver, _ := doc["openapi"].(string)
	if !strings.HasPrefix(ver, "3.1.") {
		t.Fatalf("expected OpenAPI 3.1.x, got %q", ver)
	}
	info, ok := doc["info"].(map[string]any)
	if !ok || strings.TrimSpace(info["title"].(string)) == "" || strings.TrimSpace(info["version"].(string)) == "" {
		t.Fatalf("invalid OpenAPI info section: %+v", doc["info"])
	}
	paths, ok := doc["paths"].(map[string]any)
	if !ok || len(paths) == 0 {
		t.Fatal("OpenAPI paths must be non-empty")
	}

	headlessCorePaths := []string{
		"/api/v1/brand",
		"/api/v1/setup/status",
		"/api/v1/auth/me",
		"/api/v1/system/info",
		"/api/v1/approvals",
		"/api/v1/extensions",
		"/api/v1/extensions/ui-manifest",
		"/api/v1/spaces",
	}
	for _, p := range headlessCorePaths {
		if _, exists := paths[p]; !exists {
			t.Errorf("docs/openapi.json missing Headless core endpoint %q", p)
		}
	}

	validMethods := map[string]bool{"get": true, "put": true, "post": true, "delete": true, "options": true, "head": true, "patch": true, "trace": true}
	for pKey, rawItem := range paths {
		item, ok := rawItem.(map[string]any)
		if !ok {
			t.Fatalf("path %q is not an object", pKey)
		}
		ops := 0
		for mKey, rawOp := range item {
			if !validMethods[strings.ToLower(mKey)] {
				continue
			}
			op, ok := rawOp.(map[string]any)
			if !ok {
				t.Fatalf("%s %s is not an operation object", mKey, pKey)
			}
			resps, ok := op["responses"].(map[string]any)
			if !ok || len(resps) == 0 {
				t.Fatalf("%s %s missing responses", mKey, pKey)
			}
			ops++
		}
		if ops == 0 {
			t.Fatalf("path %q has zero HTTP operations", pKey)
		}
	}

	// Verify ZERO broken internal $ref pointers across the entire document.
	var checkRefs func(node any)
	checkRefs = func(node any) {
		switch cur := node.(type) {
		case map[string]any:
			if ref, ok := cur["$ref"].(string); ok && strings.HasPrefix(ref, "#/") {
				var target any = doc
				for _, seg := range strings.Split(ref[2:], "/") {
					seg = strings.ReplaceAll(strings.ReplaceAll(seg, "~1", "/"), "~0", "~")
					m, ok := target.(map[string]any)
					if !ok {
						t.Fatalf("broken OpenAPI $ref %q at segment %q", ref, seg)
					}
					next, exists := m[seg]
					if !exists {
						t.Fatalf("broken OpenAPI $ref %q: segment %q not found", ref, seg)
					}
					target = next
				}
			}
			for _, v := range cur {
				checkRefs(v)
			}
		case []any:
			for _, v := range cur {
				checkRefs(v)
			}
		}
	}
	checkRefs(doc)
}

func FuzzValidateUIEntryURLAndToneIR(f *testing.F) {
	f.Add("/apps/quote-calc/index.html")
	f.Add("/api/v1/ext/my-ext/ui?tab=1")
	f.Add("javascript:alert(1)")
	f.Add("/apps/%2e%2e/secret")
	f.Add(`{"schema_version":"tone.blocks/v1","root":{"type":"AppPage"}}`)
	f.Add(`{"blocks":[{"type":"MetricStrip","title":"<script>x</script>"}]}`)
	f.Fuzz(func(t *testing.T, input string) {
		_, _ = ValidateUIEntryURL(input, "https://plugins.example.com")
		_ = ValidateToneIRDocument([]byte(input))
		_ = ETagMatches(input, `"sha256:0123456789abcdef0123456789abcdef"`)
	})
}

func buildBenchContainer(b *testing.B) *extruntime.Container {
	b.Helper()
	ctx := context.Background()
	c := extruntime.NewContainer()
	b.Cleanup(func() { _ = c.Shutdown(ctx) })
	c.SetPGCapabilities("pg.extension:vector")
	err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-bench-suite",
		slots: []extsdk.UISlotContribution{
			{ID: "nav-1", Slot: "nav.workspace", Title: map[string]string{"en": "Trade", "zh-CN": "外贸"}, Icon: "briefcase", Order: 10, Props: map[string]any{"nav_key": "trade", "capability": "fts", "render_tier": "l1_block"}},
			{ID: "nav-2", Slot: "nav.operations", Title: map[string]string{"en": "Ops", "zh-CN": "运维"}, Icon: "shield", Order: 20, Props: map[string]any{"nav_key": "ops"}},
			{ID: "route-1", Slot: "view.route", Title: map[string]string{"en": "Quote App", "zh-CN": "报价应用"}, Entry: "/apps/quote-calc/index.html", Order: 30, Props: map[string]any{"nav_key": "quote", "render_tier": "l2_iframe"}},
			{ID: "panel-1", Slot: "space.rightPanel", Title: map[string]string{"en": "Inspector", "zh-CN": "检查器"}, Entry: "/api/v1/ext/ext-bench-suite/panel", Order: 40, Props: map[string]any{"render_tier": "l2_iframe"}},
			{ID: "tab-1", Slot: "space.previewTab", Title: map[string]string{"en": "Preview", "zh-CN": "预览"}, Order: 50},
			{ID: "badge-1", Slot: "space.fileBadge", Title: map[string]string{"en": "Verified", "zh-CN": "已核验"}, Order: 60},
			{ID: "act-1", Slot: "space.fileAction", Title: map[string]string{"en": "Export PI", "zh-CN": "导出PI"}, Order: 70},
			{ID: "drawer-1", Slot: "resource.drawer", Title: map[string]string{"en": "Details", "zh-CN": "详情"}, Order: 80},
			{ID: "tool-1", Slot: "hub.toolRenderer", Title: map[string]string{"en": "Tool Card", "zh-CN": "工具卡"}, Order: 90},
			{ID: "ctx-1", Slot: "hub.contextProvider", Title: map[string]string{"en": "Context", "zh-CN": "上下文"}, Order: 100},
			{ID: "cmd-1", Slot: "command.provider", Title: map[string]string{"en": "Quick Cmd", "zh-CN": "快捷命令"}, Order: 110},
			{ID: "ops-1", Slot: "settings.opsSection", Title: map[string]string{"en": "Audit", "zh-CN": "审计"}, Order: 120},
		},
	})
	if err != nil {
		b.Fatalf("register plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-bench-suite"); err != nil {
		b.Fatalf("activate plugin: %v", err)
	}
	return c
}

func BenchmarkBuildUIManifest(b *testing.B) {
	ctx := context.Background()
	c := buildBenchContainer(b)
	opts := UIManifestOptions{
		Profile:         "enterprise",
		Container:       c,
		RefineryEnabled: true,
		Principal:       extsdk.Principal{UserID: "u-1", OrgID: "o-1", Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		m := BuildUIManifest(ctx, opts)
		if len(m.Slots) != 12 || m.ETag == "" {
			b.Fatalf("unexpected manifest: slots=%d etag=%q", len(m.Slots), m.ETag)
		}
	}
}

func BenchmarkETagMatches(b *testing.B) {
	inm := `"sha256:00000000000000000000000000000000", W/"sha256:11111111111111111111111111111111", "sha256:abcdef0123456789abcdef0123456789"`
	target := `"sha256:abcdef0123456789abcdef0123456789"`
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if !ETagMatches(inm, target) {
			b.Fatal("expected match")
		}
	}
}

func BenchmarkValidateToneIRDocument(b *testing.B) {
	doc := []byte(`{"schema_version":"tone.blocks/v1","root":{"id":"r","type":"AppPage","children":[{"id":"k","type":"MetricStrip","binding":{"metrics":[{"field_key":"fld_total_usd"}]}},{"id":"g","type":"DataGridBlock","binding":{"columns":[{"field_key":"fld_quote_no"}]}}]}}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := ValidateToneIRDocument(doc); err != nil {
			b.Fatal(err)
		}
	}
}

func TestUIManifestContract_AllowedOriginsEnv_SortAndAuthOptional(t *testing.T) {
	// 1. ResolveAllowedEntryOrigins: configured list vs env var vs empty.
	gotCfg := ResolveAllowedEntryOrigins([]string{"https://B.EXAMPLE:443/x", "http://bad.example", "https://a.example:8443"})
	if len(gotCfg) != 2 || gotCfg[0] != "https://b.example" || gotCfg[1] != "https://a.example:8443" {
		t.Fatalf("unexpected ResolveAllowedEntryOrigins(configured): %v", gotCfg)
	}
	t.Setenv("FDBASE_ALLOWED_UI_ENTRY_ORIGINS", "https://env2.example:443, http://bad, https://env1.example:8443")
	gotEnv := ResolveAllowedEntryOrigins(nil)
	if len(gotEnv) != 2 || gotEnv[0] != "https://env2.example" || gotEnv[1] != "https://env1.example:8443" {
		t.Fatalf("unexpected ResolveAllowedEntryOrigins(env): %v", gotEnv)
	}

	// 2. BuildUIManifest with env allowed origins, >16 plugins (sortManifestExtensions >16 branch),
	// ExtRegistry + Container, zh-CN fallback title, and root Tone IR payload.
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()
	for i := 18; i >= 1; i-- {
		slug := fmt.Sprintf("ext-p-%02d", i)
		var slots []extsdk.UISlotContribution
		if i == 1 {
			slots = []extsdk.UISlotContribution{
				{
					ID:    "env-origin-slot",
					Slot:  extsdk.UISlotViewRoute,
					Title: map[string]string{"zh-CN": "中文标题"},
					Entry: "https://env1.example:8443/app/index.html",
					Props: map[string]any{"root": map[string]any{"type": "AppPage"}},
				},
			}
		}
		if err := c.Register(&fakeUnsafeUIPlugin{slug: slug, slots: slots}); err != nil {
			t.Fatalf("register %s: %v", slug, err)
		}
		if err := c.ActivatePlugin(ctx, slug); err != nil {
			t.Fatalf("activate %s: %v", slug, err)
		}
	}
	reg := registry.New()
	man := BuildUIManifest(ctx, UIManifestOptions{
		Profile:     "enterprise",
		Container:   c,
		ExtRegistry: reg,
		Principal:   extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if len(man.Extensions) != 18 {
		t.Fatalf("expected 18 sorted extensions, got %d", len(man.Extensions))
	}
	if len(man.Slots) != 1 || man.Slots[0].Title != "中文标题" || man.Slots[0].EntryURL != "https://env1.example:8443/app/index.html" {
		t.Fatalf("expected env-allowed HTTPS slot with zh-CN fallback title, got %+v", man.Slots)
	}
	if len(man.AllowedEntryOrigins) != 2 || man.AllowedEntryOrigins[0] != "https://env1.example:8443" {
		t.Fatalf("expected sorted AllowedEntryOrigins, got %v", man.AllowedEntryOrigins)
	}
	// Exercise disabled extension branch in computeUIManifestETag & hasToneIRPayload(nil)
	if hasToneIRPayload(nil) {
		t.Fatal("hasToneIRPayload(nil) must be false")
	}
	etagDisabled := computeUIManifestETag(1, "core", false, false, false, false, nil, []UIManifestExtension{{Slug: "a", Enabled: false}}, nil)
	if etagDisabled == "" {
		t.Fatal("expected non-empty ETag for disabled extension")
	}

	// 3. AuthenticateOptional: nil request, context principal, nil authSvc, non-nil authSvc with Bearer/Cookie/none.
	if _, ok := AuthenticateOptional(nil, nil); ok {
		t.Fatal("AuthenticateOptional(nil, nil) must return false")
	}
	reqNoAuth := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if _, ok := AuthenticateOptional(reqNoAuth, nil); ok {
		t.Fatal("AuthenticateOptional without authSvc must return false")
	}
	ctxWithP := auth.WithPrincipal(ctx, auth.Principal{User: auth.User{ID: "u-ctx", Role: auth.RoleOwner}})
	if p, ok := AuthenticateOptional(reqNoAuth.WithContext(ctxWithP), nil); !ok || p.User.ID != "u-ctx" {
		t.Fatalf("expected principal from context, got (%+v, %v)", p, ok)
	}
	authSvc := auth.NewService(nil, nil)
	reqBearer := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	reqBearer.Header.Set("Authorization", "Bearer invalid-token")
	reqBearer.AddCookie(&http.Cookie{Name: auth.SessionCookieName, Value: "invalid-session"})
	if _, ok := AuthenticateOptional(reqBearer, authSvc); ok {
		t.Fatal("expected invalid bearer/cookie to return false")
	}

	// 4. HTTPX error mapping, middleware recorder, and space/auth helper contracts used alongside ui-manifest.
	for _, st := range []int{
		http.StatusUnauthorized,
		http.StatusForbidden,
		http.StatusNotFound,
		http.StatusConflict,
		http.StatusRequestEntityTooLarge,
		http.StatusTooManyRequests,
		http.StatusBadRequest,
		http.StatusUnprocessableEntity,
		http.StatusBadGateway,
		http.StatusGatewayTimeout,
		http.StatusServiceUnavailable,
		http.StatusInsufficientStorage,
		http.StatusTeapot,
	} {
		if code := mapStatusToErrCode(st); code == "" {
			t.Errorf("mapStatusToErrCode(%d) returned empty", st)
		}
	}
	if mapped := MapErr((&gateway.GatewayError{Code: "RATE_LIMIT", Message: "slow down"}).WithStatus(http.StatusTooManyRequests)); mapped == nil {
		t.Fatal("expected MapErr(GatewayError) non-nil")
	}
	rec := httptest.NewRecorder()
	sew := &serverErrorResponseWriter{ResponseWriter: rec}
	sew.WriteHeader(http.StatusInternalServerError)
	_, _ = sew.Write([]byte(strings.Repeat("x", maxCapturedServerErrorBodyBytes+32)))
	if msg := sew.resolvedErrorMessage(); msg == "" {
		t.Fatal("expected non-empty resolvedErrorMessage from captured 500 body")
	}
	sewEmpty := &serverErrorResponseWriter{ResponseWriter: httptest.NewRecorder(), status: http.StatusBadGateway}
	if got := sewEmpty.resolvedErrorMessage(); got != http.StatusText(http.StatusBadGateway) {
		t.Fatalf("expected status text fallback, got %q", got)
	}
	sewEmpty.SetErrorMessage("   ")
	sewEmpty.SetErrorMessage("explicit err")
	if got := sewEmpty.resolvedErrorMessage(); got != "explicit err" {
		t.Fatalf("expected explicit err, got %q", got)
	}
	if extractErrorSummary([]byte(`{"message":"boom"}`)) != "boom" {
		t.Fatal("expected extractErrorSummary to extract message")
	}

	// HumaOnlyRegistrar.RegisterRaw + IsSystemUninitialized + CheckSpacePermission + ResolveCallerSpacePerm boundary checks.
	var regOnly HumaOnlyRegistrar
	regOnly.RegisterRaw(nil, nil)
	if IsSystemUninitialized(ctx, nil) {
		t.Fatal("IsSystemUninitialized(nil) must be false")
	}
	if err := CheckSpacePermission(ctx, nil, "sp-1", auth.PermRead); err != nil {
		t.Fatalf("CheckSpacePermission(nil authSvc) must allow, got %v", err)
	}
	if err := CheckSpacePermission(ctx, authSvc, "sp-1", auth.PermRead); err == nil {
		t.Fatal("CheckSpacePermission without principal must error")
	}
	if uid, role, perm, err := ResolveCallerSpacePerm(ctx, nil, "sp-1"); err != nil || uid == "" || role == "" || perm == "" {
		t.Fatalf("ResolveCallerSpacePerm(nil authSvc) unexpected: %q %q %q %v", uid, role, perm, err)
	}
	if _, _, _, err := ResolveCallerSpacePerm(ctx, authSvc, "sp-1"); err == nil {
		t.Fatal("ResolveCallerSpacePerm without principal must error")
	}
	if _, err := ListAccessibleSpaces(ctx, authSvc, nil, auth.PermRead); err == nil {
		t.Fatal("ListAccessibleSpaces without principal must error")
	}
	inactiveCtx := auth.WithPrincipal(ctx, auth.Principal{User: auth.User{ID: "u1", Status: "disabled"}})
	if sp, err := ListAccessibleSpaces(inactiveCtx, authSvc, nil, auth.PermRead); err != nil || len(sp) != 0 {
		t.Fatalf("expected empty spaces for inactive user, got %v %v", sp, err)
	}
	activeCtx := auth.WithPrincipal(ctx, auth.Principal{User: auth.User{ID: "u1", Status: auth.StatusActive}})
	if sp, err := ListAccessibleSpaces(activeCtx, authSvc, nil, ""); err != nil || len(sp) != 0 {
		t.Fatalf("expected empty spaces for nil store, got %v %v", sp, err)
	}
	if MapErr(errors.New("plain")) == nil {
		t.Fatal("MapErr(plain) must return non-nil")
	}

	// Small extension list (<=16) insertion sort + ExtRegistry snapshot with Health & Slots + nil Container.
	cSmall := extruntime.NewContainer()
	defer func() { _ = cSmall.Shutdown(ctx) }()
	for _, slug := range []string{"ext-z", "ext-a", "ext-m"} {
		_ = cSmall.Register(&fakeUnsafeUIPlugin{slug: slug})
		_ = cSmall.ActivatePlugin(ctx, slug)
	}
	smallMan := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "core",
		Container: cSmall,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})
	if len(smallMan.Extensions) != 3 || smallMan.Extensions[0].Slug != "ext-a" || smallMan.Extensions[2].Slug != "ext-z" {
		t.Fatalf("expected sorted 3 extensions, got %+v", smallMan.Extensions)
	}
	regFilled := registry.New()
	if err := regFilled.Register(&fakeRegExt{slug: "ext-reg"}); err != nil {
		t.Fatalf("regFilled.Register: %v", err)
	}
	regMan := BuildUIManifest(ctx, UIManifestOptions{
		Profile:     "core",
		ExtRegistry: regFilled,
	})
	if len(regMan.Extensions) != 1 || regMan.Extensions[0].Slug != "ext-reg" {
		t.Fatalf("expected ExtRegistry extension ext-reg, got %+v", regMan.Extensions)
	}

	// Write before WriteHeader & errorBodyCaptureWriter truncation branches.
	sew200 := &serverErrorResponseWriter{ResponseWriter: httptest.NewRecorder()}
	_, _ = sew200.Write([]byte("ok"))
	if sew200.status != http.StatusOK {
		t.Fatalf("expected implicit 200 status, got %d", sew200.status)
	}
	ebcw200 := &errorBodyCaptureWriter{ResponseWriter: httptest.NewRecorder()}
	_, _ = ebcw200.Write([]byte("ok"))
	ebcw500 := &errorBodyCaptureWriter{ResponseWriter: httptest.NewRecorder()}
	ebcw500.WriteHeader(http.StatusInternalServerError)
	_, _ = ebcw500.Write([]byte(strings.Repeat("e", maxCapturedServerErrorBodyBytes+32)))
	if ebcw500.buf.Len() != maxCapturedServerErrorBodyBytes {
		t.Fatalf("expected captured body capped at %d, got %d", maxCapturedServerErrorBodyBytes, ebcw500.buf.Len())
	}

	// Space permission & accessible-space error propagation branches (without DB dependency).
	ownerCtx := auth.WithPrincipal(ctx, auth.Principal{
		Org:  auth.Organization{ID: "org-1"},
		User: auth.User{ID: "u-owner", Role: auth.RoleOwner, Status: auth.StatusActive, OrgID: "org-1"},
	})
	if err := CheckSpacePermission(ownerCtx, authSvc, "sp-1", auth.PermWrite); err == nil {
		t.Fatal("expected invalid non-UUID space_id to fail CheckSpacePermission")
	}
	const validSpaceUUID = "11111111-1111-1111-1111-111111111111"
	if err := CheckSpacePermission(ownerCtx, authSvc, validSpaceUUID, auth.PermWrite); err == nil {
		t.Fatal("expected CheckSpacePermission to fail closed when auth store is uninitialized")
	}
	if _, err := ListAccessibleSpaces(activeCtx, authSvc, &fakeBasicStore{listErr: errors.New("db err")}, auth.PermRead); err == nil {
		t.Fatal("expected ListAccessibleSpaces store error to propagate")
	}
	if _, err := ListAccessibleSpaces(activeCtx, authSvc, &fakeExtendedStore{accessibleErr: errors.New("ext db err")}, auth.PermRead); err == nil {
		t.Fatal("expected ListAccessibleSpaces extended store error to propagate")
	}
	spaces, err := ListAccessibleSpaces(ownerCtx, authSvc, &fakeBasicStore{
		spaces: []storage.Space{
			{ID: "22222222-2222-2222-2222-222222222222", OrgID: "org-other"},
			{ID: validSpaceUUID, OrgID: "org-1"},
		},
	}, auth.PermRead)
	if err != nil || len(spaces) != 0 {
		t.Fatalf("expected fail-closed empty space list without DB grants, got %+v err=%v", spaces, err)
	}
}

func TestUIManifestContract_CalendarNavKeyPropagation(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	if err := c.Register(&fakeUnsafeUIPlugin{
		slug: "mod-calendar",
		slots: []extsdk.UISlotContribution{
			{
				ID:         "calendar-nav",
				PluginSlug: "mod-calendar",
				Slot:       "nav.workspace",
				Title:      map[string]string{"en": "Calendar", "zh-CN": "日历"},
				Icon:       "calendar",
				Path:       "/calendar",
				Order:      46,
				Props:      map[string]any{"nav_key": "calendar"},
			},
			{
				ID:         "calendar-view",
				PluginSlug: "mod-calendar",
				Slot:       "view.route",
				Title:      map[string]string{"en": "Calendar", "zh-CN": "日历"},
				Path:       "/calendar",
				Order:      46,
				Props:      map[string]any{"nav_key": "calendar"},
			},
		},
	}); err != nil {
		t.Fatalf("register mod-calendar slots: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "mod-calendar"); err != nil {
		t.Fatalf("activate mod-calendar: %v", err)
	}

	manifest := BuildUIManifest(ctx, UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleOwner, Scopes: []string{"*"}},
	})

	var gotNavKey, gotViewKey string
	for _, s := range manifest.Slots {
		switch s.ID {
		case "calendar-nav":
			gotNavKey = s.NavKey
		case "calendar-view":
			gotViewKey = s.NavKey
		}
	}
	if gotNavKey != "calendar" {
		t.Fatalf("calendar-nav NavKey = %q, want %q", gotNavKey, "calendar")
	}
	if gotViewKey != "calendar" {
		t.Fatalf("calendar-view NavKey = %q, want %q", gotViewKey, "calendar")
	}
}

func TestUIManifestContract_SpacePreviewTabMetadataPassthrough(t *testing.T) {
	ctx := context.Background()
	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	previewProps := map[string]any{
		"file_match": map[string]any{
			"extensions": []any{".bin", ".dat"},
			"mime_types": []any{"application/octet-stream"},
			"max_bytes":  float64(64 << 20),
		},
		"default_for_binary": true,
		"render_mode":        extsdk.PreviewRenderModeStreamPDF,
		"modes":              []any{extsdk.PreviewModeView, extsdk.PreviewModeEdit},
		"platforms":          []any{extsdk.PlatformWeb, extsdk.PlatformDesktop, extsdk.PlatformMobile},
		"mobile_fallback": map[string]any{
			"mode":            "summary_card",
			"title_zh":        "通用预览",
			"title_en":        "Generic Preview",
			"hint_zh":         "可在移动端原生查看",
			"hint_en":         "Native mobile view",
			"action_label_zh": "打开",
			"action_label_en": "Open",
		},
		"session_endpoint": "/api/v1/ext/routes/ext-preview-demo/session",
	}

	if err := c.Register(&fakeUnsafeUIPlugin{
		slug: "ext-preview-demo",
		slots: []extsdk.UISlotContribution{
			{
				ID:         "preview-tab-stream",
				PluginSlug: "ext-preview-demo",
				Slot:       extsdk.UISlotSpacePreviewTab,
				Title:      map[string]string{"en": "Rendered Preview", "zh-CN": "渲染预览"},
				Icon:       "file-text",
				Order:      10,
				Props:      previewProps,
			},
			{
				ID:         "preview-tab-iframe",
				PluginSlug: "ext-preview-demo",
				Slot:       extsdk.UISlotSpacePreviewTab,
				Title:      map[string]string{"en": "Interactive Editor", "zh-CN": "在线编辑"},
				Entry:      "/api/v1/ext/routes/ext-preview-demo/frame",
				Order:      20,
				Props: map[string]any{
					"render_mode":      extsdk.PreviewRenderModeIframe,
					"modes":            []any{extsdk.PreviewModeView, extsdk.PreviewModeEdit},
					"platforms":        []any{extsdk.PlatformWeb, extsdk.PlatformDesktop},
					"session_endpoint": "/api/v1/ext/routes/ext-preview-demo/edit-session",
				},
			},
		},
	}); err != nil {
		t.Fatalf("register preview plugin: %v", err)
	}
	if err := c.ActivatePlugin(ctx, "ext-preview-demo"); err != nil {
		t.Fatalf("activate preview plugin: %v", err)
	}

	opts := UIManifestOptions{
		Profile:   "enterprise",
		Container: c,
		Principal: extsdk.Principal{Role: extsdk.RoleMember, Scopes: []string{"*"}},
	}
	m1 := BuildUIManifest(ctx, opts)
	m2 := BuildUIManifest(ctx, opts)
	if m1.ETag == "" || m1.ETag != m2.ETag {
		t.Fatalf("expected stable deterministic ETag, got %q vs %q", m1.ETag, m2.ETag)
	}

	raw, err := json.Marshal(m1)
	if err != nil {
		t.Fatalf("marshal UIManifest: %v", err)
	}
	var decoded UIManifestPayload
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal UIManifest: %v", err)
	}

	var foundStream, foundIframe *UIManifestSlotContribution
	for i := range decoded.Slots {
		switch decoded.Slots[i].ID {
		case "preview-tab-stream":
			foundStream = &decoded.Slots[i]
		case "preview-tab-iframe":
			foundIframe = &decoded.Slots[i]
		}
	}
	if foundStream == nil || foundIframe == nil {
		t.Fatalf("expected both previewTab slots in manifest, got %+v", decoded.Slots)
	}
	if foundStream.Slot != extsdk.UISlotSpacePreviewTab {
		t.Fatalf("unexpected slot %q", foundStream.Slot)
	}
	for _, key := range []string{
		"file_match",
		"default_for_binary",
		"render_mode",
		"modes",
		"platforms",
		"mobile_fallback",
		"session_endpoint",
	} {
		if _, ok := foundStream.Meta[key]; !ok {
			t.Fatalf("expected meta.%s to pass through untouched, got %+v", key, foundStream.Meta)
		}
	}
	if foundStream.Meta["render_mode"] != extsdk.PreviewRenderModeStreamPDF {
		t.Fatalf("render_mode = %v, want stream_pdf", foundStream.Meta["render_mode"])
	}
	if foundStream.Meta["default_for_binary"] != true {
		t.Fatalf("default_for_binary = %v, want true", foundStream.Meta["default_for_binary"])
	}
	if foundStream.Meta["session_endpoint"] != "/api/v1/ext/routes/ext-preview-demo/session" {
		t.Fatalf("session_endpoint = %v", foundStream.Meta["session_endpoint"])
	}
	if foundIframe.EntryURL != "/api/v1/ext/routes/ext-preview-demo/frame" {
		t.Fatalf("iframe entry_url = %q", foundIframe.EntryURL)
	}
	if foundIframe.Meta["render_mode"] != extsdk.PreviewRenderModeIframe {
		t.Fatalf("iframe render_mode = %v, want iframe", foundIframe.Meta["render_mode"])
	}
}
