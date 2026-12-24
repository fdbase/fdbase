package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestKBConnectorManifestV2AndProfileValidation(t *testing.T) {
	raw := []byte(`{
		"schemaVersion": "fdbase.ext/v2",
		"id": "fdbase.ext-conn-feishu-docs",
		"slug": "ext-conn-feishu-docs",
		"version": "1.0.0",
		"name": { "en": "Feishu Docs Connector", "zh-CN": "飞书云文档连接器" },
		"description": { "en": "Enterprise Feishu wiki & docs sync", "zh-CN": "飞书知识库增量同步与权限镜像" },
		"license": "Apache-2.0",
		"runtime": {
			"tier": "sidecar",
			"transport": "reverse_ws",
			"endpoint": "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
			"healthcheck": "/healthz"
		},
		"configSchema": {
			"type": "object",
			"properties": {
				"app_id": { "type": "string" },
				"app_secret": { "type": "string", "format": "password", "writeOnly": true, "x-secret": true }
			}
		},
		"provides": ["cap.kb.connector/v1"],
		"permissions": {
			"requiredRole": "member",
			"scopes": ["space:read"],
			"egressDomains": ["open.feishu.cn", "open.larksuite.com"]
		}
	}`)

	m, err := extsdk.ParseManifestV2(raw)
	if err != nil {
		t.Fatalf("ParseManifestV2 failed: %v", err)
	}
	if !m.HasCapability(extsdk.CapKBConnectorV1) {
		t.Fatalf("expected HasCapability(%q) = true", extsdk.CapKBConnectorV1)
	}
	if err := extsdk.ValidateConnectorManifest(m); err != nil {
		t.Fatalf("ValidateConnectorManifest failed: %v", err)
	}

	// Reject missing cap.kb.connector/v1
	noCap := *m
	noCap.Provides = []string{"ext.other.cap"}
	if err := extsdk.ValidateConnectorManifest(&noCap); err == nil || !strings.Contains(err.Error(), extsdk.CapKBConnectorV1) {
		t.Fatalf("expected missing capability error, got %v", err)
	}

	// Reject missing egressDomains
	noEgress := *m
	noEgress.Permissions.EgressDomains = nil
	if err := extsdk.ValidateConnectorManifest(&noEgress); err == nil || !strings.Contains(err.Error(), "egressDomains") {
		t.Fatalf("expected missing egressDomains error, got %v", err)
	}

	// Reject unannotated secret field
	unannotated := *m
	unannotated.ConfigSchema = map[string]any{
		"type": "object",
		"properties": map[string]any{
			"api_token": map[string]any{"type": "string"},
		},
	}
	if err := extsdk.ValidateConnectorManifest(&unannotated); err == nil || !strings.Contains(err.Error(), "x-secret") {
		t.Fatalf("expected missing x-secret error, got %v", err)
	}
}

func TestKBConnectorEgressDomainAllowlistAndSSRFGuards(t *testing.T) {
	allow := []string{"open.feishu.cn", "*.atlassian.net", "api.notion.com"}

	allowed := []string{
		"open.feishu.cn",
		"OPEN.FEISHU.CN.",
		"acme.atlassian.net",
		"sub.acme.atlassian.net",
		"api.notion.com",
	}
	for _, host := range allowed {
		if !extsdk.MatchEgressHost(host, allow) {
			t.Errorf("expected host %q to match allowlist %v", host, allow)
		}
	}

	blocked := []string{
		"",
		"evil-open.feishu.cn",
		"open.feishu.cn.evil.com",
		"atlassian.net",
		"127.0.0.1",
		"169.254.169.254",
		"10.0.0.1",
		"::1",
		"metadata.google.internal",
		"localhost",
	}
	for _, host := range blocked {
		if extsdk.MatchEgressHost(host, allow) {
			t.Errorf("expected host %q to be BLOCKED by allowlist %v", host, allow)
		}
	}

	invalidPatterns := []string{"", "*", "*.*", "https://open.feishu.cn", "127.0.0.1", "169.254.169.254", "localhost", "*.com", "a.*.example.com"}
	for _, pat := range invalidPatterns {
		if err := extsdk.ValidateEgressDomainPattern(pat); err == nil {
			t.Errorf("expected invalid egress pattern %q to fail validation", pat)
		}
	}
}

