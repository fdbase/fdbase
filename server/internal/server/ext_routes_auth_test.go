package server_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	apiauth "github.com/fdbase/fdbase/server/internal/api/auth"
	apiext "github.com/fdbase/fdbase/server/internal/api/extensions"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestIssue12_CordisExtRoutesAndWireWS_AuthAndRBAC_PG17(t *testing.T) {
	baseDSN := resolveBareKernelPGDSN(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, _ := bkCreateTempPGDB(t, baseDSN, "fdbase_issue12")
	runBareKernelCoreMigrations(t, ctx, pool)

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, bus)
	container := extruntime.NewContainer()
	t.Cleanup(func() { _ = container.Shutdown(context.Background()) })

	extReg := registry.New()
	wireHub := extwire.NewHub(extwire.HubOptions{})
	wireHub.BindRuntime(extwire.BindOptions{
		Container: container,
		Registry:  extReg,
	})
	t.Cleanup(func() { _ = wireHub.Close() })

	// Mount a dynamic Cordis plugin route via a forked plugin scope.
	pluginScope := container.RootScope().Fork("plugin:ext-demo", extsdk.ScopeLevelHost)
	pluginScope.MountRoute("/api/v1/ext/routes/ext-demo", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p, ok := auth.PrincipalFromContext(r.Context())
		if !ok {
			http.Error(w, "missing principal in context", http.StatusInternalServerError)
			return
		}
		extP, hasExtP := extsdk.PrincipalFromContext(r.Context())
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":             true,
			"method":         r.Method,
			"user_id":        p.User.ID,
			"role":           p.User.Role,
			"has_ext_p":      hasExtP,
			"ext_user_id":    extP.UserID,
			"ext_role":       extP.Role,
			"ext_space_slug": extP.SpaceSlug,
		})
	}))

	router, _ := server.NewRouter(server.ShellConfig{
		Config: config.Config{
			Profile: config.ProfileMinimal,
			DataDir: t.TempDir(),
		},
		Store:       pgStore,
		Auth:        authSvc,
		ExtRegistry: extReg,
		Container:   container,
	},
		&apiauth.Handler{
			Auth:  authSvc,
			Store: pgStore,
		},
		&apiext.Handler{
			Auth:        authSvc,
			ExtRegistry: extReg,
			Container:   container,
			WireHub:     wireHub,
			Profile:     config.ProfileMinimal,
		},
	)

	ts := httptest.NewServer(router)
	t.Cleanup(ts.Close)

	// Bootstrap owner account.
	bootResp, bootRaw := bkDoJSON(t, http.MethodPost, ts.URL+"/api/v1/setup/bootstrap", nil, "", nil, map[string]any{
		"org_name": "Issue12 Org",
		"mode":     "enterprise",
		"username": "owner12",
		"email":    "owner12@example.test",
		"password": "OwnerStrongPassword!12",
	})
	if bootResp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap expected 201, got %d: %s", bootResp.StatusCode, bootRaw)
	}
	ownerCookie := bkSessionCookie(bootResp)
	if ownerCookie == nil {
		t.Fatal("missing owner session cookie")
	}

	var bootOut struct {
		User auth.User `json:"user"`
	}
	if err := json.Unmarshal(bootRaw, &bootOut); err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}

	// Create a low-privilege member user + PAT (simulating non-admin/viewer PAT).
	memberUser, err := authSvc.CreateUser(ctx, bootOut.User, auth.CreateUserInput{
		OrgID:       bootOut.User.OrgID,
		Username:    "member12",
		Email:       "member12@example.test",
		DisplayName: "Member 12",
		Role:        auth.RoleMember,
		Password:    "MemberStrongPassword!12",
	})
	if err != nil {
		t.Fatalf("create member user: %v", err)
	}
	memberPAT, err := authSvc.CreateAPIToken(ctx, memberUser, "member-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("create member PAT: %v", err)
	}
	viewerScopePAT, err := authSvc.CreateAPIToken(ctx, memberUser, "viewer-read-pat", []string{"read"}, nil)
	if err != nil {
		t.Fatalf("create viewer read-only PAT: %v", err)
	}
	fdeUser, err := authSvc.CreateUser(ctx, bootOut.User, auth.CreateUserInput{
		OrgID:       bootOut.User.OrgID,
		Username:    "fde12",
		Email:       "fde12@example.test",
		DisplayName: "FDE 12",
		Role:        auth.RoleFDE,
		Password:    "FdeStrongPassword!12",
	})
	if err != nil {
		t.Fatalf("create fde user: %v", err)
	}
	fdePAT, err := authSvc.CreateAPIToken(ctx, fdeUser, "fde-pat", []string{"*", "ext:manage"}, nil)
	if err != nil {
		t.Fatalf("create fde PAT: %v", err)
	}
	ownerReadOnlyPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-ro", []string{"read"}, nil)
	if err != nil {
		t.Fatalf("create owner read-only PAT: %v", err)
	}
	ownerScopedExtPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "ext-alpha-tok", []string{"ext:manage:ext-alpha"}, nil)
	if err != nil {
		t.Fatalf("create owner scoped ext PAT: %v", err)
	}
	ownerFullPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-full", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("create owner full PAT: %v", err)
	}

	t.Run("ext_routes_auth_csrf_principal_and_dispose_404", func(t *testing.T) {
		targetURL := ts.URL + "/api/v1/ext/routes/ext-demo/ping"

		// 1. Unauthenticated request MUST return 401.
		resp, body := bkDoJSON(t, http.MethodGet, targetURL, nil, "", nil, nil)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("unauthenticated GET %s expected 401, got %d: %s", targetURL, resp.StatusCode, body)
		}

		// 2. Cross-origin cookie mutation MUST return 403 CSRF forbidden.
		resp, body = bkDoJSON(t, http.MethodPost, targetURL, ownerCookie, "", map[string]string{
			"Origin": "https://evil.example",
		}, map[string]any{"x": 1})
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("cross-origin cookie POST %s expected 403, got %d: %s", targetURL, resp.StatusCode, body)
		}

		// 3. Same-origin authenticated cookie GET returns 200 with Principal + extsdk.Principal attached.
		resp, body = bkDoJSON(t, http.MethodGet, targetURL+"?space_slug=org-all", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("authenticated cookie GET %s expected 200, got %d: %s", targetURL, resp.StatusCode, body)
		}
		var out struct {
			OK           bool   `json:"ok"`
			UserID       string `json:"user_id"`
			Role         string `json:"role"`
			HasExtP      bool   `json:"has_ext_p"`
			ExtUserID    string `json:"ext_user_id"`
			ExtRole      string `json:"ext_role"`
			ExtSpaceSlug string `json:"ext_space_slug"`
		}
		if err := json.Unmarshal(body, &out); err != nil || !out.OK || out.UserID != bootOut.User.ID || out.Role != auth.RoleOwner || !out.HasExtP || out.ExtUserID != bootOut.User.ID || out.ExtRole != auth.RoleOwner || out.ExtSpaceSlug != "org-all" {
			t.Fatalf("expected Principal + verified extsdk.Principal attached in handler, got %+v raw=%s", out, body)
		}
		// 3b. Forged / nonexistent space_slug must NOT be attached to extsdk.Principal.SpaceSlug.
		resp, body = bkDoJSON(t, http.MethodGet, targetURL+"?space_slug=forged-secret-space", ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET with forged space_slug expected 200, got %d: %s", resp.StatusCode, body)
		}
		var forgedOut struct {
			ExtSpaceSlug string `json:"ext_space_slug"`
		}
		if err := json.Unmarshal(body, &forgedOut); err != nil || forgedOut.ExtSpaceSlug != "" {
			t.Fatalf("expected forged space_slug to be stripped, got %q raw=%s", forgedOut.ExtSpaceSlug, body)
		}

		// 4. Bearer PAT POST succeeds with Principal attached.
		resp, body = bkDoJSON(t, http.MethodPost, targetURL, nil, ownerFullPAT.RawToken, nil, map[string]any{"x": 2})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("authenticated bearer POST %s expected 200, got %d: %s", targetURL, resp.StatusCode, body)
		}

		// 5. Immediately after Scope.Dispose(), route returns 404.
		if err := pluginScope.Dispose(ctx); err != nil {
			t.Fatalf("pluginScope.Dispose: %v", err)
		}
		resp, body = bkDoJSON(t, http.MethodGet, targetURL, ownerCookie, "", nil, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("GET %s after Scope.Dispose expected 404, got %d: %s", targetURL, resp.StatusCode, body)
		}
	})

	t.Run("ext_wire_ws_rbac_scope_and_slug_pinning", func(t *testing.T) {
		wsBase := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ext/wire/ws"

		// 1. Missing token -> 401.
		if _, resp, err := websocket.Dial(ctx, wsBase+"?slug=ext-alpha", nil); err == nil || resp == nil || resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 for missing token on wire WS, got resp=%v err=%v", resp, err)
		}

		// 2. Non-admin member/viewer-scoped/fde PATs -> 403 Forbidden.
		for label, rawTok := range map[string]string{
			"member_wildcard_pat": memberPAT.RawToken,
			"viewer_readonly_pat": viewerScopePAT.RawToken,
			"fde_manage_pat":      fdePAT.RawToken,
		} {
			if _, resp, err := websocket.Dial(ctx, wsBase+"?slug=ext-alpha", &websocket.DialOptions{
				HTTPHeader: http.Header{extwire.HeaderPluginToken: []string{rawTok}},
			}); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Fatalf("expected 403 for %s on wire WS, got resp=%v err=%v", label, resp, err)
			}
		}

		// 3. Owner read-only PAT (lacking ext:manage or *) -> 403 Forbidden.
		if _, resp, err := websocket.Dial(ctx, wsBase+"?slug=ext-alpha", &websocket.DialOptions{
			HTTPHeader: http.Header{extwire.HeaderPluginToken: []string{ownerReadOnlyPAT.RawToken}},
		}); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for owner read-only PAT on wire WS, got resp=%v err=%v", resp, err)
		}

		// 4. Plugin-bound ext:manage:ext-alpha PAT requesting ?slug=ext-beta -> 403 Forbidden.
		if _, resp, err := websocket.Dial(ctx, wsBase+"?slug=ext-beta", &websocket.DialOptions{
			HTTPHeader: http.Header{extwire.HeaderPluginToken: []string{ownerScopedExtPAT.RawToken}},
		}); err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for cross-slug query with ext:manage:ext-alpha PAT, got resp=%v err=%v", resp, err)
		}

		// 5. Plugin-bound ext:manage:ext-alpha PAT connects (pinned to ext-alpha) and tries cross-slug hijack in plugin.register -> rejected!
		peer, err := extwire.DialWS(ctx, wsBase, ownerScopedExtPAT.RawToken, extwire.PeerOptions{})
		if err != nil {
			t.Fatalf("DialWS with ext:manage:ext-alpha PAT failed: %v", err)
		}
		defer func() { _ = peer.Close() }()

		hijackPayload, _ := json.Marshal(extwire.RegisterParams{
			PluginSlug: "ext-beta",
			Manifest: &extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "custom.ext-beta",
				Slug:          "ext-beta",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Beta"},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
			},
		})
		if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, hijackPayload); err == nil {
			t.Fatal("expected cross-slug hijack in plugin.register to be rejected")
		}

		// 6. Registering its own pinned slug ext-alpha with valid ManifestV2 succeeds!
		validPayload, _ := json.Marshal(extwire.RegisterParams{
			PluginSlug: "ext-alpha",
			Manifest: &extsdk.ManifestV2{
				SchemaVersion: extsdk.SchemaVersionV2,
				ID:            "custom.ext-alpha",
				Slug:          "ext-alpha",
				Version:       "1.0.0",
				Name:          map[string]string{"en": "Alpha"},
				License:       "Apache-2.0",
				Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
			},
		})
		if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, validPayload); err != nil {
			t.Fatalf("valid plugin.register for pinned ext-alpha failed: %v", err)
		}
	})
}
