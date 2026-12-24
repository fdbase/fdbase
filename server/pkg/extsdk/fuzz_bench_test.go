package extsdk_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// --- Go Native Fuzz Targets ---

// FuzzParseURI exercises ParseURI, Format, FormatValidated, and MatchPattern
// over arbitrary inputs, enforcing roundtrip identity and injection/traversal safety.
func FuzzParseURI(f *testing.F) {
	seeds := []string{
		"fdb://sales/vfs/file/reports/2026/q1.pdf",
		"fdb://sales/vfs/file/reports/2026/q1.pdf#page=12",
		"fdb://eng_01/ext:git-kb/blob/repo@main:src/main.go#L10-L42",
		"fdb://team-a/tables/record/tbl_1/rec_99#field=fld_abc",
		"fdb://space0/ext:a/doc/中文文档/总结.md#章节-1",
		"fdb://sales/vfs/file/../../etc/passwd",
		"fdb://sales/vfs/file/%2e%2e/secret",
		"fdb://sales/vfs/file/a%2Fb",
		"fdb://sales/vfs/file/a%5Cb",
		"fdb://sales/vfs/file/a%00b",
		"fdb://sales/vfs/file/a%0Ab",
		"fdb://sales/vfs/file/a%0Db",
		"fdb://sales/vfs/file/doc.md#a#b",
		"fdb://sales/vfs/file/doc.md#",
		"fdb://sales/ext:git--kb/blob/x",
		"fdb://sales/ext:git-kb/blob/repo@main:../secret",
		"fdb://sales/vfs/file/a;rm -rf /",
		"fdb://sales/vfs/file/a?q=1",
		"http://sales/vfs/file/a",
		"",
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, raw string) {
		u, err := extsdk.ParseURI(raw)
		if err != nil {
			return
		}

		// Security invariants: an accepted URI must never contain traversal, control chars, or forbidden escapes.
		if len(raw) > 2048 {
			t.Fatalf("ParseURI accepted URI > 2048 bytes: len=%d", len(raw))
		}
		lower := strings.ToLower(raw)
		for _, bad := range []string{"%2e", "%2f", "%5c", "%00", "%0a", "%0d"} {
			if strings.Contains(lower, bad) {
				t.Fatalf("ParseURI accepted forbidden percent sequence %q in %q", bad, raw)
			}
		}
		for _, seg := range strings.Split(u.ResourceID, "/") {
			if seg == "" || seg == "." || seg == ".." {
				t.Fatalf("ParseURI accepted unsafe resource segment %q in %q", seg, raw)
			}
			if idx := strings.IndexByte(seg, ':'); idx >= 0 {
				after := seg[idx+1:]
				if after == "." || after == ".." {
					t.Fatalf("ParseURI accepted colon traversal %q in %q", seg, raw)
				}
			}
		}

		// Roundtrip property: ParseURI(u.Format()) == u and matches canonical raw string.
		formatted := u.Format()
		if formatted != raw {
			t.Fatalf("Format() mismatch: got %q, want %q", formatted, raw)
		}
		if formattedVal, err := u.FormatValidated(); err != nil || formattedVal != raw {
			t.Fatalf("FormatValidated() mismatch: got (%q, %v), want %q", formattedVal, err, raw)
		}
		reparsed, err := extsdk.ParseURI(formatted)
		if err != nil {
			t.Fatalf("re-ParseURI(%q) failed: %v", formatted, err)
		}
		if reparsed != u {
			t.Fatalf("roundtrip mismatch: got %+v, want %+v", reparsed, u)
		}

		// Self-matching wildcard properties.
		if ok, err := u.MatchPattern("fdb://*/*/*/*"); err != nil || !ok {
			t.Fatalf("universal wildcard failed for %q: ok=%v err=%v", raw, ok, err)
		}
		if ok, err := u.MatchPattern(formatted); err != nil || !ok {
			t.Fatalf("exact pattern match failed for %q: ok=%v err=%v", raw, ok, err)
		}
	})
}

