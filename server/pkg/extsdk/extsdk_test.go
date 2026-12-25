package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestParseManifestV2CanonicalExample(t *testing.T) {
	raw := []byte(`{
	  "schemaVersion": "fdbase.ext/v2",
	  "id": "fdbase.git-kb",
	  "slug": "git-kb",
	  "version": "1.0.0",
	  "name": { "en": "Git Knowledge Base", "zh-CN": "Git 代码与 Issue 知识源" },
	  "license": "Apache-2.0",
	  "runtime": {
	    "tier": "in_process",
	    "transport": "builtin",
	    "healthcheck": "/healthz"
	  },
	  "configSchema": {
	    "type": "object",
	    "properties": {
	      "quota_mb": { "type": "integer", "default": 512 },
	      "webhook_secret": { "type": "string", "x-secret": true }
	    }
	  },
	  "storage": {
	    "pgIsolation": "app_schema",
	    "schemaName": "app_git_kb",
	    "migrationsDir": "./migrations"
	  },
	  "provides": ["ext.git-kb.source", "ext.git-kb.tool"],
	  "uiSlots": [
	    { "id": "code-viewer", "slot": "space.rightPanel", "uri_pattern": "fdb://*/ext:git-kb/code/*", "entry": "./dist/panel.js" },
	    { "id": "assign-issue", "slot": "space.fileAction", "uri_pattern": "fdb://*/ext:git-kb/issue/*", "title": { "en": "Assign to AI", "zh-CN": "交给 AI 处理" } }
	  ],
	  "events": {
	    "subscribes": ["space.deleted", "approval.decided"],
	    "emits": ["ext.git-kb.repo.synced", "ext.git-kb.issue.updated"]
	  },
	  "permissions": {
	    "requiredRole": "member",
	    "scopes": ["space:read", "kb:write_own_provider", "approval:create"],
	    "egressDomains": ["github.com", "gitlab.com"]
	  }
	}`)

	m, err := extsdk.ParseManifestV2(raw)
	if err != nil {
		t.Fatalf("ParseManifestV2 failed: %v", err)
	}
	if m.Slug != "git-kb" || m.Runtime.Tier != extsdk.TierInProcess {
		t.Fatalf("unexpected manifest fields: slug=%q tier=%q", m.Slug, m.Runtime.Tier)
	}
	if len(m.Provides) != 2 || len(m.UISlots) != 2 {
		t.Fatalf("expected 2 provides and 2 uiSlots, got provides=%v uiSlots=%v", m.Provides, m.UISlots)
	}
}

