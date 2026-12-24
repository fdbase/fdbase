package extensions

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestDynamicPluginCatalogDiscovery_SingleSourceOfTruth(t *testing.T) {
	// Official channel plugins and starter templates moved to github.com/fdbase/{plugins,templates,registry} (ADR-0005).
	// In-repo plugins/ retains the 3 minimal conformance baselines: ext-reference, ext-fitout-acme, packs/fitout-starter-acme.
	packs := loadOfficialPackCatalog()
	if len(packs) != 1 || packs[0].Manifest == nil || packs[0].Manifest.Slug != "acme-fitout" {
		t.Fatalf("expected 1 baseline starter pack (acme-fitout), got %d: %+v", len(packs), packs)
	}
	sidecars := loadOfficialSidecarCatalog()
	if len(sidecars) != 2 {
		t.Fatalf("expected 2 baseline sidecars (ext-reference, ext-fitout-acme), got %d", len(sidecars))
	}

	// Verify dynamic scanPluginsCatalog still discovers external channel plugins & extracts secret fields cleanly.
	tmpPlugins := t.TempDir()
	chDir := filepath.Join(tmpPlugins, "channel-demo-slack")
	if err := os.MkdirAll(chDir, 0o755); err != nil {
		t.Fatalf("mkdir channel-demo-slack: %v", err)
	}
	chManifest := `{
  "schemaVersion": "fdbase.ext/v1",
  "id": "fdbase.channel-demo-slack",
  "slug": "channel-demo-slack",
  "version": "0.3.0",
  "name": {"en": "Demo Slack", "zh-CN": "示例 Slack"},
  "description": {"en": "Demo channel plugin", "zh-CN": "示例通道插件"},
  "license": "Apache-2.0",
  "runtime": {"tier": "sidecar", "transport": "reverse_ws", "endpoint": "ws://127.0.0.1:8080/api/v1/ext/channels/channel-demo-slack/ws", "healthcheck": "/healthz"},
  "configSchema": {"type": "object", "properties": {"bot_token": {"type": "string", "x-secret": true}}},
  "contributes": {"channels": [{"driver": "slack", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32}]},
  "permissions": {"requiredRole": "admin", "scopes": ["channel:send"]}
}`
	if err := os.WriteFile(filepath.Join(chDir, "fdbase-extension.json"), []byte(chManifest), 0o644); err != nil {
		t.Fatalf("write manifest: %v", err)
	}
	cat := scanPluginsCatalog(tmpPlugins)
	if len(cat.channels) != 1 || cat.channels[0].Manifest == nil || cat.channels[0].Manifest.Version != "0.3.0" || len(cat.channels[0].SecretFields) != 1 {
		t.Fatalf("unexpected dynamically scanned channel catalog: %+v", cat.channels)
	}
}

func TestScaffoldAndValidate_WireV2AndLegacyV1(t *testing.T) {
	// 1. Canonical fdbase.ext/v2 + ext/wire v2 sidecar scaffold.
	obj, checklist := buildScaffoldManifest("wire_sidecar", "ext-demo-wire", "Demo Wire", "演示插件", "Demo", "")
	raw, err := json.Marshal(obj)
	if err != nil {
		t.Fatalf("marshal scaffold: %v", err)
	}
	if !strings.Contains(string(raw), "/api/v1/ext/wire/ws") {
		t.Fatalf("expected wire_sidecar scaffold to target /api/v1/ext/wire/ws, got %s", string(raw))
	}
	val := validateManifestBytes(raw)
	if !val.Valid || val.APIVersion != extsdk.SchemaVersionV2 || val.Slug != "ext-demo-wire" {
		t.Fatalf("wire_sidecar manifest failed validation: %+v", val)
	}
	if len(val.SecretFields) != 1 || val.SecretFields[0] != "api_token" {
		t.Fatalf("expected api_token secret field, got %v", val.SecretFields)
	}
	if len(checklist) == 0 {
		t.Fatal("expected non-empty checklist")
	}

	// 2. Channel sidecar scaffold still validates cleanly and uses unified /api/v1/ext/channels/{slug}/ws.
	chObj, _ := buildScaffoldManifest("channel_sidecar", "channel-demo", "Demo Channel", "演示通道", "Desc", "")
	chRaw, _ := json.Marshal(chObj)
	chVal := validateManifestBytes(chRaw)
	if !chVal.Valid || chVal.APIVersion != extsdk.SchemaVersionV1 || !strings.Contains(string(chRaw), "/api/v1/ext/channels/channel-demo/ws") {
		t.Fatalf("channel_sidecar scaffold invalid: %+v raw=%s", chVal, string(chRaw))
	}
}

func TestAuthorizeWireWSPrincipal_RBACAndSlugPinning(t *testing.T) {
	cases := []struct {
		name      string
		principal coreauth.Principal
		reqSlug   string
		wantSlug  string
		wantErr   error
	}{
		{
			name: "viewer PAT rejected with 403",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: extsdk.RoleViewer, Status: coreauth.StatusActive},
				Scopes: []string{"*", "ext:manage"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "member PAT rejected with 403",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleMember, Status: coreauth.StatusActive},
				Scopes: []string{"*"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "fde PAT rejected with 403",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleFDE, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "disabled owner rejected with 401",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleOwner, Status: coreauth.StatusDisabled},
				Scopes: []string{"*"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrUnauthorized,
		},
		{
			name: "must_change_password owner rejected with 403",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleOwner, Status: coreauth.StatusActive, MustChangePassword: true},
				Scopes: []string{"*"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "owner read-only PAT rejected with 403",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleOwner, Status: coreauth.StatusActive},
				Scopes: []string{"read"},
			},
			reqSlug: "ext-alpha",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "admin plugin-bound PAT pins slug when omitted",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleAdmin, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage:ext-alpha"},
			},
			reqSlug:  "",
			wantSlug: "ext-alpha",
		},
		{
			name: "admin plugin-bound PAT rejects mismatched slug",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleAdmin, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage:ext-alpha"},
			},
			reqSlug: "ext-beta",
			wantErr: extwire.ErrForbidden,
		},
		{
			name: "admin with ext:manage allowed",
			principal: coreauth.Principal{
				User:   coreauth.User{Role: coreauth.RoleAdmin, Status: coreauth.StatusActive},
				Scopes: []string{"ext:manage"},
			},
			reqSlug:  "ext-alpha",
			wantSlug: "ext-alpha",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := authorizeWireWSPrincipal(tc.principal, tc.reqSlug)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("expected error %v, got slug=%q err=%v", tc.wantErr, got, err)
				}
				return
			}
			if err != nil || got != tc.wantSlug {
				t.Fatalf("expected slug=%q err=nil, got slug=%q err=%v", tc.wantSlug, got, err)
			}
		})
	}
}