// FuzzManifestV2Validate exercises JSON unmarshalling and strict validation of ManifestV2,
// enforcing provides/requires self-dependency, duplicate detection, permission scopes, and safety.
func FuzzManifestV2Validate(f *testing.F) {
	f.Add([]byte(`{"schemaVersion":"fdbase.ext/v2","id":"fdbase.ext-vfs","slug":"ext-vfs","version":"2.0.0","name":{"en":"VFS"},"license":"Apache-2.0","runtime":{"tier":"in_process","transport":"builtin"},"provides":["fdb.vfs.store"],"requires":["fdb.auth.core"],"declaredScopes":["vfs:read","vfs:write"],"pgCapabilities":["pg.extension:pg_trgm"]}`))
	f.Add([]byte(`{"schemaVersion":"fdbase.ext/v2","id":"fdbase.ext-bad","slug":"ext-bad","version":"1.0.0-alpha.1+build.2","name":{"en":"Bad"},"license":"MIT","runtime":{"tier":"sidecar","transport":"reverse_ws","endpoint":"wss://plugin.example.com/ws","healthcheck":"/healthz"},"provides":["cap.a","cap.a"],"requires":["cap.a"]}`))
	f.Add([]byte(`{"schemaVersion":"fdbase.ext/v2","id":"fdbase.ext-app","slug":"ext-app","version":"0.1.0","name":{"zh-CN":"应用"},"license":"Proprietary","runtime":{"tier":"container","transport":"container"},"storage":{"pgIsolation":"app_schema","schemaName":"app_ext_app","migrationsDir":"migrations"},"permissions":{"requiredRole":"admin","scopes":["app:read","app:admin:write"],"egressDomains":["api.example.com","*.cdn.example.org"]},"uiSlots":[{"id":"s1","slot":"nav.workspace","uri_pattern":"fdb://*/ext:app/item/*","required_role":"member"}]}`))
	f.Add([]byte(`{}`))
	f.Add([]byte(``))

	f.Fuzz(func(t *testing.T, data []byte) {
		m, err := extsdk.ParseManifestV2(data)
		if err != nil {
			return
		}

		// Accepted ManifestV2 invariants.
		if m.SchemaVersion != extsdk.SchemaVersionV2 {
			t.Fatalf("accepted invalid schemaVersion %q", m.SchemaVersion)
		}
		if strings.Contains(m.Slug, "--") {
			t.Fatalf("accepted slug with double hyphen %q", m.Slug)
		}
		// No duplicate Provides and no immediate self-dependency.
		provSet := make(map[string]struct{}, len(m.Provides))
		for _, p := range m.Provides {
			if _, dup := provSet[p]; dup {
				t.Fatalf("accepted duplicate provide %q", p)
			}
			provSet[p] = struct{}{}
		}
		for _, r := range m.Requires {
			if _, self := provSet[r]; self {
				t.Fatalf("accepted immediate self-dependency %q", r)
			}
		}
		// Re-validating an accepted manifest must always succeed deterministically.
		if err := m.Validate(); err != nil {
			t.Fatalf("re-validation of accepted ManifestV2 failed: %v", err)
		}
		// Projection to v1 must also validate cleanly.
		if err := m.ToManifestV1().Validate(); err != nil {
			t.Fatalf("ToManifestV1().Validate() failed for accepted ManifestV2: %v", err)
		}
	})
}