func TestManifestValidationErrors(t *testing.T) {
	base := func() extsdk.ManifestV2 {
		return extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.sample",
			Slug:          "sample-ext",
			Version:       "1.2.3",
			Name:          map[string]string{"en": "Sample"},
			License:       "Apache-2.0",
			Runtime: extsdk.RuntimeSpec{
				Tier:      extsdk.TierSidecar,
				Transport: extsdk.TransportReverseWS,
			},
		}
	}

	cases := []struct {
		name   string
		mutate func(*extsdk.ManifestV2)
		want   string
	}{
		{
			name:   "wrong schemaVersion",
			mutate: func(m *extsdk.ManifestV2) { m.SchemaVersion = "fdbase.ext/v1" },
			want:   "schemaVersion",
		},
		{
			name:   "invalid slug uppercase",
			mutate: func(m *extsdk.ManifestV2) { m.Slug = "Bad_Slug" },
			want:   "slug",
		},
		{
			name:   "invalid semver",
			mutate: func(m *extsdk.ManifestV2) { m.Version = "v1.0" },
			want:   "semver",
		},
		{
			name:   "empty i18n name",
			mutate: func(m *extsdk.ManifestV2) { m.Name = map[string]string{"en": "   "} },
			want:   "name",
		},
		{
			name: "in_process forbids AGPL license",
			mutate: func(m *extsdk.ManifestV2) {
				m.License = "AGPL-3.0"
				m.Runtime = extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin}
			},
			want: "permissive license",
		},
		{
			name: "sidecar forbids builtin transport",
			mutate: func(m *extsdk.ManifestV2) {
				m.Runtime = extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportBuiltin}
			},
			want: "sidecar tier",
		},
		{
			name: "app_schema must prefix app_",
			mutate: func(m *extsdk.ManifestV2) {
				m.Storage = &extsdk.StorageSpec{PGIsolation: extsdk.IsolationAppSchema, SchemaName: "public"}
			},
			want: "app_",
		},
		{
			name: "wildcard egress domain rejected",
			mutate: func(m *extsdk.ManifestV2) {
				m.Permissions.EgressDomains = []string{"*"}
			},
			want: "egressDomains",
		},
		{
			name: "invalid requiredRole rejected",
			mutate: func(m *extsdk.ManifestV2) {
				m.Permissions.RequiredRole = "superadmin"
			},
			want: "requiredRole",
		},
		{
			name: "invalid ui slot uri_pattern rejected",
			mutate: func(m *extsdk.ManifestV2) {
				m.UISlots = []extsdk.UISlotContribution{
					{ID: "p1", Slot: extsdk.UISlotSpaceRightPanel, URIPattern: "http://evil.com/x", Entry: "./panel.js"},
				}
			},
			want: "uri_pattern",
		},
		{
			name: "emit wildcard event rejected",
			mutate: func(m *extsdk.ManifestV2) {
				m.Events = &extsdk.EventHooks{Emits: []string{"ext.sample.*"}}
			},
			want: "concrete event type",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := base()
			tc.mutate(&m)
			err := m.Validate()
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected error containing %q, got %q", tc.want, err.Error())
			}
		})
	}
}

func TestResourceURIParseFormatAndMatch(t *testing.T) {
	validURIs := []struct {
		raw      string
		space    string
		provider string
		kind     string
		id       string
		anchor   string
	}{
		{
			raw:      "fdb://sales/vfs/file/550e8400-e29b-41d4-a716-446655440000#page=3&bbox=120,340,480,390",
			space:    "sales",
			provider: "vfs",
			kind:     "file",
			id:       "550e8400-e29b-41d4-a716-446655440000",
			anchor:   "page=3&bbox=120,340,480,390",
		},
		{
			raw:      "fdb://sales/base/record/tbl_1/rec_9#field=fld_margin",
			space:    "sales",
			provider: "base",
			kind:     "record",
			id:       "tbl_1/rec_9",
			anchor:   "field=fld_margin",
		},
		{
			raw:      "fdb://sales/conv/msg/conv_42/105",
			space:    "sales",
			provider: "conv",
			kind:     "msg",
			id:       "conv_42/105",
		},
		{
			raw:      "fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45",
			space:    "eng",
			provider: "ext:git-kb",
			kind:     "code",
			id:       "repo1@main:server/main.go",
			anchor:   "L12-L45",
		},
		{
			raw:      "fdb://ops/ext:meetings/meeting/mtg_88#t=00:14:22",
			space:    "ops",
			provider: "ext:meetings",
			kind:     "meeting",
			id:       "mtg_88",
			anchor:   "t=00:14:22",
		},
		{
			raw:      "fdb://prod/ext:jira/issue/PROJ-123",
			space:    "prod",
			provider: "ext:jira",
			kind:     "issue",
			id:       "PROJ-123",
		},
	}

	for _, tc := range validURIs {
		u, err := extsdk.ParseURI(tc.raw)
		if err != nil {
			t.Fatalf("ParseURI(%q) failed: %v", tc.raw, err)
		}
		if u.Space != tc.space || u.Provider != tc.provider || u.Kind != tc.kind || u.ResourceID != tc.id || u.Anchor != tc.anchor {
			t.Fatalf("ParseURI(%q) mismatch: got %+v", tc.raw, u)
		}
		if got := u.Format(); got != tc.raw {
			t.Fatalf("Format() mismatch: got %q want %q", got, tc.raw)
		}
	}

	invalidURIs := []string{
		"",
		"http://sales/vfs/file/123",
		"fdb://sales/vfs/file",
		"fdb://sales/vfs/file/../../etc/passwd",
		"fdb://sales/vfs/file/a%2e%2e/secret",
		"fdb://sales/vfs/file/a\\b",
		"fdb://sales/vfs/file/id\nX-Inject:1",
		"fdb://sales/vfs/file/id;DROP TABLE",
		"fdb://sales/vfs/file/<script>",
		"fdb://sales/vfs/file/id#",
		"fdb://sales/vfs/file/id#a#b",
		"fdb://eng/ext:git-kb/code/repo@main:../secret",
		"fdb://SALES/vfs/file/123",
	}
	for _, raw := range invalidURIs {
		if _, err := extsdk.ParseURI(raw); err == nil {
			t.Fatalf("expected ParseURI(%q) to fail", raw)
		}
	}

	matchCases := []struct {
		pattern string
		uri     string
		want    bool
	}{
		{"fdb://*/ext:git-kb/code/*", "fdb://eng/ext:git-kb/code/repo1@main:server/main.go#L12-L45", true},
		{"fdb://*/ext:git-kb/issue/*", "fdb://eng/ext:git-kb/code/repo1@main:server/main.go", false},
		{"fdb://prod/ext:jira/issue/PROJ-*", "fdb://prod/ext:jira/issue/PROJ-123", true},
		{"fdb://prod/ext:jira/issue/PROJ-*", "fdb://sales/ext:jira/issue/PROJ-123", false},
		{"fdb://sales/vfs/file/*#page=*", "fdb://sales/vfs/file/doc1#page=3&bbox=1,2,3,4", true},
		{"fdb://sales/vfs/file/*#page=*", "fdb://sales/vfs/file/doc1", false},
	}
	for _, tc := range matchCases {
		got, err := extsdk.MatchPattern(tc.pattern, tc.uri)
		if err != nil {
			t.Fatalf("MatchPattern(%q, %q) error: %v", tc.pattern, tc.uri, err)
		}
		if got != tc.want {
			t.Fatalf("MatchPattern(%q, %q) = %v, want %v", tc.pattern, tc.uri, got, tc.want)
		}
	}
}