func TestKBConnectorContractsURIAndZeroBase64Attachments(t *testing.T) {
	uri, err := extsdk.FormatConnectorDocURI("engineering", "ext-conn-notion", "page_12345")
	if err != nil {
		t.Fatalf("FormatConnectorDocURI failed: %v", err)
	}
	if uri != "fdb://engineering/ext:ext-conn-notion/doc/page_12345" {
		t.Fatalf("unexpected connector doc URI: %q", uri)
	}
	if _, err := extsdk.FormatConnectorDocURI("engineering", "ext-conn-notion", "../secret"); err == nil {
		t.Fatalf("expected traversal external_id to be rejected")
	}

	// Zero-Base64 AttachmentRef checks.
	goodAtt := extsdk.ConnectorAttachmentRef{
		StreamURL: "https://open.feishu.cn/open-apis/drive/v1/medias/med_1/download",
		Filename:  "architecture.pdf",
		MimeType:  "application/pdf",
		SizeBytes: 2048,
	}
	if err := goodAtt.Validate(); err != nil {
		t.Fatalf("good attachment failed validation: %v", err)
	}

	badAtts := []extsdk.ConnectorAttachmentRef{
		{},
		{StreamURL: "data:application/pdf;base64,JVBERi0xLjQ="},
		{URI: "data:text/plain;base64,aGVsbG8="},
		{StreamURL: "https://user:pass@open.feishu.cn/file"},
		{UDSPath: "/tmp/../etc/passwd"},
		{StreamURL: "https://open.feishu.cn/a", Filename: "../evil.pdf"},
		{StreamURL: "https://open.feishu.cn/a", SizeBytes: -1},
	}
	for i, att := range badAtts {
		if err := att.Validate(); err == nil {
			t.Errorf("badAtts[%d] (%+v) unexpectedly passed validation", i, att)
		}
	}

	// SyncDelta / ResolveACL / HealthProbe roundtrip and secret redaction.
	in := extsdk.ConnectorSyncDeltaInput{
		BindingID: "b1",
		SpaceSlug: "engineering",
		RootRef:   "wiki-space-01",
		Cursor:    "cur-1",
		Limit:     50,
		Secrets:   map[string]string{"app_secret": "super-secret-value"},
	}
	if err := in.Validate(); err != nil {
		t.Fatalf("sync delta input validate: %v", err)
	}
	redacted := in.Redacted()
	if redacted.Secrets["app_secret"] != "[REDACTED]" {
		t.Fatalf("expected secret to be redacted, got %q", redacted.Secrets["app_secret"])
	}
	if in.Secrets["app_secret"] != "super-secret-value" {
		t.Fatalf("Redacted() must not mutate original map")
	}

	out := extsdk.ConnectorSyncDeltaOutput{
		Items: []extsdk.ExternalDocDelta{
			{
				ExternalID:      "doc_001",
				ExternalRev:     "rev_2",
				Title:           "Design Spec",
				RelPath:         "specs/design.md",
				ExternalURL:     "https://acme.feishu.cn/wiki/doc_001",
				ContentMarkdown: "# Design Spec",
				Attachments:     []extsdk.ConnectorAttachmentRef{goodAtt},
				ACLPrincipals:   []string{"ext_user:feishu:ou_1", "ext_dept:feishu:od_1"},
				UpdatedAt:       time.Now().UTC(),
			},
		},
		DeletedExternalIDs: []string{"doc_deleted"},
		NextCursor:         "cur-2",
		HasMore:            false,
	}
	if err := out.Validate(); err != nil {
		t.Fatalf("sync delta output validate: %v", err)
	}
	rawOut, err := json.Marshal(out)
	if err != nil {
		t.Fatalf("marshal sync delta output: %v", err)
	}
	var decoded extsdk.ConnectorSyncDeltaOutput
	if err := json.Unmarshal(rawOut, &decoded); err != nil {
		t.Fatalf("unmarshal sync delta output: %v", err)
	}
	if len(decoded.Items) != 1 || decoded.NextCursor != "cur-2" || len(decoded.DeletedExternalIDs) != 1 {
		t.Fatalf("roundtrip mismatch: %+v", decoded)
	}

	tools := extsdk.ConnectorToolSpecs("ext-conn-feishu-docs")
	if len(tools) != 3 {
		t.Fatalf("expected 3 canonical connector tool specs, got %d", len(tools))
	}
	for _, spec := range tools {
		if err := spec.Validate(); err != nil {
			t.Fatalf("tool spec %q invalid: %v", spec.Name, err)
		}
	}
}