// FuzzCloudEventValidate exercises CloudEvents v1.0 DomainEvent validation and pattern matching.
func FuzzCloudEventValidate(f *testing.F) {
	f.Add("1.0", "evt-1", "vfs.file.upserted", "fdbase/vfs", "fdb://sales/vfs/file/a.pdf#p=1", `{"size":42}`)
	f.Add("1.0", "evt-2", "resource.deleted", "fdbase/tables", "fdb://team-1/tables/record/r1", `null`)
	f.Add("1.0", "evt-3", "vfs.*", "fdbase/vfs", "", `{}`)
	f.Add("0.9", "evt-4", "vfs.file.upserted", "fdbase/vfs", "", `{}`)
	f.Add("1.0", "", "vfs.file.upserted", "fdbase/vfs", "", `{}`)
	f.Add("1.0", "evt-5", "vfs.file.upserted", "fdbase/vfs", "fdb://bad/../../x", `{bad-json`)

	f.Fuzz(func(t *testing.T, specVer, id, evtType, source, subjectURI, rawData string) {
		now := time.Now().UTC()
		evt := &extsdk.DomainEvent{
			SpecVersion: specVer,
			ID:          id,
			Type:        evtType,
			Source:      source,
			SubjectURI:  subjectURI,
			OccurredAt:  now,
			Data:        json.RawMessage(rawData),
		}
		err := evt.Validate()
		if err != nil {
			return
		}

		// Accepted CloudEvent invariants.
		if evt.SpecVersion != extsdk.CloudEventsSpecVersion {
			t.Fatalf("accepted wrong specversion %q", evt.SpecVersion)
		}
		if strings.TrimSpace(evt.ID) == "" || strings.TrimSpace(evt.Source) == "" {
			t.Fatalf("accepted blank id or source")
		}
		if strings.HasSuffix(evt.Type, ".*") {
			t.Fatalf("accepted wildcard event type %q", evt.Type)
		}
		if evt.SubjectURI != "" {
			if _, parseErr := extsdk.ParseURI(evt.SubjectURI); parseErr != nil {
				t.Fatalf("accepted invalid subject_uri %q: %v", evt.SubjectURI, parseErr)
			}
		}
		if len(evt.Data) > 0 && !json.Valid(evt.Data) {
			t.Fatalf("accepted invalid JSON data %q", string(evt.Data))
		}
		if !extsdk.MatchEventPattern("*", evt.Type) || !extsdk.MatchEventPattern(evt.Type, evt.Type) {
			t.Fatalf("accepted event type %q failed exact/* pattern match", evt.Type)
		}
	})
}

// --- Property / Roundtrip Tests ---