func TestDomainEventCloudEventsV1(t *testing.T) {
	evt, err := extsdk.NewDomainEvent(
		"evt_01",
		extsdk.EventVFSFileUpserted,
		"fdbase.kernel.spaces",
		"org_1",
		"space_sales",
		"fdb://sales/vfs/file/doc-1",
		map[string]any{"sha256": "abc123"},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent failed: %v", err)
	}
	if evt.SpecVersion != extsdk.CloudEventsSpecVersion {
		t.Fatalf("expected specversion 1.0, got %q", evt.SpecVersion)
	}
	b, err := json.Marshal(evt)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	var decoded extsdk.DomainEvent
	if err := json.Unmarshal(b, &decoded); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if err := decoded.Validate(); err != nil {
		t.Fatalf("decoded event validation failed: %v", err)
	}

	if !extsdk.MatchEventPattern("vfs.*", extsdk.EventVFSFileDeleted) {
		t.Fatal("expected vfs.* to match vfs.file.deleted")
	}
	if extsdk.MatchEventPattern("vfs.*", extsdk.EventApprovalDecided) {
		t.Fatal("expected vfs.* not to match approval.decided")
	}

	if _, err := extsdk.NewDomainEvent("e2", extsdk.EventKBSourceIndexed, "kernel", "org", "sp", "http://bad", nil); err == nil {
		t.Fatal("expected invalid subject_uri to fail")
	}
}

func TestAbstractCardIRValidation(t *testing.T) {
	card := &extsdk.AbstractCardIR{
		CardID:       "card_1",
		Title:        "Approval Required",
		FallbackText: "Reply /approve apv_123",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", CallbackToken: "apv_1234567890123456789012345678"}, // 32 bytes
		},
	}
	if err := card.Validate(); err != nil {
		t.Fatalf("expected 32-byte callback token to be valid: %v", err)
	}

	card.Actions[0].CallbackToken = strings.Repeat("a", 33)
	if err := card.Validate(); err == nil {
		t.Fatal("expected 33-byte callback token to fail validation")
	}
}
