package extensions

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestDynamicPluginCatalogDiscovery_SingleSourceOfTruth(t *testing.T) {
	channels := loadOfficialChannelCatalog()
	if len(channels) != 7 {
		t.Fatalf("expected 7 dynamically discovered official channel plugins, got %d", len(channels))
	}
	for _, ch := range channels {
		if ch.Manifest == nil {
			t.Fatalf("channel manifest is nil")
		}
		// Must match live plugins/channel-*/fdbase-extension.json version (0.3.0), not stale hardcoded 1.0.0.
		if ch.Manifest.Version != "0.3.0" {
			t.Fatalf("channel %q expected live manifest version 0.3.0, got %q", ch.Manifest.Slug, ch.Manifest.Version)
		}
		if len(ch.SecretFields) == 0 {
			t.Fatalf("channel %q missing extracted secret fields", ch.Manifest.Slug)
		}
	}

	packs := loadOfficialPackCatalog()
	if len(packs) != 3 {
		t.Fatalf("expected 3 dynamically discovered starter packs, got %d", len(packs))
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