func TestResourceURIRoundtripAndSecurityProperties(t *testing.T) {
	validURIs := []extsdk.ResourceURI{
		{Space: "sales", Provider: "vfs", Kind: "file", ResourceID: "reports/2026/q1.pdf"},
		{Space: "sales", Provider: "vfs", Kind: "file", ResourceID: "reports/2026/q1.pdf", Anchor: "page=12&line=3"},
		{Space: "eng_01", Provider: "ext:git-kb", Kind: "blob", ResourceID: "org/repo@main:src/pkg/app.go", Anchor: "L10-L42"},
		{Space: "a", Provider: "ext:z", Kind: "k", ResourceID: "id-1_2.3~4@5:6"},
		{Space: "cn-team", Provider: "ext:doc-hub", Kind: "doc", ResourceID: "目录/年度报告_2026.md", Anchor: "第二节-财务摘要"},
	}
	for _, u := range validURIs {
		if err := u.Validate(); err != nil {
			t.Fatalf("expected valid URI %+v, got error: %v", u, err)
		}
		formatted, err := u.FormatValidated()
		if err != nil {
			t.Fatalf("FormatValidated(%+v) failed: %v", u, err)
		}
		parsed, err := extsdk.ParseURI(formatted)
		if err != nil {
			t.Fatalf("ParseURI(%q) failed: %v", formatted, err)
		}
		if parsed != u {
			t.Fatalf("roundtrip mismatch: got %+v, want %+v", parsed, u)
		}
	}

	// Verify oversized struct fails Validate so FormatValidated never emits unparseable URI > 2048B.
	oversized := extsdk.ResourceURI{
		Space:      strings.Repeat("a", 60),
		Provider:   "ext:" + strings.Repeat("b", 40),
		Kind:       strings.Repeat("c", 30),
		ResourceID: strings.Repeat("d", 2000),
	}
	if err := oversized.Validate(); err == nil {
		t.Fatalf("expected oversized URI (%d bytes) to fail Validate()", len(oversized.Format()))
	}

	// Injection & traversal attack matrix.
	attacks := []string{
		"fdb://sales/vfs/file/../secret",
		"fdb://sales/vfs/file/./secret",
		"fdb://sales/vfs/file/a//b",
		"fdb://sales/vfs/file/repo@main:../secret",
		"fdb://sales/vfs/file/repo@main:.",
		"fdb://sales/vfs/file/%2e%2e/secret",
		"fdb://sales/vfs/file/%2E%2E/secret",
		"fdb://sales/vfs/file/a%2fb",
		"fdb://sales/vfs/file/a%2Fb",
		"fdb://sales/vfs/file/a%5cb",
		"fdb://sales/vfs/file/a%00b",
		"fdb://sales/vfs/file/a%0ab",
		"fdb://sales/vfs/file/a%0db",
		"fdb://sales/vfs/file/a\\b",
		"fdb://sales/vfs/file/a<script>",
		"fdb://sales/vfs/file/a;drop",
		"fdb://sales/vfs/file/a`id`",
		"fdb://sales/vfs/file/a?foo=bar",
		"fdb://sales/vfs/file/a\nb",
		"fdb://sales/vfs/file/a b",
		"fdb://sales/vfs/file/a\x7fb",
		"fdb://sales/ext:bad--slug/file/a",
		"fdb://sales/ext:1bad/file/a",
		"fdb://sales/ext:bad-/file/a",
	}
	for _, atk := range attacks {
		if u, err := extsdk.ParseURI(atk); err == nil {
			t.Errorf("expected ParseURI to reject attack %q, but parsed %+v", atk, u)
		}
	}

	// CompiledURIPattern, SpaceDeleteHookFunc, BuiltinProfiles, and validator edge branches.
	cp, err := extsdk.CompileURIPattern("fdb://*/ext:git-kb/blob/*#L*")
	if err != nil {
		t.Fatalf("CompileURIPattern failed: %v", err)
	}
	uMatch, _ := extsdk.ParseURI("fdb://eng/ext:git-kb/blob/a.go#L10")
	uMiss, _ := extsdk.ParseURI("fdb://eng/ext:git-kb/blob/a.go")
	if !cp.Match(uMatch) || cp.Match(uMiss) {
		t.Fatal("unexpected CompiledURIPattern.Match behavior")
	}
	if _, err := extsdk.CompileURIPattern("http://bad"); err == nil {
		t.Fatal("expected invalid pattern error")
	}
	for _, badPat := range []string{
		"fdb://",
		"fdb://a",
		"fdb://a/b",
		"fdb:///b/c/d",
		"fdb://a//c/d",
		"fdb://a/b//d",
		"fdb://a/b/c/",
		"fdb://a/b/c/d/",
	} {
		if err := extsdk.ValidateURIPattern(badPat); err == nil {
			t.Errorf("expected ValidateURIPattern(%q) to fail", badPat)
		}
	}
	for _, badURI := range []string{
		"fdb://a",
		"fdb://a/b",
		"fdb://a/b/c",
		"fdb://a/b/c/",
		"fdb://a/b/c/d/",
		"fdb://a/b/c//d",
		"fdb://bad space/vfs/file/a",
		"fdb://a!b/vfs/file/a",
		"fdb://sales/vfs/file!/a",
		"fdb://sales/ext:a!b/file/a",
	} {
		if _, err := extsdk.ParseURI(badURI); err == nil {
			t.Errorf("expected ParseURI(%q) to fail", badURI)
		}
	}

	// SpaceDeleteHookFunc adapter (nil and non-nil Fn).
	nilHook := extsdk.SpaceDeleteHookFunc{Name: "noop"}
	if nilHook.SpaceDeleteHookName() != "noop" || nilHook.OnSpaceDelete(nil, "sp", "org") != nil {
		t.Fatal("unexpected nil SpaceDeleteHookFunc behavior")
	}
	called := false
	realHook := extsdk.SpaceDeleteHookFunc{
		Name: "real",
		Fn: func(_ context.Context, sp, org string) error {
			called = (sp == "sp1" && org == "org1")
			return nil
		},
	}
	if err := realHook.OnSpaceDelete(context.Background(), "sp1", "org1"); err != nil || !called {
		t.Fatalf("unexpected SpaceDeleteHookFunc call: err=%v called=%v", err, called)
	}

	// BuiltinProfiles & Principal mixed-case/whitespace roleRank.
	profs := extsdk.BuiltinProfiles()
	if len(profs) != 3 {
		t.Fatalf("expected 3 builtin profiles, got %d", len(profs))
	}
	pUpper := extsdk.Principal{Role: "  ADMIN "}
	if !pUpper.HasMinRole("member") || pUpper.HasMinRole("owner") {
		t.Fatal("unexpected mixed-case HasMinRole")
	}

	// Validator edge branches: ManifestV2 with >8 provides (map path), invalid semver/id/slug/schema/scope/cap/pgCap/domain.
	manyProvides := make([]string, 10)
	for i := range manyProvides {
		manyProvides[i] = "cap.item." + string(rune('a'+i))
	}
	mMany := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.many-caps",
		Slug:          "many-caps",
		Version:       "1.2.3-alpha.1+build.9",
		Name:          map[string]string{"en": "Many"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Provides:      manyProvides,
		Requires:      []string{"cap.external"},
	}
	if err := mMany.Validate(); err != nil {
		t.Fatalf("mMany valid failed: %v", err)
	}
	mManyDup := mMany
	mManyDup.Provides = append(append([]string(nil), manyProvides...), "cap.item.a")
	if err := mManyDup.Validate(); err == nil {
		t.Fatal("expected duplicate provide error in map path")
	}
	mManySelf := mMany
	mManySelf.Requires = []string{"cap.item.b"}
	if err := mManySelf.Validate(); err == nil {
		t.Fatal("expected self-dep error in map path")
	}

	// Also cover prerelease-only and build-only valid semver formats.
	for _, sv := range []string{"0.0.0", "1.2.3-beta.1", "1.2.3+meta.42"} {
		mc := mMany
		mc.Provides = nil
		mc.Requires = nil
		mc.Version = sv
		if err := mc.Validate(); err != nil {
			t.Errorf("expected semver %q valid, got %v", sv, err)
		}
	}

	invalidMutators := []func(*extsdk.ManifestV2){
		func(m *extsdk.ManifestV2) { m.ID = "bad!id" },
		func(m *extsdk.ManifestV2) { m.Slug = "bad!slug" },
		func(m *extsdk.ManifestV2) { m.Slug = "bad-" },
		func(m *extsdk.ManifestV2) { m.Version = "" },
		func(m *extsdk.ManifestV2) { m.Version = "01.2.3" },
		func(m *extsdk.ManifestV2) { m.Version = "1.2" },
		func(m *extsdk.ManifestV2) { m.Version = "1.2.3-" },
		func(m *extsdk.ManifestV2) { m.Version = "1.2.3+" },
		func(m *extsdk.ManifestV2) { m.Version = "1.2.3-rc!" },
		func(m *extsdk.ManifestV2) { m.Version = "1.2.3+b!" },
		func(m *extsdk.ManifestV2) { m.Version = "1.x.3" },
		func(m *extsdk.ManifestV2) { m.Storage = &extsdk.StorageSpec{PGIsolation: extsdk.IsolationModuleNamespace, SchemaName: "bad!schema"} },
		func(m *extsdk.ManifestV2) { m.Events = &extsdk.EventHooks{Emits: []string{"bad!event"}} },
		func(m *extsdk.ManifestV2) { m.DeclaredScopes = []string{"bad!ns:read"} },
		func(m *extsdk.ManifestV2) { m.DeclaredScopes = []string{"ns:1read"} },
		func(m *extsdk.ManifestV2) { m.DeclaredScopes = []string{"ns:read!"} },
		func(m *extsdk.ManifestV2) { m.DeclaredScopes = []string{"nocolon"} },
		func(m *extsdk.ManifestV2) { m.Provides = []string{"cap!bad"} },
		func(m *extsdk.ManifestV2) { m.PGCapabilities = []string{"pg.ext!bad:vec"} },
		func(m *extsdk.ManifestV2) { m.PGCapabilities = []string{"pg.ext:vec!"} },
		func(m *extsdk.ManifestV2) { m.PGCapabilities = []string{"pg.ext"} },
		func(m *extsdk.ManifestV2) { m.Permissions.EgressDomains = []string{"api.example.com."} },
		func(m *extsdk.ManifestV2) { m.Permissions.EgressDomains = []string{"api..example.com"} },
		func(m *extsdk.ManifestV2) { m.Permissions.EgressDomains = []string{"api.bad_label.com"} },
		func(m *extsdk.ManifestV2) { m.Permissions.EgressDomains = []string{"-bad.example.com"} },
		func(m *extsdk.ManifestV2) { m.Name = map[string]string{"en": "\u3000"} }, // non-ASCII whitespace
	}
	for i, mutate := range invalidMutators {
		mc := mMany
		mc.Provides = nil
		mc.Requires = nil
		mutate(&mc)
		if err := mc.Validate(); err == nil {
			t.Errorf("mutator[%d] expected validation error, got nil", i)
		}
	}
}

// --- Benchmarks (BEFORE -> AFTER Hot-Path Optimization) ---

func BenchmarkParseURI(b *testing.B) {
	const raw = "fdb://sales/ext:git-kb/blob/org/repo@main:server/pkg/extsdk/uri.go"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		u, err := extsdk.ParseURI(raw)
		if err != nil || u.Space != "sales" {
			b.Fatal(err)
		}
	}
}

func BenchmarkParseURI_WithAnchor(b *testing.B) {
	const raw = "fdb://eng_01/vfs/file/reports/2026/q4/summary.pdf#page=14&section=revenue"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		u, err := extsdk.ParseURI(raw)
		if err != nil || u.Anchor == "" {
			b.Fatal(err)
		}
	}
}

func BenchmarkFormatURI(b *testing.B) {
	u := extsdk.ResourceURI{
		Space:      "eng_01",
		Provider:   "ext:git-kb",
		Kind:       "blob",
		ResourceID: "org/repo@main:server/pkg/extsdk/uri.go",
		Anchor:     "L10-L42",
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		s := u.Format()
		if len(s) == 0 {
			b.Fatal("empty")
		}
	}
}

func BenchmarkMatchPattern(b *testing.B) {
	u, err := extsdk.ParseURI("fdb://sales/ext:git-kb/blob/org/repo@main:docs/arch.md#L1-L20")
	if err != nil {
		b.Fatal(err)
	}
	const pat = "fdb://*/ext:git-kb/blob/*.md#L*"
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		ok, err := u.MatchPattern(pat)
		if err != nil || !ok {
			b.Fatalf("ok=%v err=%v", ok, err)
		}
	}
}

func BenchmarkManifestV2Validate(b *testing.B) {
	m := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.ext-rag-pgvector",
		Slug:          "ext-rag-pgvector",
		Version:       "2.1.0-rc.1+build.42",
		Name:          map[string]string{"en": "PGVector Semantic RAG", "zh-CN": "向量语义检索插件"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Storage:       &extsdk.StorageSpec{PGIsolation: extsdk.IsolationModuleNamespace, SchemaName: "ext_rag"},
		Provides:      []string{"fdb.search.provider", "fdb.tool.provider"},
		Requires:      []string{"fdb.resource.resolver"},
		OptionalRequires: []string{
			"fdb.text.projector",
		},
		DeclaredScopes: []string{"rag:read", "rag:reindex"},
		PGCapabilities: []string{"pg.extension:vector"},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"resource.upserted", "resource.deleted", "refinery.*"},
			Emits:      []string{"ext.rag.indexed"},
		},
		Permissions: extsdk.Permissions{
			RequiredRole:  extsdk.RoleMember,
			Scopes:        []string{"rag:read", "space:read"},
			EgressDomains: []string{"api.openai.com", "*.embeddings.example.org"},
		},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:           "chunks-preview",
				Slot:         extsdk.UISlotSpacePreviewTab,
				URIPattern:   "fdb://*/vfs/file/*",
				RequiredRole: extsdk.RoleMember,
			},
		},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := m.Validate(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkCloudEventValidate(b *testing.B) {
	now := time.Now().UTC()
	evt := &extsdk.DomainEvent{
		SpecVersion:     extsdk.CloudEventsSpecVersion,
		ID:              "evt-bench-001",
		Type:            extsdk.EventResourceUpserted,
		Source:          "fdbase/ext-vfs",
		DataContentType: "application/json",
		OrgID:           "org-1",
		SpaceID:         "space-1",
		SubjectURI:      "fdb://sales/vfs/file/reports/2026/q1.pdf#page=2",
		OccurredAt:      now,
		Data:            json.RawMessage(`{"rev":"r12","size":4096}`),
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := evt.Validate(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkNewDomainEvent(b *testing.B) {
	raw := json.RawMessage(`{"rev":"r12","size":4096}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		evt, err := extsdk.NewDomainEvent("evt-1", extsdk.EventResourceUpserted, "fdbase/vfs", "org-1", "space-1", "fdb://sales/vfs/file/a.pdf", raw)
		if err != nil || evt == nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkScanSkillMarkdown_BenignASCII(b *testing.B) {
	doc := strings.Repeat("# Trade Quote Helper\nInspect `fld_margin_pct` and prepare Proforma Invoice PDF inside Space.\nCheck Incoterms 2020 FOB/CIF totals and request HITL approval when margin < 15%.\n\n", 40)
	opts := extsdk.SkillScanOptions{
		CheckFrontmatterEnvelopes: true,
		DeclaredScopes:            map[string]bool{"table:read": true, "table:write": true},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rep := extsdk.ScanSkillMarkdownWithOptions(doc, opts)
		if !rep.Safe {
			b.Fatalf("unexpected findings: %+v", rep.Findings)
		}
	}
}

func BenchmarkScanSkillMarkdown_BenignUTF8(b *testing.B) {
	doc := strings.Repeat("---\nname: trade-helper\npermissions: [table:read]\n---\n# 外贸报价助手\n核对 `fld_margin_pct` 与 FOB/CIF 报价单，毛利率低于 15% 时必须发起人工审批。\n\n", 20)
	opts := extsdk.SkillScanOptions{
		CheckFrontmatterEnvelopes: true,
		DeclaredScopes:            map[string]bool{"table:read": true},
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rep := extsdk.ScanSkillMarkdownWithOptions(doc, opts)
		if !rep.Safe {
			b.Fatalf("unexpected findings: %+v", rep.Findings)
		}
	}
}

func BenchmarkValidateToneIRDocument(b *testing.B) {
	doc := []byte(`{"schema_version":"tone.blocks/v1","title":"Quote Workbench","root":{"id":"r1","type":"AppPage","children":[{"id":"f1","type":"FilterBarBlock","binding":{"filter_fields":["fld_stage","fld_region"]}},{"id":"k1","type":"MetricStrip","binding":{"metrics":[{"field_key":"fld_total_usd"},{"field_key":"fld_margin_pct"}]}},{"id":"c1","type":"ChartBlock","chart":{"chart_type":"LineArea"},"binding":{"x_field_key":"fld_date","y_field_key":"fld_total_usd"}},{"id":"g1","type":"DataGridBlock","binding":{"columns":[{"field_key":"fld_quote_no"},{"field_key":"fld_customer"}]},"props":{"nested":{"field_key":"fld_quote_no","chart_type":"Bar"}}}]}}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		n, err := extsdk.ValidateToneIRDocument(doc)
		if err != nil || n != 5 {
			b.Fatalf("n=%d err=%v", n, err)
		}
	}
}

func BenchmarkValidateToneIRProps(b *testing.B) {
	var doc map[string]any
	raw := []byte(`{"schema_version":"tone.blocks/v1","title":"Quote Workbench","root":{"id":"r1","type":"AppPage","children":[{"id":"f1","type":"FilterBarBlock","binding":{"filter_fields":["fld_stage","fld_region"]}},{"id":"k1","type":"MetricStrip","binding":{"metrics":[{"field_key":"fld_total_usd"},{"field_key":"fld_margin_pct"}]}},{"id":"c1","type":"ChartBlock","chart":{"chart_type":"LineArea"},"binding":{"x_field_key":"fld_date","y_field_key":"fld_total_usd"}},{"id":"g1","type":"DataGridBlock","binding":{"columns":[{"field_key":"fld_quote_no"},{"field_key":"fld_customer"}]},"props":{"nested":{"field_key":"fld_quote_no","chart_type":"Bar"}}}]}}`)
	if err := json.Unmarshal(raw, &doc); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		n, err := extsdk.ValidateToneIRProps(doc)
		if err != nil || n != 5 {
			b.Fatalf("n=%d err=%v", n, err)
		}
	}
}

func BenchmarkValidateUIEntryURL_Relative(b *testing.B) {
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ok := extsdk.ValidateUIEntryURL("/apps/quote-calc/index.html?tab=1#top"); !ok {
			b.Fatal("expected valid")
		}
	}
}

func BenchmarkValidateUIEntryURL_HTTPS(b *testing.B) {
	origins := []string{"https://plugins.corp.example", "https://port.corp.example:8443"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ok := extsdk.ValidateUIEntryURL("https://PLUGINS.CORP.EXAMPLE:443/app/index.html?v=2", origins...); !ok {
			b.Fatal("expected valid")
		}
	}
}

func BenchmarkNormalizeHTTPSOrigin(b *testing.B) {
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, ok := extsdk.NormalizeHTTPSOrigin("https://plugins.corp.example:443/app/index.html"); !ok {
			b.Fatal("expected valid")
		}
	}
}
